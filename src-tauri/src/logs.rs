use std::collections::VecDeque;
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use tauri::Manager;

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

pub(super) fn remove_expired_desktop_logs(log_dir: &Path) {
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
pub(super) fn get_desktop_logs(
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

#[cfg(test)]
#[path = "logs_tests.rs"]
mod tests;
