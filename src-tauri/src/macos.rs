#[cfg(target_os = "macos")]
use super::{focus_main, FrontendReady};
use super::{queue_open_paths, OpenRequests};
use std::path::Path;
#[cfg(target_os = "macos")]
use std::sync::atomic::Ordering;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu, WINDOW_SUBMENU_ID},
    AppHandle, Emitter, Runtime, Url,
};
#[cfg(target_os = "macos")]
use tauri::{Manager, RunEvent};

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn setup<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let item = |id, label, acc| MenuItem::with_id(app, id, label, true, acc);
    let sep = || PredefinedMenuItem::separator(app);
    let app_menu = Submenu::with_items(app, "zNote", true, &[
        &item("about", "关于 zNote", None)?, &sep()?,
        &item("settings", "设置…", Some("CmdOrCtrl+,"))?, &sep()?,
        &PredefinedMenuItem::services(app, Some("服务"))?, &sep()?,
        &PredefinedMenuItem::hide(app, Some("隐藏 zNote"))?,
        &PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?,
        &PredefinedMenuItem::show_all(app, Some("显示全部"))?, &sep()?,
        &item("quit", "退出 zNote", Some("CmdOrCtrl+Q"))?,
    ])?;
    let edit_menu = Submenu::with_items(app, "编辑", true, &[
        &item("undo", "撤销", Some("CmdOrCtrl+Z"))?,
        &item("redo", "重做", Some("CmdOrCtrl+Shift+Z"))?, &sep()?,
        &PredefinedMenuItem::cut(app, Some("剪切"))?,
        &PredefinedMenuItem::copy(app, Some("拷贝"))?,
        &PredefinedMenuItem::paste(app, Some("粘贴"))?,
        &PredefinedMenuItem::select_all(app, Some("全选"))?,
    ])?;
    let window_menu = Submenu::with_id_and_items(app, WINDOW_SUBMENU_ID, "窗口", true, &[
        &PredefinedMenuItem::minimize(app, Some("最小化"))?,
        &PredefinedMenuItem::maximize(app, Some("缩放"))?,
        &PredefinedMenuItem::fullscreen(app, Some("切换全屏"))?, &sep()?,
        &item("close-tab", "关闭标签", Some("CmdOrCtrl+W"))?,
        &PredefinedMenuItem::bring_all_to_front(app, Some("前置全部窗口"))?,
    ])?;
    app.set_menu(Menu::with_items(app, &[&app_menu, &edit_menu, &window_menu])?)?;
    app.on_menu_event(|app, event| {
        let action = event.id().as_ref();
        if matches!(action, "about" | "settings" | "quit" | "undo" | "redo" | "close-tab") {
            let _ = app.emit("native-menu-action", action);
        }
    });
    Ok(())
}

fn queue_open_urls(requests: &OpenRequests, urls: &[Url]) -> bool {
    queue_open_paths(requests, urls.iter().filter_map(|u| u.to_file_path().ok()), Some(Path::new("/")))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn should_prevent_exit(frontend_ready: bool, code: Option<i32>) -> bool {
    code.is_none() && frontend_ready
}

#[cfg(target_os = "macos")]
pub fn on_run_event<R: Runtime>(app: &AppHandle<R>, event: &RunEvent) {
    match event {
        RunEvent::Opened { urls } => {
            if queue_open_urls(&app.state::<OpenRequests>(), urls) { let _ = app.emit("associated-file-open", ()); }
            focus_main(app);
        }
        RunEvent::Reopen { .. } => focus_main(app),
        RunEvent::ExitRequested { code, api, .. } => {
            if should_prevent_exit(app.state::<FrontendReady>().0.load(Ordering::SeqCst), *code) {
                api.prevent_exit();
                let _ = app.emit("native-menu-action", "quit");
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finder_urls_decode_local_names_and_only_accept_local_files() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().join("备忘 录.md");
        let image = dir.path().join("image.png");
        std::fs::write(&note, "# Note").unwrap();
        std::fs::write(&image, "image").unwrap();
        let note_url = Url::from_file_path(&note).unwrap();
        let requests = OpenRequests::default();
        assert!(queue_open_urls(&requests, &[
            note_url.clone(), Url::from_file_path(&image).unwrap(),
            Url::from_file_path(dir.path().join("missing.md")).unwrap(),
            Url::parse("https://example.com/note.md").unwrap(), note_url.clone(),
        ]));
        assert_eq!(requests.0.lock().unwrap().as_slice(), &[note, image]);
        assert!(!queue_open_urls(&requests, &[note_url]));
    }
}
