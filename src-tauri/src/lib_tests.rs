use super::*;
use std::fs::File;
use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

// Unique per-test scratch directory under the system temp dir, removed on drop.
struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "chorus-tauri-test-{}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed),
            name
        ));
        std::fs::create_dir_all(&dir).unwrap();
        TempDir(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }

    fn file(&self, name: &str, content: &str, modified: SystemTime) -> PathBuf {
        let path = self.0.join(name);
        let mut file = File::create(&path).unwrap();
        file.write_all(content.as_bytes()).unwrap();
        file.set_modified(modified).unwrap();
        path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn at(secs: u64) -> SystemTime {
    SystemTime::UNIX_EPOCH + Duration::from_secs(secs)
}

fn file_names(paths: &[PathBuf]) -> Vec<String> {
    paths
        .iter()
        .map(|path| path.file_name().unwrap().to_str().unwrap().to_string())
        .collect()
}

// --- static commands ---

#[test]
fn server_and_ws_urls_point_at_local_server_port() {
    // No env override exists today; both URLs are fixed to the bundled server's port.
    assert_eq!(get_server_url(), "http://localhost:3210");
    assert_eq!(get_ws_url(), "ws://localhost:3210");
    assert!(is_tauri_env());
}

// --- desktop_log_files ---

#[test]
fn log_files_empty_dir_yields_nothing() {
    let dir = TempDir::new("empty");
    assert!(desktop_log_files(dir.path()).is_empty());
}

#[test]
fn log_files_missing_dir_yields_nothing() {
    let dir = TempDir::new("missing");
    assert!(desktop_log_files(&dir.path().join("does-not-exist")).is_empty());
}

#[test]
fn log_io_errors_reach_stderr_and_allow_other_files_to_proceed() {
    // Retention runs before the tracing subscriber is installed. Capture real
    // stderr without changing other tests' global writers or permissions.
    const CHILD: &str = "CHORUS_TEST_LOG_STDERR";
    if std::env::var_os(CHILD).is_none() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                std::thread::current().name().unwrap(),
                "--nocapture",
            ])
            .env(CHILD, "1")
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{stderr}");
        for expected in [
            "missing-log-directory",
            "broken entry",
            "chorus.log.swapped",
            "chorus.log.gone",
        ] {
            assert!(stderr.contains(expected), "missing {expected} in {stderr}");
        }
        return;
    }

    let dir = TempDir::new("io-errors");
    let missing = dir.path().join("missing-log-directory");
    assert!(read_desktop_logs(&missing, None).unwrap().is_empty());

    let old = dir.file("chorus.log.old", &record_lines(0..1), at(1_000));
    let bad_entry = Err(io::Error::other("broken entry"));
    let entries = std::iter::once(bad_entry).chain(std::fs::read_dir(dir.path()).unwrap());
    assert_eq!(
        sorted_desktop_logs(dir.path(), entries).as_slice(),
        std::slice::from_ref(&old)
    );

    let gone = dir.path().join("chorus.log.gone");
    let new = dir.file("chorus.log.new", &record_lines(1..2), at(2_000));
    let records = read_desktop_log_files(vec![old.clone(), gone, new], Some(2)).unwrap();
    assert_eq!(record_numbers(&records), [0, 1]);

    // Simulate a file replaced by a directory between listing and deletion.
    // This also fails when the tests run with elevated permissions.
    let swapped = dir.path().join("chorus.log.swapped");
    std::fs::create_dir(&swapped).unwrap();
    let cutoff = SystemTime::now() + Duration::from_secs(60);
    remove_desktop_logs_before(vec![swapped.clone(), old.clone()], cutoff);
    assert!(swapped.is_dir());
    assert!(!old.exists());
}

#[test]
fn log_files_only_match_chorus_log_prefix() {
    let dir = TempDir::new("filter");
    let now = SystemTime::now();
    dir.file("chorus.log", "", now);
    dir.file("chorus.log.2026-12-01", "", now);
    dir.file("server.log", "", now);
    dir.file("other-chorus.log", "", now);
    dir.file("Chorus.log", "", now);
    dir.file("chorus.txt", "", now);

    let mut names = file_names(&desktop_log_files(dir.path()));
    names.sort();
    assert_eq!(names, ["chorus.log", "chorus.log.2026-12-01"]);
}

#[test]
fn log_files_sorted_oldest_modified_first_not_by_name() {
    let dir = TempDir::new("order");
    dir.file("chorus.log.a", "", at(3_000));
    dir.file("chorus.log.b", "", at(1_000));
    dir.file("chorus.log.c", "", at(2_000));

    assert_eq!(
        file_names(&desktop_log_files(dir.path())),
        ["chorus.log.b", "chorus.log.c", "chorus.log.a"]
    );
}

// --- remove_desktop_logs_older_than ---

#[test]
fn retention_keeps_logs_younger_than_seven_days() {
    let dir = TempDir::new("keep");
    let now = at(10_000_000);
    let fresh = dir.file("chorus.log.fresh", "", now - Duration::from_secs(60));
    let six_days = dir.file(
        "chorus.log.six-days",
        "",
        now - Duration::from_secs(6 * 24 * 60 * 60),
    );

    remove_desktop_logs_older_than(dir.path(), now);

    assert!(fresh.exists());
    assert!(six_days.exists());
}

#[test]
fn retention_deletes_logs_older_than_seven_days() {
    let dir = TempDir::new("delete");
    let now = at(10_000_000);
    let old = dir.file(
        "chorus.log.old",
        "",
        now - Duration::from_secs(8 * 24 * 60 * 60),
    );
    let fresh = dir.file("chorus.log.fresh", "", now);

    remove_desktop_logs_older_than(dir.path(), now);

    assert!(!old.exists());
    assert!(fresh.exists());
}

#[test]
fn retention_cutoff_is_exclusive() {
    let dir = TempDir::new("boundary");
    let modified = at(10_000_000);
    let path = dir.file("chorus.log", "", modified);

    // Exactly seven days old: `modified < cutoff` is false, so it is kept.
    remove_desktop_logs_older_than(dir.path(), modified + DESKTOP_LOG_RETENTION);
    assert!(path.exists());

    // One second past the window: deleted.
    remove_desktop_logs_older_than(
        dir.path(),
        modified + DESKTOP_LOG_RETENTION + Duration::from_secs(1),
    );
    assert!(!path.exists());
}

#[test]
fn retention_expires_logs_one_millisecond_after_seven_days_and_keeps_future_logs() {
    let dir = TempDir::new("precision");
    let modified = at(10_000_000);
    let boundary = modified + Duration::from_secs(604_800);
    let log = dir.file("chorus.log", "", modified);
    let future = dir.file("chorus.log.future", "", boundary + Duration::from_secs(60));

    remove_desktop_logs_older_than(dir.path(), boundary);
    assert!(log.exists());
    remove_desktop_logs_older_than(dir.path(), boundary + Duration::from_millis(1));
    assert!(!log.exists());
    assert!(future.exists());
}

#[test]
fn retention_never_touches_non_chorus_logs() {
    let dir = TempDir::new("foreign");
    let now = at(10_000_000);
    let ancient = now - Duration::from_secs(365 * 24 * 60 * 60);
    let server_log = dir.file("server.log", "", ancient);
    let other = dir.file("notes.txt", "", ancient);

    remove_desktop_logs_older_than(dir.path(), now);

    assert!(server_log.exists());
    assert!(other.exists());
}

#[test]
fn retention_leaves_similarly_named_files_alone() {
    let dir = TempDir::new("retention-names");
    let old = at(1_000);
    let unrelated = dir.file("chorus.logbook", "notes", old);
    let log = dir.file("chorus.log.2026-12-01", "", old);

    remove_desktop_logs_older_than(dir.path(), old + Duration::from_secs(8 * 24 * 60 * 60));

    assert!(unrelated.exists());
    assert!(!log.exists());
}

#[cfg(unix)]
#[test]
fn retention_leaves_symlinks_to_expired_files_alone() {
    let dir = TempDir::new("retention-links");
    let target = dir.file("server.log", "", at(1_000));
    let link = dir.path().join("chorus.log.link");
    std::os::unix::fs::symlink(&target, &link).unwrap();

    remove_desktop_logs_older_than(dir.path(), at(10_000_000));

    assert!(link.is_symlink());
    assert!(target.exists());
}

#[test]
fn retention_with_now_before_retention_window_keeps_everything() {
    // The cutoff is before the Unix epoch, so a file at the epoch is still fresh.
    let dir = TempDir::new("underflow");
    let path = dir.file("chorus.log", "", SystemTime::UNIX_EPOCH);

    remove_desktop_logs_older_than(dir.path(), at(60));

    assert!(path.exists());
}

#[cfg(all(unix, target_pointer_width = "64"))]
#[test]
fn retention_keeps_pre_epoch_logs_when_the_cutoff_underflows() {
    let dir = TempDir::new("cutoff-underflow");
    // One second above the minimum signed 64-bit Unix timestamp.
    let now = SystemTime::UNIX_EPOCH - Duration::from_secs(i64::MAX.unsigned_abs());
    assert!(now.checked_sub(DESKTOP_LOG_RETENTION).is_none());
    let modified = SystemTime::UNIX_EPOCH - Duration::from_secs(60);
    let log = dir.file("chorus.log", "", modified);

    remove_desktop_logs_older_than(dir.path(), now);

    assert!(log.exists());
}

#[test]
fn remove_expired_desktop_logs_uses_wall_clock() {
    let dir = TempDir::new("wall-clock");
    let now = SystemTime::now();
    let old = dir.file(
        "chorus.log.old",
        "",
        now - DESKTOP_LOG_RETENTION - Duration::from_secs(60 * 60),
    );
    let fresh = dir.file("chorus.log", "", now);

    remove_expired_desktop_logs(dir.path());

    assert!(!old.exists());
    assert!(fresh.exists());
}

// --- read_desktop_logs ---

fn record_lines(range: std::ops::Range<usize>) -> String {
    range.map(|i| format!("{{\"n\":{i}}}\n")).collect()
}

fn record_numbers(records: &[serde_json::Value]) -> Vec<u64> {
    records.iter().map(|r| r["n"].as_u64().unwrap()).collect()
}

#[test]
fn read_logs_large_file_keeps_only_the_requested_tail() {
    let dir = TempDir::new("large");
    let path = dir.path().join("chorus.log");
    let message = "日志".repeat(32);
    {
        let mut file = std::io::BufWriter::new(File::create(&path).unwrap());
        for n in 0..50_000 {
            writeln!(file, r#"{{"n":{n},"message":"{message}"}}"#).unwrap();
        }
        file.flush().unwrap();
    }

    let records = read_desktop_logs(dir.path(), None).unwrap();
    assert_eq!(records.len(), 500);
    for (n, record) in (49_500..50_000).zip(&records) {
        assert_eq!(record, &serde_json::json!({"n": n, "message": message}));
    }
    // Draining a full-file Vec retains the allocation for all 50,000 values.
    eprintln!(
        "{} file bytes, {} returned slots of {} bytes",
        path.metadata().unwrap().len(),
        records.capacity(),
        std::mem::size_of::<serde_json::Value>()
    );
    assert!(records.capacity() <= 2 * records.len());
}

#[test]
fn read_logs_matches_full_file_reference_for_mixed_records() {
    let dir = TempDir::new("reference");
    let old = format!(
        "{}\n{{\"long\":\"{}\"}}\r\n",
        record_lines(0..2_500),
        "中文".repeat(8_000)
    );
    let new = "bad json\ntrue\r\n[1,2]\n\nnull\n{\"s\":\"a\\nb\"}\n42";
    dir.file("chorus.log.old", &old, at(1_000));
    dir.file("chorus.log.new", new, at(2_000));
    let all: Vec<_> = old
        .lines()
        .chain(new.lines())
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .collect();
    for limit in [None, Some(0), Some(1), Some(6), Some(500), Some(usize::MAX)] {
        let keep = limit.unwrap_or(500).min(2_000);
        assert_eq!(
            read_desktop_logs(dir.path(), limit).unwrap(),
            &all[all.len().saturating_sub(keep)..],
            "limit {limit:?}"
        );
    }
}

#[test]
fn read_logs_skips_oversized_lines_whole_and_checks_their_utf8() {
    let dir = TempDir::new("long-lines");
    let max = MAX_LOG_LINE_BYTES;
    let boundary = format!("\"{}\"", "x".repeat(max - 2));
    // A multi-byte character straddles the read boundary in a valid but
    // oversized JSON string. A later oversized line ends in valid JSON.
    let huge = format!("\"{}中{}\"", "x".repeat(max), "y".repeat(max));
    let content = format!("{boundary}\r\n{huge}\n{}42\ntrue", " ".repeat(max + 2));
    let path = dir.file("chorus.log", &content, at(1_000));
    let expected = vec![serde_json::Value::String("x".repeat(max - 2)), true.into()];
    let records = read_desktop_logs(dir.path(), Some(2)).unwrap();
    assert_eq!(records.len(), 2);
    assert!(
        records == expected,
        "only complete, in-budget records should count"
    );

    let mut invalid = huge.into_bytes();
    invalid[max + 5] = 0xff;
    std::fs::write(&path, &invalid).unwrap();
    assert!(read_desktop_logs(dir.path(), Some(0)).is_err());

    // An unfinished character at EOF must not be lost with the oversized line.
    std::fs::write(&path, &invalid[..max + 2]).unwrap();
    assert!(read_desktop_logs(dir.path(), None).is_err());
}

#[test]
fn read_logs_checks_utf8_even_outside_the_requested_tail() {
    let dir = TempDir::new("old-encoding");
    let path = dir.path().join("chorus.log.old");
    let mut old = File::create(&path).unwrap();
    old.write_all(b"\xff\n").unwrap();
    old.set_modified(at(1_000)).unwrap();
    drop(old);
    dir.file("chorus.log.new", &record_lines(0..2_500), at(2_000));
    assert_eq!(
        file_names(&desktop_log_files(dir.path())),
        ["chorus.log.old", "chorus.log.new"]
    );
    let expected = std::fs::read_to_string(path).unwrap_err().to_string();
    for limit in [Some(1), None, Some(0)] {
        assert_eq!(read_desktop_logs(dir.path(), limit).unwrap_err(), expected);
    }
}

#[test]
fn read_logs_concatenates_files_oldest_first_and_skips_non_json_lines() {
    let dir = TempDir::new("read");
    dir.file("chorus.log.new", "{\"n\":3}\n", at(2_000));
    dir.file(
        "chorus.log.old",
        "{\"n\":1}\nnot json\n\n{\"n\":2}\n",
        at(1_000),
    );
    dir.file("server.log", "{\"n\":99}\n", at(1_500));

    let records = read_desktop_logs(dir.path(), None).unwrap();
    assert_eq!(record_numbers(&records), [1, 2, 3]);
}

#[test]
fn read_logs_ignores_similarly_named_files() {
    let dir = TempDir::new("read-names");
    dir.file("chorus.log", &record_lines(0..1), at(1_000));
    dir.file("chorus.log.2026-12-01", &record_lines(1..2), at(2_000));
    dir.file("chorus.logger", &record_lines(2..3), at(3_000));
    dir.file("chorus.log-old", &record_lines(3..4), at(4_000));

    let records = read_desktop_logs(dir.path(), None).unwrap();
    assert_eq!(record_numbers(&records), [0, 1]);
}

#[test]
fn read_logs_skips_matching_directories() {
    let dir = TempDir::new("log-directory");
    std::fs::create_dir(dir.path().join("chorus.log.archive")).unwrap();
    dir.file("chorus.log", &record_lines(0..1), at(1_000));

    let records = read_desktop_logs(dir.path(), None).unwrap();
    assert_eq!(record_numbers(&records), [0]);
}

#[cfg(unix)]
#[test]
fn read_logs_skips_symlinks_to_files_outside_the_log_directory() {
    let dir = TempDir::new("read-links");
    let outside = TempDir::new("read-target");
    let target = outside.file("private.json", &record_lines(1..2), at(2_000));
    std::os::unix::fs::symlink(target, dir.path().join("chorus.log.link")).unwrap();
    dir.file("chorus.log", &record_lines(0..1), at(1_000));

    let records = read_desktop_logs(dir.path(), None).unwrap();
    assert_eq!(record_numbers(&records), [0]);
}

#[test]
fn read_logs_uses_daily_file_names_to_break_mtime_ties() {
    let dir = TempDir::new("same-mtime");
    // Copies of daily logs can all have the same timestamp.
    for day in (1..=7).rev() {
        dir.file(
            &format!("chorus.log.2026-12-{day:02}"),
            &record_lines(day..day + 1),
            at(1_000),
        );
    }

    let records = read_desktop_logs(dir.path(), Some(2)).unwrap();
    assert_eq!(record_numbers(&records), [6, 7]);
}

#[test]
fn read_logs_keeps_most_recent_records_up_to_limit() {
    let dir = TempDir::new("limit");
    dir.file("chorus.log.old", &record_lines(0..5), at(1_000));
    dir.file("chorus.log.new", &record_lines(5..10), at(2_000));

    let records = read_desktop_logs(dir.path(), Some(3)).unwrap();
    assert_eq!(record_numbers(&records), [7, 8, 9]);

    let records = read_desktop_logs(dir.path(), Some(0)).unwrap();
    assert!(records.is_empty());

    let records = read_desktop_logs(dir.path(), Some(100)).unwrap();
    assert_eq!(records.len(), 10);
}

#[test]
fn read_logs_counts_only_valid_records_across_file_boundaries() {
    let dir = TempDir::new("span");
    dir.file("chorus.log.归档", &record_lines(0..3), at(1_000));
    dir.file("chorus.log", "{\"n\":3}\r\ninvalid\r\n{\"n\":4}", at(2_000));

    let records = read_desktop_logs(dir.path(), Some(3)).unwrap();
    assert_eq!(record_numbers(&records), [2, 3, 4]);
}

#[test]
fn read_logs_reports_invalid_utf8_in_a_log_file() {
    let dir = TempDir::new("invalid-encoding");
    let path = dir.file("chorus.log", "", at(1_000));
    std::fs::write(path, b"{\"n\":0}\n\xff\n").unwrap();

    assert!(read_desktop_logs(dir.path(), None).is_err());
}

#[test]
fn read_logs_defaults_to_500_and_caps_at_2000() {
    let dir = TempDir::new("cap");
    dir.file("chorus.log", &record_lines(0..2_500), at(1_000));

    let records = read_desktop_logs(dir.path(), None).unwrap();
    assert_eq!(records.len(), 500);
    assert_eq!(records[0]["n"], 2_000);

    let records = read_desktop_logs(dir.path(), Some(10_000)).unwrap();
    assert_eq!(records.len(), 2_000);
    assert_eq!(records[0]["n"], 500);
    assert_eq!(records[1_999]["n"], 2_499);

    assert_eq!(
        read_desktop_logs(dir.path(), Some(usize::MAX)).unwrap(),
        records
    );
}

#[test]
fn read_logs_missing_dir_is_empty_not_error() {
    let dir = TempDir::new("read-missing");
    let records = read_desktop_logs(&dir.path().join("nope"), None).unwrap();
    assert!(records.is_empty());
}

// --- NodeSidecar lifecycle ---
//
// The bundled `chorus-node` sidecar cannot be resolved from the test binary, so these drive
// `NodeSidecar::from_spawned` (the post-spawn half of `NodeSidecar::spawn`) with a plain
// `sleep` child spawned through the same shell plugin on a mock Tauri app.

#[cfg(unix)]
mod sidecar {
    use super::*;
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
