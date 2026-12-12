# T05 · KOOK 通知模块（独立可联调）

只依赖 `src/shared` 类型；不等 T02/T03/T04。T06 在锁定 `VerdictCard` / `NightLedger` 后调用一次即可。

```ts
import { createNotifier } from './index';
const notifier = createNotifier(config /* AppConfig 的 kook + copyToClipboard */, {
  // T06 用 Tauri 注入原生网络/剪贴板，前端不直接 fetch
  fetch: tauriFetch, clipboard: tauriClipboard, wait: tauriWait,
});
const r1 = await notifier.notifyVerdict(lockedCard);
const r2 = await notifier.notifyNightLedger(lockedLedger);
// r.send.status / r.clipboard.status / r.manualCopyText（永远可手动复制）
```

- `POST https://www.kookapp.cn/api/v3/message/create`，`type=10`，`content` 为 1 张卡的 JSON 字符串，`Authorization: Bot`，`redirect: 'error'`；不打印 Token 与请求/响应原文。
- `index.ts` 只导出 `ClipboardAdapter` 类型，浏览器 bundle 不会牵连 `node:child_process/fs/path`。未注入剪贴板时返回 `clipboard.status: 'unavailable'`；只有 `kook-preview.ts` 从 `./clipboard` 直接导入 `createSystemClipboard`。
- 官方 nonce 仅回显、无服务端幂等：幂等靠本实例 `channel + matchId/sessionId` 的并发归并 + 已送达/送达不明记录。
- 仅明确未发送的 HTTP 429 按 `X-Rate-Limit-Reset` / `Retry-After` 退避重试 ≤3 次，每次尝试独立构造请求与 `AbortSignal.timeout`；超时/断连、408、5xx、响应丢失一律 `unknown` 并剪贴板保底，本实例不再自动重复 POST。
- 只有 HTTP 成功 + `code=0` + `data.msg_id` 才 `delivered`（不认根级 `msg_id`）。

## CLI：`npm run kook:preview`

默认离线只输出模拟卡 payload 与纯文本，不读真实配置、不发请求、**不写系统剪贴板**。显式 `--copy` 才允许调用系统剪贴板；`--no-copy` 仍可识别。联调须 `--send --input <locked.json>`，配置用共享 `AppConfigSchema` 校验，token 只从 gitignore 的 `config.local.json`（或 `--config`）读取。

`createSystemClipboard()` 用 pbcopy / clip / wl-copy / xclip / xsel，零额外依赖；Windows `clip` 的 stdin 写成带 BOM 的 UTF-16LE 以保留中文，其余平台 UTF-8。无适配或复制失败时仍输出 `manualCopyText`。

## 验证

`npm test`（含 `notifier.test.ts` 16 项，共 19 项）、`npm run build`。已用浏览器目标打包核对 `createNotifier` 可以从桌面入口导入。

已知边界：付款指令本身极多导致 content 超 8000 时 `finalize` 会抛错（不裁剪指令）；五排场景最多 5 条指令不受影响。
T06 后续：注入 Tauri 原生 `fetch`/`clipboard`/`wait`，锁定账单后各调用一次 `notifyVerdict` / `notifyNightLedger`，复用同一实例做幂等。

## T05B · 频道按钮投票 + 桌面兜底（T06 真正接线）

`voting.ts` 导出 `createVotingSession(options, { fetch, timeoutMs? })`，纯逻辑 + 可注入 IO，**不建 WebSocket、不内置定时器、不宣称已实发**。输入为共享 `ArbitrationRequest`、游戏 `playerId → KOOK userId` 映射、当局 5 人、`channelId`、`nowMs`（截止 = `nowMs + 5m`）、唯一完整 `roundId`（建议 matchId）与 `botToken`（只进 `Authorization` 头）。

```ts
import { createVotingSession, createNotifier, VOTING_WINDOW_MS } from './index';
const s = createVotingSession({ request, userIdsByPlayerId, players, channelId,
  nowMs: Date.now(), roundId: matchId, botToken: kook.botToken }, { fetch: tauriFetch });
await s.start();                          // 一局仅 1 次 POST message/create（待投票卡）
s.handleEvent(parsedOfficialEvent, nowMs); // T06 原生 WebSocket 解析后的 s:0 事件
s.noteDisconnected();                      // 原生连接掉线通知 → 允许房主桌面代点
s.tick(nowMs);                             // T06 自计时（如每 1s），到点锁 useDefault
s.submitHostDecision(decision);            // 仅 fallback 可用，decision 必须是合法 ArbitrationDecision
await s.settle(lockedVerdictCard);         // 锁定后用同一 msg_id POST message/update 成最终卡（无按钮）
```

- **T06 负责**：官方网关的原生 WebSocket、解析 `s:0 / d.extra.type = message_btn_click`（body 的 `msg_id/user_id/value/target_id`）、Tauri `fetch`、自己的 5 分钟计时与 `tick`、把 T04 的 `ArbitrationDecision` 变成锁定 `VerdictCard`。本模块校验原消息 ID、频道、按钮值、身份、唯一完整 ID 与截止，重复/迟到/当事人/旁人点击只返回短码不改结果。
- **频道投票**仅用于败局争议。排除当事人，其余 4 人各投一次，首票锁定。「同意发包」4/4 提前通过，一票「本局免单」或超时即 `useDefault`。按钮用官方 `action-group` + `click: return-val`（`cards.ts` 的 `buildVotingCardMessage`）。胜局按档直接锁单，仅发送 `buildVerdictCardMessage` 生成的最终卡。
- **兜底互斥**：`KOOK 连接断开 / 无合格映射 / create 明确失败或送达未知` 才进 `fallback`，沿用同一截止、不开第二轮；切兜底或锁定后频道点击一律忽略。房主代点按 `legalDecision` 校验。
- **发布状态**：`state.publish` 为 `delivered | failed | unknown | unpublished`；`state.maySendFinalCard` 仅明确未发布时为 true，此时 T06 用已有 `createNotifier(config, { fetch, clipboard }).notifyVerdict(card)` 发最终卡。**`unknown` 绝不当未发布**：`settle` 返回 `skipped_create_unknown`，不另发频道结果，`state.finalPayload` / `state.localText` 保留本地结果。
- **更新重试**：`message/update` 只带 `msg_id` + 最终卡 `content`；失败/未知时 `state.pendingUpdateMsgId` 保留同一 msg_id，调 `settle(card)` 或 `retryUpdate()` 安全重试，成功后再调返回 `already_updated`。create 与 update 都用 `redirect: 'error'`、官方 URL、`Bot` auth，结果只出短码，不含 Token 与请求/响应原文。

验证：`npm test`（`voting.test.ts` 另有双场景通过/拒绝/超时、错频道错消息、当事人、重复、兜底互斥、原卡更新、送达未知等用例）、`npm run build`。本次全为离线模拟传输，未访问真实 KOOK。
