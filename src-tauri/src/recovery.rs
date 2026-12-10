use crate::{document, Access};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, AtomicU64, Ordering}, Arc, Mutex},
};
use tauri::{ipc::{InvokeBody, Response}, Manager, State};

const MAX_SESSION_BYTES: u64 = 256 * 1024 * 1024;
const MAX_APPROVED_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Default, Clone)]
pub(crate) struct RecoveryState {
    lock: Arc<Mutex<()>>,
    load_failed: Arc<AtomicBool>,
    next_seq: Arc<AtomicU64>,
    last_written_seq: Arc<AtomicU64>,
}

fn recovery_paths(app: &tauri::AppHandle) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let blobs_dir = dir.join("recovery-blobs");
    std::fs::create_dir_all(&blobs_dir).map_err(|e| e.to_string())?;
    Ok((dir.join("recovery.json"), dir.join("approved-paths.json"), blobs_dir))
}

pub(crate) fn valid_blob_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn prune_blobs(blobs_dir: &Path, active_blobs: &[String]) {
    let keep: HashSet<&str> = active_blobs.iter().map(String::as_str).filter(|id| valid_blob_id(id)).collect();
    let Ok(entries) = std::fs::read_dir(blobs_dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("bin")
            && !keep.contains(path.file_stem().and_then(|s| s.to_str()).unwrap_or(""))
        {
            let _ = std::fs::remove_file(&path);
        }
    }
}

fn read_raw_json(path: &Path, limit: u64, limit_err: &str) -> Result<String, String> {
    let (bytes, _) = document::read_bounded(path, limit, limit_err)?;
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

fn load_approved_file(path: &Path, access: &Access) -> Result<bool, String> {
    if !path.exists() { return Ok(false); }
    let paths: Vec<String> = serde_json::from_str(&read_raw_json(path, MAX_APPROVED_BYTES, "授权路径文件过大")?)
        .map_err(|e| e.to_string())?;
    for entry in paths {
        let p = PathBuf::from(&entry);
        if p.is_absolute() { access.insert(&p)?; }
    }
    Ok(true)
}

fn save_approved_file(path: &Path, access: &Access, sync: bool) -> Result<(), String> {
    let bytes = serde_json::to_vec(&access.list_strings()?).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_APPROVED_BYTES { return Err("授权路径文件超过 4 MiB 限制".into()); }
    document::atomic_write_options(path, &bytes, sync)
}

fn migrate_legacy_approved_paths(raw: &str, access: &Access) -> Result<(), String> {
    if !raw.contains("\"approvedPaths\"") { return Ok(()); }
    let parsed: serde_json::Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    if let Some(paths) = parsed.as_object().and_then(|o| o.get("approvedPaths")).and_then(|v| v.as_array()) {
        for path in paths.iter().filter_map(|p| p.as_str()).map(PathBuf::from).filter(|p| p.is_absolute()) {
            access.insert(&path)?;
        }
    }
    Ok(())
}

pub(crate) fn load_recovery_files(
    session_path: &Path,
    approved_path: &Path,
    access: &Access,
) -> Result<Option<String>, String> {
    if !session_path.exists() { return Ok(None); }
    let raw = read_raw_json(session_path, MAX_SESSION_BYTES, "会话超过 256 MiB 限制")?;
    let trimmed = raw.trim_start();
    if !trimmed.starts_with('{') && !trimmed.starts_with('[') { return Err("恢复会话格式无效".into()); }
    serde_json::from_str::<serde::de::IgnoredAny>(trimmed).map_err(|_| "恢复会话 JSON 已损坏")?;
    if !load_approved_file(approved_path, access)? {
        migrate_legacy_approved_paths(&raw, access)?;
        let _ = save_approved_file(approved_path, access, true);
    }
    Ok(Some(raw))
}

#[cfg(test)]
pub(crate) fn save_recovery_files_test(
    session_path: &Path, approved_path: &Path, access: &Access,
    data: Option<String>, active_paths: Option<Vec<String>>, limit: usize, sync: bool,
) -> Result<(), String> {
    save_recovery_files(session_path, approved_path, access, data, active_paths, limit, sync)
}

fn save_recovery_files(
    session_path: &Path, approved_path: &Path, access: &Access,
    data: Option<String>, active_paths: Option<Vec<String>>, limit: usize, sync: bool,
) -> Result<(), String> {
    let Some(raw) = data else {
        access.clear()?;
        save_approved_file(approved_path, access, sync)?;
        return match std::fs::remove_file(session_path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        };
    };
    if raw.len() > limit { return Err("会话超过 256 MiB 限制".into()); }
    let t = raw.trim();
    if (!t.starts_with('{') || !t.ends_with('}')) && (!t.starts_with('[') || !t.ends_with(']')) {
        return Err("会话必须是对象或旧版草稿数组".into());
    }
    if let Some(active) = active_paths { access.retain_paths(&active)?; }
    save_approved_file(approved_path, access, sync)?;
    document::atomic_write_options(session_path, raw.as_bytes(), sync)
}

#[tauri::command]
pub(crate) fn recovery_load(
    app: tauri::AppHandle,
    access: State<'_, Access>,
    state: State<'_, RecoveryState>,
) -> Result<Option<String>, String> {
    let _guard = state.lock.lock().map_err(|_| "恢复状态不可用")?;
    let (session_path, approved_path, _) = recovery_paths(&app)?;
    match load_recovery_files(&session_path, &approved_path, &access) {
        Ok(res) => { state.load_failed.store(false, Ordering::SeqCst); Ok(res) }
        Err(err) => { state.load_failed.store(true, Ordering::SeqCst); Err(err) }
    }
}

#[tauri::command]
pub(crate) fn recovery_write_blob(
    app: tauri::AppHandle,
    state: State<'_, RecoveryState>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let blob_id = request.headers().get("x-znote-blob-id").and_then(|v| v.to_str().ok()).ok_or("缺少恢复分片标识")?;
    if !valid_blob_id(blob_id) { return Err("无效恢复分片标识".into()); }
    let sync = request.headers().get("x-znote-sync").and_then(|v| v.to_str().ok()).is_some_and(|v| v != "0");
    let InvokeBody::Raw(bytes) = request.body() else { return Err("恢复分片必须以二进制传输".into()) };
    if bytes.len() as u64 > MAX_SESSION_BYTES { return Err("恢复分片超过 256 MiB 限制".into()); }
    let _guard = state.lock.lock().map_err(|_| "恢复状态不可用")?;
    if state.load_failed.load(Ordering::SeqCst) { return Err("上次恢复会话读取失败，已保留原文件且禁止覆盖".into()); }
    let (_, _, blobs_dir) = recovery_paths(&app)?;
    document::atomic_write_options(&blobs_dir.join(format!("{blob_id}.bin")), bytes, sync)
}

#[tauri::command]
pub(crate) fn recovery_read_blob(
    app: tauri::AppHandle,
    state: State<'_, RecoveryState>,
    id: String,
) -> Result<Response, String> {
    if !valid_blob_id(&id) { return Err("无效恢复分片标识".into()); }
    let _guard = state.lock.lock().map_err(|_| "恢复状态不可用")?;
    let target = recovery_paths(&app)?.2.join(format!("{id}.bin"));
    if !target.exists() { return Ok(Response::new(Vec::new())); }
    Ok(Response::new(document::read_bounded(&target, MAX_SESSION_BYTES, "恢复分片超过 256 MiB 限制")?.0))
}

#[tauri::command]
pub(crate) fn recovery_save(
    app: tauri::AppHandle,
    access: State<'_, Access>,
    state: State<'_, RecoveryState>,
    data: Option<String>,
    active_paths: Option<Vec<String>>,
    active_blobs: Option<Vec<String>>,
    sync: Option<bool>,
) -> Result<(), String> {
    let seq = state.next_seq.fetch_add(1, Ordering::SeqCst) + 1;
    let _guard = state.lock.lock().map_err(|_| "恢复状态不可用")?;
    if state.load_failed.load(Ordering::SeqCst) { return Err("上次恢复会话读取失败，已保留原文件且禁止覆盖".into()); }
    if seq < state.last_written_seq.load(Ordering::SeqCst) { return Ok(()); }
    let (session_path, approved_path, blobs_dir) = recovery_paths(&app)?;
    save_recovery_files(&session_path, &approved_path, &access, data, active_paths, MAX_SESSION_BYTES as usize, sync.unwrap_or(true))?;
    if let Some(blobs) = active_blobs { prune_blobs(&blobs_dir, &blobs); }
    state.last_written_seq.store(seq, Ordering::SeqCst);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_snapshot_preserves_previous_session() {
        let dir = tempfile::tempdir().unwrap();
        let (path, approved, access) = (dir.path().join("recovery.json"), dir.path().join("approved-paths.json"), Access::default());
        save_recovery_files(&path, &approved, &access, Some(r#"{"version":1,"notes":[]}"#.into()), None, 1024, true).unwrap();
        let before = std::fs::read(&path).unwrap();
        assert!(save_recovery_files(&path, &approved, &access, Some(format!(r#"{{"text":"{}"}}"#, "x".repeat(2048))), None, 1024, true).is_err());
        assert!(save_recovery_files(&path, &approved, &access, Some("42".into()), None, 1024, true).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[test]
    fn recovery_paths_only_come_from_native_authorization() {
        let dir = tempfile::tempdir().unwrap();
        let (chosen, forged) = (dir.path().join("chosen.txt"), dir.path().join("forged.txt"));
        std::fs::write(&chosen, "ok").unwrap();
        let (session_path, approved_path, access) = (dir.path().join("recovery.json"), dir.path().join("approved-paths.json"), Access::default());
        access.insert(&chosen).unwrap();
        let session_json = serde_json::json!({ "version": 1, "notes": [], "approvedPaths": [forged.to_string_lossy()] }).to_string();
        save_recovery_files(&session_path, &approved_path, &access, Some(session_json), Some(vec![chosen.to_string_lossy().into_owned(), forged.to_string_lossy().into_owned()]), 64 * 1024, true).unwrap();
        let reloaded = Access::default();
        load_recovery_files(&session_path, &approved_path, &reloaded).unwrap();
        assert!(reloaded.contains(&chosen).unwrap());
        assert!(!reloaded.contains(&forged).unwrap());
    }

    #[test]
    fn migrates_legacy_embedded_approved_paths_once() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_file = dir.path().join("legacy.txt");
        std::fs::write(&legacy_file, "ok").unwrap();
        let (session_path, approved_path) = (dir.path().join("recovery.json"), dir.path().join("approved-paths.json"));
        let legacy_json = serde_json::json!({ "version": 1, "notes": [], "approvedPaths": [legacy_file.to_string_lossy(), "relative.txt"] }).to_string();
        document::atomic_write(&session_path, legacy_json.as_bytes()).unwrap();
        let access = Access::default();
        assert_eq!(load_recovery_files(&session_path, &approved_path, &access).unwrap().unwrap(), legacy_json);
        assert!(access.contains(&legacy_file).unwrap());
        assert!(!access.contains(Path::new("relative.txt")).unwrap());
        assert!(approved_path.exists());
    }

    #[test]
    fn recovery_supports_large_session_and_atomic_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let (path, approved, access) = (dir.path().join("recovery.json"), dir.path().join("approved-paths.json"), Access::default());
        let raw = format!(r#"{{"version":1,"text":"{}"}}"#, "x".repeat(21 * 1024 * 1024));
        save_recovery_files(&path, &approved, &access, Some(raw.clone()), None, MAX_SESSION_BYTES as usize, false).unwrap();
        assert_eq!(load_recovery_files(&path, &approved, &access).unwrap().as_deref(), Some(raw.as_str()));
        save_recovery_files(&path, &approved, &access, Some(r#"{"version":1,"notes":[]}"#.into()), None, MAX_SESSION_BYTES as usize, true).unwrap();
        assert_eq!(load_recovery_files(&path, &approved, &access).unwrap().as_deref(), Some(r#"{"version":1,"notes":[]}"#));
    }
}
