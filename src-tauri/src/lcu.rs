//! 国服 LCU 100% 纯只读原生桥接模块。
//!
//! 严格遵守 AGENTS.md ACE 反作弊红线：
//! - 仅读取大厅进程 LeagueClientUx.exe 的启动参数，绝不触碰对局进程、绝不打开进程句柄或读写内存。
//! - 仅允许向白名单只读路径发起本地回环 GET 请求，禁止一切写入操作。
//! - 通过 LCU 本地 WebSocket 订阅 `/lol-gameflow/v1/gameflow-phase`，对局进行中零 HTTP 轮询。

use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, Error as TlsError, SignatureScheme};
use serde::Serialize;
use serde_json::Value;
use std::process::Command;
use std::sync::atomic::{AtomicU16, AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{watch, Mutex};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::Connector;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const ALLOWED_LCU_GET_PREFIXES: &[&str] = &[
    "/lol-gameflow/v1/gameflow-phase",
    "/lol-lobby/v2/lobby",
    "/lol-lobby/v2/lobby/members",
    "/lol-summoner/v1/current-summoner",
    "/lol-end-of-game/v1/eog-stats-block",
    "/lol-match-history/v1/games/",
    "/lol-match-history/v1/game-timelines/",
    "/lol-match-history/v1/products/lol/",
    "/entitlements/v1/token",
];

const GAMEFLOW_WS_EVENT: &str = "OnJsonApiEvent_lol-gameflow_v1_gameflow-phase";
const LOBBY_WS_EVENT: &str = "OnJsonApiEvent_lol-lobby_v2_lobby";
const PHASE_UNKNOWN: u8 = 0;
const PHASE_SAFE: u8 = 1;
const PHASE_IN_GAME: u8 = 2;
const PHASE_LOBBY: u8 = 3;

fn phase_code(phase: &str) -> u8 {
    match phase {
        "InProgress" | "GameStart" | "Reconnect" => PHASE_IN_GAME,
        "Lobby" => PHASE_LOBBY,
        "None" | "Matchmaking" | "ReadyCheck" | "ChampSelect" | "WaitingForStats"
        | "PreEndOfGame" | "EndOfGame" | "TerminatedInError" => PHASE_SAFE,
        _ => PHASE_UNKNOWN,
    }
}

pub fn is_allowed_lcu_get_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    if !path.starts_with('/') || ["..", "://", "%2e", "%2f", "%5c", "\\"]
        .iter().any(|token| lower.contains(*token)) {
        return false;
    }
    ALLOWED_LCU_GET_PREFIXES
        .iter()
        .any(|prefix| if prefix.ends_with('/') { path.starts_with(*prefix) } else { path == *prefix })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LcuCredentials {
    pub port: u16,
    pub password: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LcuDiscoveryResult {
    pub status: String, // "ready" | "not_running" | "permission_denied"
    pub credentials: Option<LcuCredentials>,
    pub hint: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LcuWatcherStatus {
    pub connected: bool,
    pub port: Option<u16>,
    pub hint: String,
}

pub struct LcuWatcherState {
    task: Mutex<Option<JoinHandle<()>>>,
    phase: AtomicU8,
    phase_tx: watch::Sender<u8>,
    restricted_epoch: AtomicU64,
    port: AtomicU16,
}

impl Default for LcuWatcherState {
    fn default() -> Self {
        let (phase_tx, _) = watch::channel(PHASE_UNKNOWN);
        Self {
            task: Mutex::new(None),
            phase: AtomicU8::new(PHASE_UNKNOWN),
            phase_tx,
            restricted_epoch: AtomicU64::new(0),
            port: AtomicU16::new(0),
        }
    }
}

fn allows_http(phase: u8) -> bool {
    matches!(phase, PHASE_SAFE | PHASE_LOBBY)
}

impl LcuWatcherState {
    fn set_phase(&self, next: u8) {
        if !allows_http(next) {
            // Requests stay cancelled even if a later event reopens access before they wake.
            self.restricted_epoch.fetch_add(1, Ordering::AcqRel);
        }
        self.phase.store(next, Ordering::Release);
        let _ = self.phase_tx.send_replace(next);
    }
}

/// 从 LeagueClientUx.exe 命令行提取只读端口与认证令牌。
pub fn parse_lcu_command_line(cmd: &str) -> Option<LcuCredentials> {
    let port = extract_flag(cmd, "--app-port=")?.parse::<u16>().ok()?;
    if port == 0 {
        return None;
    }
    let password = extract_flag(cmd, "--remoting-auth-token=")?;
    if password.is_empty() {
        return None;
    }
    Some(LcuCredentials { port, password })
}

fn extract_flag(cmd: &str, prefix: &str) -> Option<String> {
    let start = cmd.find(prefix)? + prefix.len();
    let rest = &cmd[start..];
    let end = rest
        .find(|c: char| c.is_whitespace() || c == '"' || c == '\'')
        .unwrap_or(rest.len());
    Some(rest[..end].to_string())
}

/// 解析 LCU WebSocket 推送的 `[8, "OnJsonApiEvent_lol-gameflow_v1_gameflow-phase", {"data": "EndOfGame"}]`。
pub fn parse_lcu_gameflow_ws_frame(text: &str) -> Option<String> {
    let val: Value = serde_json::from_str(text).ok()?;
    let arr = val.as_array()?;
    if arr.len() < 3 {
        return None;
    }
    if arr[0].as_i64()? != 8 {
        return None;
    }
    if arr[1].as_str()? != GAMEFLOW_WS_EVENT {
        return None;
    }
    arr[2]
        .get("data")
        .and_then(|d| d.as_str())
        .map(|s| s.to_string())
}

pub fn discover_lcu_process() -> LcuDiscoveryResult {
    #[cfg(target_os = "windows")]
    {
        let script = "Get-CimInstance Win32_Process -Filter \"Name='LeagueClientUx.exe'\" | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress";
        let output = Command::new("powershell.exe")
            .args(["-NoProfile", "-Command", script])
            .creation_flags(CREATE_NO_WINDOW)
            .output();

        let Ok(out) = output else {
            return LcuDiscoveryResult {
                status: "not_running".to_string(),
                credentials: None,
                hint: "无法查询本地大厅进程，请确认英雄联盟客户端已启动。".to_string(),
            };
        };

        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if stdout.is_empty() {
            return LcuDiscoveryResult {
                status: "not_running".to_string(),
                credentials: None,
                hint: "未检测到国服大厅进程 LeagueClientUx.exe，请先打开英雄联盟客户端。".to_string(),
            };
        }

        if let Ok(parsed) = serde_json::from_str::<Value>(&stdout) {
            let rows: Vec<&Value> = match &parsed {
                Value::Array(items) => items.iter().collect(),
                Value::Object(_) => vec![&parsed],
                _ => vec![],
            };
            for row in rows {
                if let Some(cmd) = row.get("CommandLine").and_then(|v| v.as_str()) {
                    if let Some(creds) = parse_lcu_command_line(cmd) {
                        return LcuDiscoveryResult {
                            status: "ready".to_string(),
                            credentials: Some(creds),
                            hint: "已连接本地国服大厅（100% 纯只读）。".to_string(),
                        };
                    }
                }
            }
        }

        return LcuDiscoveryResult {
            status: "permission_denied".to_string(),
            credentials: None,
            hint: "检测到 LeagueClientUx.exe 但无法读取命令行（WeGame 权限拦截），请右键以管理员身份运行本工具。".to_string(),
        };
    }

    #[cfg(not(target_os = "windows"))]
    {
        LcuDiscoveryResult {
            status: "not_running".to_string(),
            credentials: None,
            hint: "当前非 Windows 系统，跳过国服 LCU 进程探测。".to_string(),
        }
    }
}

#[tauri::command]
pub async fn lcu_discover() -> Result<LcuDiscoveryResult, String> {
    tokio::task::spawn_blocking(discover_lcu_process)
        .await
        .map_err(|_| "lcu_discover_task_failed".to_string())
}

/// 100% 纯只读（硬编码 GET）本地回环 LCU 请求，严格校验白名单路径。
#[tauri::command]
pub async fn lcu_get_json(
    state: State<'_, LcuWatcherState>,
    port: u16,
    password: String,
    path: String,
) -> Result<Value, String> {
    let epoch = state.restricted_epoch.load(Ordering::Acquire);
    let phase_rx = state.phase_tx.subscribe();
    if state.port.load(Ordering::Acquire) != port || !allows_http(state.phase.load(Ordering::Acquire)) {
        return Err("client_phase_unavailable".to_string());
    }
    request_lcu_json(port, &password, &path, phase_rx, &state.restricted_epoch, epoch).await
}

async fn wait_until_restricted(
    phase_rx: &mut watch::Receiver<u8>,
    restricted_epoch: &AtomicU64,
    request_epoch: u64,
) {
    loop {
        let phase = *phase_rx.borrow_and_update();
        if !allows_http(phase) || restricted_epoch.load(Ordering::Acquire) != request_epoch {
            return;
        }
        if phase_rx.changed().await.is_err() {
            return;
        }
    }
}

fn loopback_get(port: u16, password: &str, path: &str) -> Result<reqwest::RequestBuilder, String> {
    if port == 0 {
        return Err("invalid_lcu_port".to_string());
    }
    if !is_allowed_lcu_get_path(path) {
        return Err("disallowed_lcu_path".to_string());
    }

    let auth = base64::engine::general_purpose::STANDARD.encode(format!("riot:{password}"));
    let url = format!("https://127.0.0.1:{port}{path}");

    let client = reqwest::Client::builder()
        .no_proxy()
        .danger_accept_invalid_certs(true) // 仅限 127.0.0.1 本地 LCU 自签名证书
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|_| "lcu_http_client_failed".to_string())?;

    Ok(client.get(&url)
        .header("Authorization", format!("Basic {auth}"))
        .header("Accept", "application/json"))
}

async fn request_lcu_json(
    port: u16, password: &str, path: &str, mut phase_rx: watch::Receiver<u8>,
    restricted_epoch: &AtomicU64, request_epoch: u64,
) -> Result<Value, String> {
    let request = loopback_get(port, password, path)?;
    let resp = tokio::select! {
        biased;
        _ = wait_until_restricted(&mut phase_rx, restricted_epoch, request_epoch) => {
            return Err("client_phase_unavailable".to_string());
        }
        sent = request.send() => sent.map_err(|_| "lcu_request_failed".to_string())?,
    };

    if !resp.status().is_success() {
        return Err(format!("lcu_http_{}", resp.status().as_u16()));
    }
    tokio::select! {
        biased;
        _ = wait_until_restricted(&mut phase_rx, restricted_epoch, request_epoch) => {
            Err("client_phase_unavailable".to_string())
        }
        decoded = resp.json::<Value>() => decoded.map_err(|_| "lcu_invalid_json".to_string()),
    }
}

/// 仅限 127.0.0.1 回环 LCU 自签名证书校验器。
#[derive(Debug)]
struct LoopbackSelfSignedVerifier;

impl ServerCertVerifier for LoopbackSelfSignedVerifier {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        match server_name {
            ServerName::IpAddress(ip) if std::net::IpAddr::from(*ip).is_loopback() => {
                Ok(ServerCertVerified::assertion())
            }
            _ => Err(TlsError::InvalidCertificate(
                rustls::CertificateError::NotValidForName,
            )),
        }
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        vec![
            SignatureScheme::RSA_PKCS1_SHA256,
            SignatureScheme::RSA_PKCS1_SHA384,
            SignatureScheme::RSA_PKCS1_SHA512,
            SignatureScheme::ECDSA_NISTP256_SHA256,
            SignatureScheme::ECDSA_NISTP384_SHA384,
            SignatureScheme::RSA_PSS_SHA256,
            SignatureScheme::RSA_PSS_SHA384,
            SignatureScheme::RSA_PSS_SHA512,
            SignatureScheme::ED25519,
        ]
    }
}

// A subscription does not guarantee an initial event. Only this fixed phase
// lookup is allowed during bootstrap. The IPC gate stays closed throughout.
async fn initial_phase(creds: &LcuCredentials) -> Option<String> {
    let phase = loopback_get(creds.port, &creds.password, "/lol-gameflow/v1/gameflow-phase")
        .ok()?.timeout(Duration::from_secs(3)).send().await.ok()?
        .error_for_status().ok()?.json::<String>().await.ok()?;
    (phase_code(&phase) != PHASE_UNKNOWN).then_some(phase)
}

async fn watch_phases<E>(
    mut read: impl futures_util::Stream<Item = Result<Message, E>> + Unpin,
    initial: impl std::future::Future<Output = Option<String>>,
    state: &LcuWatcherState,
    mut phase_event: impl FnMut(String),
    mut lobby_event: impl FnMut(),
) {
    // Drop an outstanding phase lookup on the first push, including an unknown
    // phase. A late ChampSelect response must never reopen access in GameStart.
    let mut bootstrap = Some(Box::pin(initial));
    loop {
        let phase = tokio::select! {
            biased;
            frame = read.next() => match frame {
                Some(Ok(Message::Text(text))) => {
                    let phase = parse_lcu_gameflow_ws_frame(&text);
                    if phase.is_none() && state.phase.load(Ordering::Acquire) == PHASE_LOBBY &&
                        text.contains(LOBBY_WS_EVENT) {
                        lobby_event();
                    }
                    phase
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                _ => None,
            },
            result = async { bootstrap.as_mut().unwrap().await }, if bootstrap.is_some() => {
                bootstrap = None;
                result
            }
        };
        if let Some(next) = phase {
            bootstrap = None;
            state.set_phase(phase_code(&next));
            phase_event(next);
        }
    }
}

/// 启动只读 WebSocket，订阅阶段和组队名单变更，对局进行中零轮询。
#[tauri::command]
pub async fn lcu_watcher_start(
    app: AppHandle,
    state: State<'_, LcuWatcherState>,
) -> Result<LcuWatcherStatus, String> {
    let discovery = tokio::task::spawn_blocking(discover_lcu_process)
        .await
        .map_err(|_| "lcu_discover_failed".to_string())?;

    let mut guard = state.task.lock().await;
    state.port.store(0, Ordering::Release);
    state.set_phase(PHASE_UNKNOWN);
    if let Some(existing) = guard.take() {
        existing.abort();
        let _ = existing.await;
    }
    state.set_phase(PHASE_UNKNOWN);

    let Some(creds) = discovery.credentials else {
        let status = LcuWatcherStatus {
            connected: false,
            port: None,
            hint: discovery.hint,
        };
        let _ = app.emit("lcu-status", &status);
        return Ok(status);
    };

    let ws_url = format!("wss://127.0.0.1:{}/", creds.port);
    let mut request = ws_url
        .into_client_request()
        .map_err(|_| "lcu_ws_request_invalid".to_string())?;
    let auth = base64::engine::general_purpose::STANDARD
        .encode(format!("riot:{}", creds.password));
    let header = HeaderValue::from_str(&format!("Basic {auth}"))
        .map_err(|_| "lcu_auth_header_invalid".to_string())?;
    request.headers_mut().insert("Authorization", header);

    let tls_config = rustls::ClientConfig::builder()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(LoopbackSelfSignedVerifier))
        .with_no_client_auth();

    let (ws_stream, _) = match tokio_tungstenite::connect_async_tls_with_config(
        request,
        None,
        false,
        Some(Connector::Rustls(Arc::new(tls_config))),
    )
    .await
    {
        Ok(pair) => pair,
        Err(_) => {
            let status = LcuWatcherStatus {
                connected: false,
                port: Some(creds.port),
                hint: "无法连接本地 LCU WebSocket，请确认客户端已完全进入大厅。".to_string(),
            };
            let _ = app.emit("lcu-status", &status);
            return Ok(status);
        }
    };

    state.port.store(creds.port, Ordering::Release);
    let connected = LcuWatcherStatus {
        connected: true,
        port: Some(creds.port),
        hint: "已连接本地国服 LCU 只读事件流（对局中零轮询）。".to_string(),
    };
    let _ = app.emit("lcu-status", &connected);

    let handle = tokio::spawn(async move {
        let phase_state = app.state::<LcuWatcherState>();
        let (mut write, read) = ws_stream.split();
        let gameflow = format!("[5, \"{GAMEFLOW_WS_EVENT}\"]");
        let lobby = format!("[5, \"{LOBBY_WS_EVENT}\"]");
        if write.send(Message::Text(gameflow)).await.is_ok() && write.send(Message::Text(lobby)).await.is_ok() {
            watch_phases(read, initial_phase(&creds), &phase_state,
                |phase| { let _ = app.emit("lcu-gameflow-phase", phase); },
                || { let _ = app.emit("lcu-lobby-changed", ()); },
            ).await;
        }
        phase_state.set_phase(PHASE_UNKNOWN);
        phase_state.port.store(0, Ordering::Release);
        let _ = app.emit(
            "lcu-status",
            LcuWatcherStatus {
                connected: false,
                port: None,
                hint: "本地大厅连接已断开。".to_string(),
            },
        );
    });

    *guard = Some(handle);
    Ok(connected)
}

#[tauri::command]
pub async fn lcu_watcher_stop(
    app: AppHandle,
    state: State<'_, LcuWatcherState>,
) -> Result<(), String> {
    let mut guard = state.task.lock().await;
    state.port.store(0, Ordering::Release);
    state.set_phase(PHASE_UNKNOWN);
    if let Some(existing) = guard.take() {
        existing.abort();
        let _ = existing.await;
    }
    state.set_phase(PHASE_UNKNOWN);
    state.port.store(0, Ordering::Release);
    let _ = app.emit(
        "lcu-status",
        LcuWatcherStatus {
            connected: false,
            port: None,
            hint: "已停止本地 LCU 只读监听。".to_string(),
        },
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_lcu_cmdline_and_enforces_readonly_whitelist() {
        let cmd = "\"C:\\Riot\\LeagueClientUx.exe\" \"--remoting-auth-token=tok_99-A\" \"--app-port=51234\"";
        assert_eq!(
            parse_lcu_command_line(cmd),
            Some(LcuCredentials {
                port: 51234,
                password: "tok_99-A".to_string()
            })
        );

        assert!(is_allowed_lcu_get_path("/lol-lobby/v2/lobby"));
        assert!(is_allowed_lcu_get_path("/lol-lobby/v2/lobby/members"));
        assert!(!is_allowed_lcu_get_path("/lol-lobby/v2/lobby/members/extra"));
        assert!(is_allowed_lcu_get_path("/lol-match-history/v1/games/12345/timeline"));
        assert!(is_allowed_lcu_get_path("/lol-match-history/v1/game-timelines/12345"));
        assert!(!is_allowed_lcu_get_path("/lol-lobby/v2/lobby-extra"));
        assert!(!is_allowed_lcu_get_path("/lol-match-history/v1/game-timelines/%2e%2e"));
        assert_eq!(phase_code("InProgress"), PHASE_IN_GAME);
        assert_eq!(phase_code("GameStart"), PHASE_IN_GAME);
        assert_eq!(phase_code("Reconnect"), PHASE_IN_GAME);
        assert!(!is_allowed_lcu_get_path("/lol-matchmaking/v1/ready-check/accept"));
        assert!(!is_allowed_lcu_get_path("/lol-lobby/v2/lobby/../champ-select"));
        assert!(!is_allowed_lcu_get_path("https://127.0.0.1:2999/liveclientdata/allgamedata"));
    }

    #[test]
    fn parses_lcu_gameflow_ws_event() {
        let frame = r#"[8,"OnJsonApiEvent_lol-gameflow_v1_gameflow-phase",{"data":"EndOfGame","eventType":"Update"}]"#;
        assert_eq!(
            parse_lcu_gameflow_ws_frame(frame).as_deref(),
            Some("EndOfGame")
        );
        assert_eq!(parse_lcu_gameflow_ws_frame(r#"[8,"OtherEvent",{"data":"Lobby"}]"#), None);
    }

    #[tokio::test]
    async fn already_in_champion_select_needs_no_phase_change_to_start() {
        let state = LcuWatcherState::default();
        let mut seen = Vec::new();
        let stream = futures_util::stream::once(async {
            tokio::task::yield_now().await;
            Ok::<_, ()>(Message::Close(None))
        });
        watch_phases(Box::pin(stream), async { Some("ChampSelect".into()) }, &state,
            |phase| seen.push(phase), || panic!("unexpected lobby")).await;
        assert_eq!(seen, ["ChampSelect"]);
        assert!(allows_http(state.phase.load(Ordering::Acquire)));
    }

    #[tokio::test]
    async fn websocket_wins_over_stale_bootstrap_and_blocks_lobby_in_game() {
        for phase in ["InProgress", "GameStart", "Reconnect", "Unrecognized"] {
            let state = LcuWatcherState::default();
            let mut seen = Vec::new();
            let frames = futures_util::stream::iter([
                Ok::<_, ()>(Message::Text(format!(r#"[8,"{GAMEFLOW_WS_EVENT}",{{"data":"{phase}"}}]"#))),
                Ok(Message::Text(format!(r#"[8,"{LOBBY_WS_EVENT}",{{}}]"#))),
            ]).chain(futures_util::stream::once(async {
                tokio::task::yield_now().await;
                Ok(Message::Close(None))
            }));
            watch_phases(Box::pin(frames), async { Some("ChampSelect".into()) }, &state,
                |next| seen.push(next), || panic!("unexpected lobby")).await;
            assert_eq!(seen, [phase]);
            assert!(!allows_http(state.phase.load(Ordering::Acquire)));
        }
    }

    #[tokio::test]
    async fn restriction_interrupts_an_active_wait_and_survives_immediate_reopen() {
        let state = LcuWatcherState::default();
        state.set_phase(PHASE_SAFE);
        let epoch = state.restricted_epoch.load(Ordering::Acquire);
        let mut phase_rx = state.phase_tx.subscribe();
        let waiter = wait_until_restricted(&mut phase_rx, &state.restricted_epoch, epoch);
        tokio::pin!(waiter);
        assert!(futures_util::poll!(&mut waiter).is_pending());

        state.set_phase(PHASE_LOBBY);
        assert!(futures_util::poll!(&mut waiter).is_pending());
        state.set_phase(PHASE_IN_GAME);
        state.set_phase(PHASE_SAFE);
        tokio::time::timeout(Duration::from_secs(1), waiter).await.expect("restriction wakes request");

        state.set_phase(PHASE_UNKNOWN);
        let epoch = state.restricted_epoch.load(Ordering::Acquire);
        let rejected = request_lcu_json(
            1, "synthetic", "/lol-lobby/v2/lobby", state.phase_tx.subscribe(), &state.restricted_epoch, epoch,
        ).await;
        assert_eq!(rejected.unwrap_err(), "client_phase_unavailable");
    }

    #[test]
    fn ace_redline_static_audit_on_rust_sources() {
        let src_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let forbidden = [
            "OpenProcess",
            "ReadProcessMemory",
            "WriteProcessMemory",
            "League of Legends.exe",
            "liveclientdata",
            ":2999",
        ];
        for entry in std::fs::read_dir(&src_dir).expect("read src-tauri/src") {
            let path = entry.expect("dir entry").path();
            if path.extension().and_then(|s| s.to_str()) != Some("rs") {
                continue;
            }
            let content = std::fs::read_to_string(&path).expect("read rs file");
            // 排除本测试数组字面量本身所在文件行之后的检查，改对非测试代码段审计
            let prod_code = content.split("#[cfg(test)]").next().unwrap_or(&content);
            for token in forbidden {
                assert!(
                    !prod_code.contains(token),
                    "ACE 红线违规: {:?} 包含禁用词 {}",
                    path,
                    token
                );
            }
        }
    }
}
