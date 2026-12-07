use crate::{blocking, document, Access};
use std::{
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{Manager, State};

const MAX_SESSION_BYTES: u64 = 256 * 1024 * 1024;
const MAX_APPROVED_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Default, Clone)]
pub(crate) struct RecoveryState {
    lock: Arc<Mutex<()>>,
    load_failed: Arc<AtomicBool>,
}

fn recovery_paths(app: &tauri::AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok((dir.join("recovery.json"), dir.join("approved-paths.json")))
}

fn read_raw_json(path: &Path, limit: u64, limit_err: &str) -> Result<String, String> {
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    if size > limit {
        return Err(limit_err.into());
    }
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > limit {
        return Err(limit_err.into());
    }
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

fn load_approved_file(path: &Path, access: &Access) -> Result<bool, String> {
    if !path.exists() {
        return Ok(false);
    }
    let raw = read_raw_json(path, MAX_APPROVED_BYTES, "授权路径文件过大")?;
    let paths: Vec<String> = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    for entry in paths {
        let candidate = PathBuf::from(&entry);
        if candidate.is_absolute() {
            access.insert(&candidate)?;
        }
    }
    Ok(true)
}

fn save_approved_file(path: &Path, access: &Access, sync: bool) -> Result<(), String> {
    let paths = access.list_strings()?;
    if paths.is_empty() {
        return match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        };
    }
    let bytes = serde_json::to_vec(&paths).map_err(|e| e.to_string())?;
    document::atomic_write_options(path, &bytes, sync)
}

fn migrate_legacy_approved_paths(raw_session: &str, access: &Access) -> Result<bool, String> {
    // 仅在旧版 recovery.json 含 approvedPaths 且尚未建立 approved-paths.json 时一次性提取。
    if !raw_session.contains("\"approvedPaths\"") {
        return Ok(false);
    }
    let parsed: serde_json::Value = serde_json::from_str(raw_session).map_err(|e| e.to_string())?;
    let Some(paths) = parsed
        .as_object()
        .and_then(|obj| obj.get("approvedPaths"))
        .and_then(|val| val.as_array())
    else {
        return Ok(false);
    };
    let mut migrated = false;
    for path in paths {
        if let Some(text) = path.as_str() {
            let candidate = PathBuf::from(text);
            if candidate.is_absolute() {
                access.insert(&candidate)?;
                migrated = true;
            }
        }
    }
    Ok(migrated)
}

fn load_recovery_files(
    session_path: &Path,
    approved_path: &Path,
    access: &Access,
) -> Result<Option<String>, String> {
    if !session_path.exists() {
        return Ok(None);
    }
    let raw = read_raw_json(session_path, MAX_SESSION_BYTES, "会话超过 256 MiB 限制")?;
    let trimmed = raw.trim_start();
    if !trimmed.starts_with('{') && !trimmed.starts_with('[') {
        return Err("恢复会话格式无效".into());
    }
    let had_approved = load_approved_file(approved_path, access)?;
    if !had_approved && migrate_legacy_approved_paths(&raw, access)? {
        let _ = save_approved_file(approved_path, access, true);
    }
    Ok(Some(raw))
}

fn save_recovery_files(
    session_path: &Path,
    approved_path: &Path,
    access: &Access,
    data: Option<String>,
    active_paths: Option<Vec<String>>,
    limit: usize,
    sync: bool,
) -> Result<(), String> {
    let Some(raw) = data else {
        let _ = std::fs::remove_file(approved_path);
        return match std::fs::remove_file(session_path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        };
    };
    if raw.len() > limit {
        return Err("会话超过 256 MiB 限制".into());
    }
    let trimmed = raw.trim();
    if (!trimmed.starts_with('{') || !trimmed.ends_with('}'))
        && (!trimmed.starts_with('[') || !trimmed.ends_with(']'))
    {
        return Err("会话必须是对象或旧版草稿数组".into());
    }
    if let Some(active) = active_paths {
        // 仅做交集裁剪，绝不通过前端参数新增授权路径。
        access.retain_paths(&active)?;
    }
    document::atomic_write_options(session_path, raw.as_bytes(), sync)?;
    save_approved_file(approved_path, access, sync)
}

#[tauri::command]
pub(crate) async fn recovery_load(
    app: tauri::AppHandle,
    access: State<'_, Access>,
    state: State<'_, RecoveryState>,
) -> Result<Option<String>, String> {
    let access = access.inner().clone();
    let state = state.inner().clone();
    blocking(move || {
        let _guard = state.lock.lock().map_err(|_| "恢复状态不可用")?;
        let (session_path, approved_path) = recovery_paths(&app)?;
        match load_recovery_files(&session_path, &approved_path, &access) {
            Ok(result) => {
                state.load_failed.store(false, Ordering::SeqCst);
                Ok(result)
            }
            Err(err) => {
                state.load_failed.store(true, Ordering::SeqCst);
                Err(err)
            }
        }
    })
    .await
}

#[tauri::command]
pub(crate) async fn recovery_save(
    app: tauri::AppHandle,
    access: State<'_, Access>,
    state: State<'_, RecoveryState>,
    data: Option<String>,
    active_paths: Option<Vec<String>>,
    sync: Option<bool>,
) -> Result<(), String> {
    let access = access.inner().clone();
    let state = state.inner().clone();
    blocking(move || {
        let _guard = state.lock.lock().map_err(|_| "恢复状态不可用")?;
        if state.load_failed.load(Ordering::SeqCst) {
            return Err("上次恢复会话读取失败，已保留原文件且禁止覆盖".into());
        }
        let (session_path, approved_path) = recovery_paths(&app)?;
        save_recovery_files(
            &session_path,
            &approved_path,
            &access,
            data,
            active_paths,
            MAX_SESSION_BYTES as usize,
            sync.unwrap_or(true),
        )
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_snapshot_preserves_previous_session() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("recovery.json");
        let approved = dir.path().join("approved-paths.json");
        let access = Access::default();
        save_recovery_files(
            &path,
            &approved,
            &access,
            Some(r#"{"version":1,"notes":[]}"#.into()),
            None,
            1024,
            true,
        )
        .unwrap();
        let before = std::fs::read(&path).unwrap();
        assert!(save_recovery_files(
            &path,
            &approved,
            &access,
            Some(format!(r#"{{"text":"{}"}}"#, "x".repeat(2048))),
            None,
            1024,
            true,
        )
        .is_err());
        assert!(save_recovery_files(
            &path,
            &approved,
            &access,
            Some("42".into()),
            None,
            1024,
            true,
        )
        .is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[test]
    fn recovery_paths_only_come_from_native_authorization() {
        let dir = tempfile::tempdir().unwrap();
        let chosen = dir.path().join("chosen.txt");
        let forged = dir.path().join("forged.txt");
        std::fs::write(&chosen, "ok").unwrap();
        let session_path = dir.path().join("recovery.json");
        let approved_path = dir.path().join("approved-paths.json");

        let access = Access::default();
        access.insert(&chosen).unwrap();
        let session_json = serde_json::json!({
            "version": 1,
            "notes": [],
            "approvedPaths": [forged.to_string_lossy()]
        })
        .to_string();
        save_recovery_files(
            &session_path,
            &approved_path,
            &access,
            Some(session_json),
            Some(vec![
                chosen.to_string_lossy().into_owned(),
                forged.to_string_lossy().into_owned(),
            ]),
            64 * 1024,
            true,
        )
        .unwrap();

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
        let session_path = dir.path().join("recovery.json");
        let approved_path = dir.path().join("approved-paths.json");
        let legacy_json = serde_json::json!({
            "version": 1,
            "notes": [],
            "approvedPaths": [legacy_file.to_string_lossy(), "relative.txt"]
        })
        .to_string();
        document::atomic_write(&session_path, legacy_json.as_bytes()).unwrap();

        let access = Access::default();
        let loaded = load_recovery_files(&session_path, &approved_path, &access)
            .unwrap()
            .unwrap();
        assert_eq!(loaded, legacy_json);
        assert!(access.contains(&legacy_file).unwrap());
        assert!(!access.contains(Path::new("relative.txt")).unwrap());
        assert!(approved_path.exists());
    }

    #[test]
    fn recovery_supports_large_session_and_atomic_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("recovery.json");
        let approved = dir.path().join("approved-paths.json");
        let access = Access::default();
        let raw = format!(
            r#"{{"version":1,"text":"{}"}}"#,
            "x".repeat(21 * 1024 * 1024)
        );
        save_recovery_files(
            &path,
            &approved,
            &access,
            Some(raw.clone()),
            None,
            MAX_SESSION_BYTES as usize,
            false,
        )
        .unwrap();
        assert_eq!(
            load_recovery_files(&path, &approved, &access)
                .unwrap()
                .as_deref(),
            Some(raw.as_str())
        );
        save_recovery_files(
            &path,
            &approved,
            &access,
            Some(r#"{"version":1,"notes":[]}"#.into()),
            None,
            MAX_SESSION_BYTES as usize,
            true,
        )
        .unwrap();
        assert_eq!(
            load_recovery_files(&path, &approved, &access)
                .unwrap()
                .as_deref(),
            Some(r#"{"version":1,"notes":[]}"#)
        );
    }
}
