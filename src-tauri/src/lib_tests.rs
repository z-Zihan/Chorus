use super::*;

// --- static commands ---

#[test]
fn server_and_ws_urls_point_at_local_server_port() {
    // No env override exists today; both URLs are fixed to the bundled server's port.
    assert_eq!(get_server_url(), "http://localhost:3210");
    assert_eq!(get_ws_url(), "ws://localhost:3210");
    assert!(is_tauri_env());
}

// --- NodeSidecar lifecycle ---
//
// The bundled `chorus-node` sidecar cannot be resolved from the test binary, so these drive
// `NodeSidecar::from_spawned` (the post-spawn half of `NodeSidecar::spawn`) with a plain
// `sleep` child spawned through the same shell plugin on a mock Tauri app.

#[cfg(unix)]
mod sidecar {
    use super::*;
    use std::time::{Duration, Instant};
    use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};

    const EXIT_TIMEOUT: Duration = Duration::from_secs(5);

    fn mock_app() -> tauri::App<MockRuntime> {
        mock_builder()
            .plugin(tauri_plugin_shell::init())
            .build(mock_context(noop_assets()))
            .unwrap()
    }

    fn spawn(app: &tauri::App<MockRuntime>, program: &str, args: &[&str]) -> (NodeSidecar, u32) {
        let (events, child) = app.shell().command(program).args(args).spawn().unwrap();
        let pid = child.pid();
        (NodeSidecar::from_spawned(events, child), pid)
    }

    fn is_alive(pid: u32) -> bool {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap()
            .success()
    }

    fn wait_until(timeout: Duration, mut condition: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if condition() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        condition()
    }

    fn holds_child(sidecar: &NodeSidecar) -> bool {
        sidecar.child.lock().unwrap().is_some()
    }

    #[test]
    fn kill_terminates_the_child_process() {
        let app = mock_app();
        let (sidecar, pid) = spawn(&app, "sleep", &["30"]);
        assert!(is_alive(pid));
        assert!(holds_child(&sidecar));

        sidecar.kill();

        assert!(!holds_child(&sidecar));
        assert!(
            wait_until(EXIT_TIMEOUT, || !is_alive(pid)),
            "sidecar pid {pid} still alive after kill"
        );
    }

    #[test]
    fn drop_kills_the_child_process() {
        let app = mock_app();
        let (sidecar, pid) = spawn(&app, "sleep", &["30"]);
        assert!(is_alive(pid));

        drop(sidecar);

        assert!(
            wait_until(EXIT_TIMEOUT, || !is_alive(pid)),
            "sidecar pid {pid} still alive after drop"
        );
    }

    #[test]
    fn repeated_kill_is_idempotent() {
        let app = mock_app();
        let (sidecar, pid) = spawn(&app, "sleep", &["30"]);

        sidecar.kill();
        sidecar.kill();
        assert!(!holds_child(&sidecar));
        assert!(wait_until(EXIT_TIMEOUT, || !is_alive(pid)));

        // Drop after explicit kills must not panic either.
        drop(sidecar);
    }

    #[test]
    fn concurrent_kills_release_and_reap_the_child() {
        let app = mock_app();
        let (sidecar, pid) = spawn(&app, "sleep", &["30"]);
        let start = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            for _ in 0..2 {
                scope.spawn(|| {
                    start.wait();
                    sidecar.kill();
                });
            }
        });

        assert!(!holds_child(&sidecar));
        assert!(wait_until(EXIT_TIMEOUT, || !is_alive(pid)));
    }

    #[test]
    fn nonzero_exit_with_output_clears_and_reaps_the_child() {
        let app = mock_app();
        let (sidecar, pid) = spawn(
            &app,
            "sh",
            &["-c", r"printf '\377\n'; printf 'error\n' >&2; exit 17"],
        );

        assert!(wait_until(EXIT_TIMEOUT, || !holds_child(&sidecar) && !is_alive(pid)));
        sidecar.kill();
    }

    #[test]
    fn self_signalled_exit_is_reaped_before_repeated_cleanup() {
        let app = mock_app();
        let (sidecar, pid) = spawn(&app, "sh", &["-c", r#"read -r line && kill -TERM "$$""#]);
        assert!(is_alive(pid));
        sidecar
            .child
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .write(b"go\n")
            .unwrap();

        assert!(wait_until(EXIT_TIMEOUT, || !holds_child(&sidecar)));
        assert!(!is_alive(pid));
        sidecar.kill();
        sidecar.kill();
        assert!(!holds_child(&sidecar));
        drop(sidecar);
        assert!(!is_alive(pid));
    }

    #[test]
    fn shell_kill_consumes_the_handle_and_succeeds_after_termination() {
        let app = mock_app();
        let (mut events, child) = app
            .shell()
            .command("sh")
            .args(["-c", "exit 23"])
            .spawn()
            .unwrap();
        let pid = child.pid();
        assert!(wait_until(EXIT_TIMEOUT, || matches!(
            events.try_recv(),
            Ok(CommandEvent::Terminated(status)) if status.code == Some(23)
        )));
        assert!(!is_alive(pid));

        // Even a late kill succeeds. The plugin takes ownership and its error
        // type does not return a child that NodeSidecar could put back.
        let kill: fn(CommandChild) -> Result<(), tauri_plugin_shell::Error> = CommandChild::kill;
        kill(child).unwrap();
    }

    #[test]
    fn child_exiting_on_its_own_clears_the_handle() {
        let app = mock_app();
        let (sidecar, _pid) = spawn(&app, "sh", &["-c", "exit 0"]);

        assert!(
            wait_until(EXIT_TIMEOUT, || !holds_child(&sidecar)),
            "monitor did not clear the child after it terminated"
        );

        // Nothing left to kill; must be a no-op.
        sidecar.kill();
    }
}
