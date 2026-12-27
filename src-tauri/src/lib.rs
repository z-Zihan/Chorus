// A Rust toolchain is required to compile and package the actual Tauri desktop build.
use std::collections::VecDeque;
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconEvent},
    Manager,
};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};

const MAIN_WINDOW_LABEL: &str = "main";
const TRAY_ID: &str = "main";
const SHOW_WINDOW_MENU_ID: &str = "show_window";
const QUIT_MENU_ID: &str = "quit";
#[cfg(not(debug_assertions))]
const SERVER_SCRIPT_RELATIVE_PATH: &str = "packages/server/dist/index.js";

pub struct NodeSidecar {
    child: Arc<Mutex<Option<CommandChild>>>,
}

pub struct TracingState {
    _guard: tracing_appender::non_blocking::WorkerGuard,
}

impl NodeSidecar {
    pub fn spawn(
        app: &tauri::AppHandle,
        server_path: &Path,
        server_log_path: &Path,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let (events, child) = app
            .shell()
            .sidecar("chorus-node")?
            .env("NODE_ENV", "production")
            .env("SERVER_LOG_FILE", server_log_path)
            .env("CHORUS_PARENT_PID", std::process::id().to_string())
            .arg(server_path)
            .spawn()?;
        tracing::info!(pid = child.pid(), path = %server_path.display(), "server sidecar spawned");
        Ok(Self::from_spawned(events, child))
    }

    // Takes ownership of an already-spawned child and monitors its events. Split from `spawn`
    // so tests can drive the lifecycle with a plain shell command instead of the bundled sidecar.
    fn from_spawned(
        mut events: tauri::async_runtime::Receiver<CommandEvent>,
        child: CommandChild,
    ) -> Self {
        let shared_child = Arc::new(Mutex::new(Some(child)));
        let monitor_child = Arc::clone(&shared_child);
        tauri::async_runtime::spawn(async move {
            while let Some(event) = events.recv().await {
                match event {
                    CommandEvent::Stdout(line) => {
                        tracing::debug!(output = %String::from_utf8_lossy(&line), "server sidecar stdout");
                    }
                    CommandEvent::Stderr(line) => {
                        tracing::warn!(output = %String::from_utf8_lossy(&line), "server sidecar stderr");
                    }
                    CommandEvent::Error(error) => {
                        tracing::error!(%error, "server sidecar process error");
                    }
                    CommandEvent::Terminated(payload) => {
                        tracing::info!(code = ?payload.code, signal = ?payload.signal, "server sidecar exited");
                        if let Ok(mut guard) = monitor_child.lock() {
                            *guard = None;
                        }
                        break;
                    }
                    _ => {}
                }
            }
        });
        NodeSidecar {
            child: shared_child,
        }
    }

    pub fn kill(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(child) = guard.take() {
                tracing::info!(pid = child.pid(), "stopping server sidecar");
                if let Err(error) = child.kill() {
                    tracing::error!(%error, "failed to stop server sidecar");
                }
            }
        }
    }
}

impl Drop for NodeSidecar {
    fn drop(&mut self) {
        self.kill();
    }
}

#[tauri::command]
fn get_server_url() -> String {
    "http://localhost:3210".to_string()
}

#[tauri::command]
fn get_ws_url() -> String {
    "ws://localhost:3210".to_string()
}

#[tauri::command]
fn is_tauri_env() -> bool {
    true
}

// Retention runs before tracing is initialized, so report these errors to stderr.
fn log_io<T>(result: io::Result<T>, action: &str, path: &Path) -> Option<T> {
    result
        .inspect_err(|error| eprintln!("Failed to {action} {}: {error}", path.display()))
        .ok()
}

fn log_modified(path: &Path) -> Option<SystemTime> {
    log_io(
        path.metadata().and_then(|meta| meta.modified()),
        "read modification time for",
        path,
    )
}

fn desktop_log_files(log_dir: &Path) -> Vec<PathBuf> {
    let Some(entries) = log_io(std::fs::read_dir(log_dir), "list log directory", log_dir) else {
        return Vec::new();
    };
    sorted_desktop_logs(log_dir, entries)
}

fn sorted_desktop_logs(
    log_dir: &Path,
    entries: impl Iterator<Item = io::Result<std::fs::DirEntry>>,
) -> Vec<PathBuf> {
    let mut files = entries
        .filter_map(|entry| {
            let entry = log_io(entry, "read entry in", log_dir)?;
            let path = entry.path();
            let name = path.file_name()?.to_str()?;
            if name != "chorus.log" && !name.starts_with("chorus.log.") {
                return None;
            }
            let kind = log_io(entry.file_type(), "get file type for", &path)?;
            kind.is_file().then(|| (log_modified(&path), path))
        })
        .collect::<Vec<_>>();
    // Snapshot each mtime once and break ties by the date in daily log names.
    files.sort_unstable();
    files.into_iter().map(|(_, path)| path).collect()
}

const DESKTOP_LOG_RETENTION: Duration = Duration::from_secs(7 * 24 * 60 * 60);

fn remove_expired_desktop_logs(log_dir: &Path) {
    remove_desktop_logs_older_than(log_dir, SystemTime::now());
}

fn remove_desktop_logs_older_than(log_dir: &Path, now: SystemTime) {
    let Some(cutoff) = now.checked_sub(DESKTOP_LOG_RETENTION) else {
        // No representable modification time can be older than this cutoff.
        return;
    };
    remove_desktop_logs_before(desktop_log_files(log_dir), cutoff);
}

fn remove_desktop_logs_before(files: Vec<PathBuf>, cutoff: SystemTime) {
    for path in files {
        if log_modified(&path).is_some_and(|modified| modified < cutoff) {
            log_io(std::fs::remove_file(&path), "remove expired log", &path);
        }
    }
}

#[tauri::command]
fn get_desktop_logs(
    app: tauri::AppHandle,
    limit: Option<usize>,
) -> Result<Vec<serde_json::Value>, String> {
    let log_dir = app
        .path()
        .app_log_dir()
        .map_err(|error| error.to_string())?;
    read_desktop_logs(&log_dir, limit)
}

fn read_desktop_logs(
    log_dir: &Path,
    limit: Option<usize>,
) -> Result<Vec<serde_json::Value>, String> {
    read_desktop_log_files(desktop_log_files(log_dir), limit)
}

fn read_desktop_log_files(
    files: Vec<PathBuf>,
    limit: Option<usize>,
) -> Result<Vec<serde_json::Value>, String> {
    let keep = limit.unwrap_or(500).min(2_000);
    let mut records = Vec::with_capacity(keep);
    // Collect newest first. Commit a file's tail only after reading it successfully.
    for path in files.into_iter().rev() {
        match read_desktop_log_tail(&path, keep - records.len()) {
            Ok(tail) => records.extend(tail.into_iter().rev()),
            Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                return Err(error.to_string())
            }
            Err(error) => eprintln!("Failed to read desktop log {}: {error}", path.display()),
        }
    }
    records.reverse();
    Ok(records)
}

// Bound even a file with no line breaks. Allow LF or CRLF in addition to the payload.
const MAX_LOG_LINE_BYTES: usize = 1024 * 1024;
const LOG_CHUNK_BYTES: usize = MAX_LOG_LINE_BYTES + 2;

fn read_desktop_log_tail(path: &Path, keep: usize) -> io::Result<VecDeque<serde_json::Value>> {
    let mut reader = BufReader::new(std::fs::File::open(path)?);
    let mut records = VecDeque::with_capacity(keep);
    let mut buf = Vec::new();
    let mut skipping = false;
    loop {
        let n = reader
            .by_ref()
            .take(LOG_CHUNK_BYTES as u64)
            .read_until(b'\n', &mut buf)?;
        if n == 0 && buf.is_empty() {
            return Ok(records);
        }
        let complete = buf.ends_with(b"\n") || n < LOG_CHUNK_BYTES;
        let line = buf
            .strip_suffix(b"\r\n")
            .or_else(|| buf.strip_suffix(b"\n"))
            .unwrap_or(&buf);
        if !skipping && line.len() > MAX_LOG_LINE_BYTES {
            eprintln!(
                "Skipping log line over {MAX_LOG_LINE_BYTES} bytes in {}",
                path.display()
            );
            skipping = true;
        }
        // Validate the entire stream, including discarded records and limit zero.
        let text = match std::str::from_utf8(line) {
            Ok(text) => text,
            Err(error) if !complete && error.error_len().is_none() => {
                // Carry just the unfinished UTF-8 character into the next chunk.
                buf.drain(..error.valid_up_to());
                continue;
            }
            Err(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "stream did not contain valid UTF-8",
                ))
            }
        };
        if !skipping && keep > 0 {
            if let Ok(record) = serde_json::from_str(text) {
                if records.len() == keep {
                    records.pop_front();
                }
                records.push_back(record);
            }
        }
        if complete {
            skipping = false;
        }
        buf.clear();
    }
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        tracing::info!(window = MAIN_WINDOW_LABEL, "showing application window");
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            get_server_url,
            get_ws_url,
            is_tauri_env,
            get_desktop_logs,
        ])
        .setup(|app| {
            let log_dir = app.path().app_log_dir()?;
            std::fs::create_dir_all(&log_dir)?;
            remove_expired_desktop_logs(&log_dir);
            let file_appender = tracing_appender::rolling::daily(&log_dir, "chorus.log");
            let (non_blocking, guard) = tracing_appender::non_blocking(file_appender);
            let env_filter = tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
            let _ = tracing_subscriber::fmt()
                .with_env_filter(env_filter)
                .with_ansi(false)
                .json()
                .with_writer(non_blocking)
                .try_init();
            app.manage(TracingState { _guard: guard });
            let default_panic_hook = std::panic::take_hook();
            std::panic::set_hook(Box::new(move |panic_info| {
                tracing::error!(panic = %panic_info, "desktop panic");
                default_panic_hook(panic_info);
            }));
            tracing::info!("Chorus application started");

            let show_window =
                MenuItem::with_id(app, SHOW_WINDOW_MENU_ID, "显示窗口", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, QUIT_MENU_ID, "退出", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&show_window, &quit])?;
            let tray = app
                .tray_by_id(TRAY_ID)
                .ok_or_else(|| std::io::Error::other("configured system tray was not created"))?;
            tray.set_menu(Some(tray_menu))?;

            #[cfg(not(debug_assertions))]
            {
                // The production bundle copies this relative path into Tauri's resource directory.
                let server_path = app.path().resource_dir()?.join(SERVER_SCRIPT_RELATIVE_PATH);
                let server_log_path = log_dir.join("server.log");
                app.manage(NodeSidecar::spawn(
                    app.handle(),
                    &server_path,
                    &server_log_path,
                )?);
            }

            Ok(())
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            SHOW_WINDOW_MENU_ID => {
                tracing::info!("show-window tray menu clicked");
                show_main_window(app)
            }
            QUIT_MENU_ID => {
                tracing::info!("quit tray menu clicked");
                app.exit(0)
            }
            _ => {}
        })
        .on_tray_icon_event(|app, event| {
            if let TrayIconEvent::Click {
                id,
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                if id.as_ref() == TRAY_ID {
                    tracing::info!("tray icon clicked");
                    show_main_window(app);
                }
            }
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. }
                if !cfg!(debug_assertions) && window.label() == MAIN_WINDOW_LABEL =>
            {
                api.prevent_close();
                tracing::info!(window = window.label(), "hiding application window");
                let _ = window.hide();
            }
            tauri::WindowEvent::Destroyed => {
                tracing::info!(window = window.label(), "application window destroyed");
                if let Some(sidecar) = window.app_handle().try_state::<NodeSidecar>() {
                    sidecar.kill();
                }
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("error while building Chorus")
        .run(|app, event| {
            if matches!(
                event,
                tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }
            ) {
                if let Some(sidecar) = app.try_state::<NodeSidecar>() {
                    sidecar.kill();
                }
            }
        });
}

#[cfg(test)]
#[path = "lib_tests.rs"]
mod tests;
