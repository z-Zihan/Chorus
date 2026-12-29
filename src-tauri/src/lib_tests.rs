use super::*;

// --- static commands ---

#[test]
fn server_and_ws_urls_point_at_local_server_port() {
    // No env override exists today; both URLs are fixed to the bundled server's port.
    assert_eq!(get_server_url(), "http://localhost:3210");
    assert_eq!(get_ws_url(), "ws://localhost:3210");
    assert!(is_tauri_env());
}
