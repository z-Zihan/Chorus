use std::path::Path;
use std::sync::{Arc, Mutex};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};

#[cfg(not(debug_assertions))]
pub(super) const SERVER_SCRIPT_RELATIVE_PATH: &str = "packages/server/dist/index.js";

pub struct NodeSidecar {
    child: Arc<Mutex<Option<CommandChild>>>,
}

pub struct TracingState {
    pub(super) _guard: tracing_appender::non_blocking::WorkerGuard,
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

#[cfg(unix)]
#[cfg(test)]
#[path = "sidecar_tests.rs"]
mod tests;
