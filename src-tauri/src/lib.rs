mod commands;
mod document;
#[cfg(any(target_os = "macos", test))]
mod macos;
#[cfg(test)]
mod pbt_tests;
mod recovery;

use commands::{
    native_export, native_make_writable, native_open, native_read_only, native_revoke_path,
    native_save,
};
use document::Document;
use recovery::{recovery_load, recovery_read_blob, recovery_save, recovery_write_blob, RecoveryState};
use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard,
    },
};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

/// 归一化路径比较键：存在时优先 canonicalize；Windows 去除 `\\?\` 前缀并按小写折合。
pub(crate) fn canonical_key(path: &Path) -> PathBuf {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| lexical_normalize(path));
    #[cfg(windows)]
    {
        let lower = resolved.to_string_lossy().to_lowercase();
        let stripped = lower
            .strip_prefix(r"\\?\unc\")
            .map(|rest| format!(r"\\{rest}"))
            .or_else(|| lower.strip_prefix(r"\\?\").map(str::to_owned))
            .unwrap_or(lower);
        PathBuf::from(stripped)
    }
    #[cfg(not(windows))]
    resolved
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => match out.components().next_back() {
                Some(Component::Normal(_)) => { out.pop(); }
                Some(Component::RootDir | Component::Prefix(_)) => {}
                _ => out.push(c.as_os_str()),
            },
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[derive(Default, Clone)]
pub(crate) struct Access(pub(crate) Arc<Mutex<HashMap<PathBuf, PathBuf>>>);

impl Access {
    fn lock(&self) -> Result<MutexGuard<'_, HashMap<PathBuf, PathBuf>>, String> {
        self.0.lock().map_err(|_| "路径状态不可用".into())
    }
    pub(crate) fn insert(&self, path: &Path) -> Result<(), String> {
        self.lock()?.insert(canonical_key(path), path.to_path_buf());
        Ok(())
    }
    pub(crate) fn contains(&self, path: &Path) -> Result<bool, String> {
        Ok(self.lock()?.contains_key(&canonical_key(path)))
    }
    pub(crate) fn remove(&self, path: &Path) -> Result<(), String> {
        self.lock()?.remove(&canonical_key(path));
        Ok(())
    }
    pub(crate) fn retain_paths(&self, active_paths: &[String]) -> Result<(), String> {
        let keep: HashSet<PathBuf> = active_paths.iter().map(|v| canonical_key(Path::new(v))).collect();
        self.lock()?.retain(|k, _| keep.contains(k));
        Ok(())
    }
    pub(crate) fn clear(&self) -> Result<(), String> {
        self.lock()?.clear();
        Ok(())
    }
    pub(crate) fn list_strings(&self) -> Result<Vec<String>, String> {
        let mut paths: Vec<String> = self.lock()?.values().map(|p| p.to_string_lossy().into_owned()).collect();
        paths.sort();
        Ok(paths)
    }
}

#[derive(Default)]
pub(crate) struct Writes(pub(crate) Arc<Mutex<()>>);
#[derive(Default)]
pub(crate) struct FrontendReady(pub(crate) Arc<AtomicBool>);
#[derive(Default)]
struct OpenRequests(Mutex<Vec<PathBuf>>);

#[tauri::command]
fn native_frontend_ready(ready: State<'_, FrontendReady>) {
    ready.0.store(true, Ordering::SeqCst);
}

pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("后台文件任务失败: {e}"))?
}

pub(crate) fn focus_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

const MAX_QUEUED_OPEN_FILES: usize = 16;

fn queue_open_paths(
    requests: &OpenRequests,
    args: impl IntoIterator<Item = PathBuf>,
    cwd: Option<&Path>,
) -> bool {
    let Ok(mut pending) = requests.0.lock() else { return false };
    let initial = pending.len();
    let mut keys: HashSet<PathBuf> = pending.iter().map(|p| canonical_key(p)).collect();
    for arg in args {
        if pending.len() >= MAX_QUEUED_OPEN_FILES { break; }
        let path = if arg.is_absolute() { arg } else if let Some(base) = cwd { base.join(arg) } else { continue };
        if path.is_file() && keys.insert(canonical_key(&path)) {
            pending.push(path);
        }
    }
    pending.len() > initial
}

#[derive(serde::Serialize)]
struct OpenedDocuments {
    documents: Vec<Document>,
    errors: Vec<String>,
}

#[tauri::command]
fn native_take_open_requests(
    requests: State<'_, OpenRequests>,
    access: State<'_, Access>,
) -> Result<OpenedDocuments, String> {
    let paths = std::mem::take(&mut *requests.0.lock().map_err(|_| "待打开文件状态不可用")?);
    read_open_requests(paths, &access)
}

fn read_open_requests(paths: Vec<PathBuf>, access: &Access) -> Result<OpenedDocuments, String> {
    let mut result = OpenedDocuments { documents: Vec::new(), errors: Vec::new() };
    for path in paths {
        match document::read(&path) {
            Ok(doc) => { access.insert(&path)?; result.documents.push(doc); }
            Err(error) => result.errors.push(format!("{}: {error}", path.file_name().unwrap_or_default().to_string_lossy())),
        }
    }
    Ok(result)
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let cwd_path = (!cwd.is_empty()).then(|| PathBuf::from(&cwd));
            if queue_open_paths(&app.state::<OpenRequests>(), args.into_iter().skip(1).map(PathBuf::from), cwd_path.as_deref()) {
                let _ = app.emit("associated-file-open", ());
            }
            focus_main(app);
        }))
        .manage(Access::default())
        .manage(Writes::default())
        .manage(OpenRequests::default())
        .manage(RecoveryState::default())
        .manage(FrontendReady::default())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            macos::setup(app.handle())?;
            let cwd = std::env::current_dir().ok();
            queue_open_paths(&app.state::<OpenRequests>(), std::env::args_os().skip(1).map(PathBuf::from), cwd.as_deref());
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<FrontendReady>().0.store(false, Ordering::SeqCst);
            }
        })
        .invoke_handler(tauri::generate_handler![
            native_open, native_take_open_requests, native_save, native_read_only,
            native_make_writable, native_revoke_path, native_export, native_frontend_ready,
            recovery_load, recovery_save, recovery_write_blob, recovery_read_blob
        ])
        .build(tauri::generate_context!())
        .expect("无法启动 zNote")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            macos::on_run_event(_app, &_event);
        });
}

#[cfg(test)]
mod association_tests {
    use super::*;

    #[test]
    fn associated_open_authorizes_only_successfully_read_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("note.txt");
        let binary = dir.path().join("binary.txt");
        std::fs::write(&path, "original").unwrap();
        std::fs::write(&binary, [0, 1, 2]).unwrap();
        let access = Access::default();
        let result = read_open_requests(vec![path.clone(), binary.clone()], &access).unwrap();
        assert_eq!(result.documents.len(), 1);
        assert_eq!(result.errors.len(), 1);
        assert!(access.contains(&path).unwrap());
        assert!(!access.contains(&binary).unwrap());
    }

    #[test]
    fn access_normalizes_paths_and_prunes_closed_files() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("Note.txt");
        let second = dir.path().join("Other.txt");
        std::fs::write(&first, "one").unwrap();
        std::fs::write(&second, "two").unwrap();
        let access = Access::default();
        access.insert(&first).unwrap();
        access.insert(&second).unwrap();
        #[cfg(windows)]
        {
            let lower = PathBuf::from(first.to_string_lossy().to_lowercase());
            assert!(access.contains(&lower).unwrap());
        }
        access
            .retain_paths(&[
                first.to_string_lossy().into_owned(),
                dir.path().join("forged.txt").to_string_lossy().into_owned(),
            ])
            .unwrap();
        assert!(access.contains(&first).unwrap());
        assert!(!access.contains(&second).unwrap());
        assert!(!access.contains(&dir.path().join("forged.txt")).unwrap());
    }

    #[test]
    fn queues_existing_files_regardless_of_extension() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("note.MD"), "# Note").unwrap();
        std::fs::write(dir.path().join("map.geojson"), "{}").unwrap();
        std::fs::write(dir.path().join("query.sql"), "select 1;").unwrap();
        std::fs::write(dir.path().join("image.png"), "not an image").unwrap();
        let requests = OpenRequests::default();
        assert!(queue_open_paths(
            &requests,
            [
                PathBuf::from("note.MD"),
                PathBuf::from("map.geojson"),
                PathBuf::from("query.sql"),
                PathBuf::from("image.png"),
                PathBuf::from("missing.txt")
            ],
            Some(dir.path())
        ));
        assert_eq!(
            requests.0.lock().unwrap().as_slice(),
            &[
                dir.path().join("note.MD"),
                dir.path().join("map.geojson"),
                dir.path().join("query.sql"),
                dir.path().join("image.png")
            ]
        );
    }

    #[test]
    fn opens_arbitrary_text_names_and_rejects_binary_content_at_read_time() {
        let dir = tempfile::tempdir().unwrap();
        let names = [
            "main.py", "app.yml", "app.yaml", "Dockerfile", "Main.java", ".env", "Makefile",
            "unknown.custom-text",
        ];
        for name in names {
            std::fs::write(dir.path().join(name), "文本内容\n").unwrap();
        }
        std::fs::write(dir.path().join("binary.py"), [0, 1, 2]).unwrap();
        let requests = OpenRequests::default();
        let mut paths: Vec<PathBuf> = names.iter().map(PathBuf::from).collect();
        paths.extend([PathBuf::from("binary.py"), PathBuf::from("Dockerfile"), PathBuf::from("missing.py"), dir.path().to_path_buf()]);
        assert!(queue_open_paths(&requests, paths, Some(dir.path())));
        let queued = requests.0.lock().unwrap();
        assert_eq!(queued.len(), names.len() + 1);
        for path in &queued[..names.len()] {
            assert_eq!(document::read(path).unwrap().text, "文本内容\n");
        }
        assert!(document::read(queued.last().unwrap()).is_err());
    }

    #[test]
    fn windows_installer_does_not_declare_default_file_associations() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert!(config["bundle"].get("fileAssociations").is_none());
        assert_eq!(config["bundle"]["windows"]["nsis"]["installerHooks"], "windows/open-with.nsh");
    }
}
