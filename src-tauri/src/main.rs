#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod clipboard;
mod export;
mod judge;
mod kook;
mod lcu;
mod protection;

fn main() {
    let _ = rustls::crypto::ring::default_provider().install_default();

    tauri::Builder::default()
        .manage(kook::KookWsState::default())
        .manage(lcu::LcuWatcherState::default())
        .invoke_handler(tauri::generate_handler![
            clipboard::clipboard_write_text,
            export::save_anonymized_json,
            judge::judge_play,
            protection::read_protection_image,
            kook::kook_post_json,
            kook::kook_ws_start,
            kook::kook_ws_stop,
            lcu::lcu_discover,
            lcu::lcu_get_json,
            lcu::lcu_watcher_start,
            lcu::lcu_watcher_stop,
        ])
        .run(tauri::generate_context!())
        .expect("failed to run the desktop application");
}
