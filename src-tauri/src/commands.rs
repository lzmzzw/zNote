use crate::{
    blocking,
    document::{self, SavedDocument},
    Access, Writes,
};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use tauri::{ipc::{InvokeBody, Response}, State};

fn header_str<'a>(req: &'a tauri::ipc::Request<'_>, name: &str) -> Option<&'a str> {
    req.headers().get(name).and_then(|v| v.to_str().ok())
}

fn authorized_file_metadata(access: &Access, path: &Path) -> Result<std::fs::Metadata, String> {
    if !access.contains(path)? {
        return Err("仅允许操作已通过原生入口打开的文件".into());
    }
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() { return Err("目标不是文件".into()); }
    Ok(meta)
}

#[tauri::command]
pub(crate) fn native_read_only(access: State<'_, Access>, path: String) -> Result<bool, String> {
    Ok(authorized_file_metadata(&access, Path::new(&path))?.permissions().readonly())
}

#[tauri::command]
pub(crate) fn native_revoke_path(access: State<'_, Access>, path: String) -> Result<(), String> {
    access.remove(Path::new(&path))
}

#[cfg_attr(windows, allow(clippy::permissions_set_readonly_false))]
fn make_writable(access: &Access, path: &Path) -> Result<bool, String> {
    let mut perms = authorized_file_metadata(access, path)?.permissions();
    if perms.readonly() {
        #[cfg(windows)]
        perms.set_readonly(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            perms.set_mode(perms.mode() | 0o200);
        }
        std::fs::set_permissions(path, perms).map_err(|e| e.to_string())?;
    }
    let ro = authorized_file_metadata(access, path)?.permissions().readonly();
    if ro { return Err("文件仍为只读，无法转为可写".into()); }
    Ok(ro)
}

#[tauri::command]
pub(crate) fn native_make_writable(
    access: State<'_, Access>,
    writes: State<'_, Writes>,
    path: String,
) -> Result<bool, String> {
    let _write = writes.0.lock().map_err(|_| "文件写入状态不可用")?;
    make_writable(&access, Path::new(&path))
}

#[tauri::command]
pub(crate) async fn native_open(
    window: tauri::WebviewWindow,
    access: State<'_, Access>,
) -> Result<Response, String> {
    let Some(file) = rfd::AsyncFileDialog::new().set_parent(&window).add_filter("所有文件", &["*"]).pick_file().await else {
        return Ok(Response::new(Vec::new()));
    };
    let path = file.path().to_path_buf();
    let access = access.inner().clone();
    blocking(move || {
        let doc = document::read(&path)?;
        access.insert(&path)?;
        Ok(Response::new(document::encode_binary_frame(doc)?))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveMeta {
    path: Option<String>,
    name: String,
    encoding: String,
    bom: bool,
    line_ending: String,
    revision: Option<String>,
    save_as: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveJsonRequest {
    #[serde(flatten)]
    meta: SaveMeta,
    text: String,
}

pub(crate) fn validate_save_line_ending(line_ending: &str) -> Result<(), String> {
    if line_ending == "Mixed" {
        return Err("当前文件包含混合换行符，请先在设置中选择 LF、CRLF 或 CR 后保存".into());
    }
    Ok(())
}

pub(crate) fn save_dialog_filter(name: &str) -> Option<(&'static str, Vec<String>)> {
    let ext = Path::new(name).extension().and_then(|v| v.to_str()).unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "md" | "markdown" => Some(("Markdown", vec!["md".into(), "markdown".into()])),
        "json" | "jsonc" | "geojson" => Some(("JSON", vec!["json".into(), "jsonc".into(), "geojson".into()])),
        "csv" => Some(("CSV", vec!["csv".into()])),
        "txt" => Some(("文本", vec!["txt".into()])),
        o if !o.is_empty() && o.len() <= 12 && o.chars().all(|c| c.is_ascii_alphanumeric()) => Some(("当前格式", vec![o.to_owned()])),
        _ => None,
    }
}

#[tauri::command]
pub(crate) async fn native_save(
    window: tauri::WebviewWindow,
    access: State<'_, Access>,
    writes: State<'_, Writes>,
    request: tauri::ipc::Request<'_>,
) -> Result<Option<SavedDocument>, String> {
    let (meta, text) = match request.body() {
        InvokeBody::Raw(data) => {
            let meta_json = percent_decode(header_str(&request, "x-znote-meta").ok_or("缺少保存元数据")?)?;
            let meta: SaveMeta = serde_json::from_str(&meta_json).map_err(|_| "无效保存元数据")?;
            let text = String::from_utf8(data.clone()).map_err(|_| "保存内容不是有效 UTF-8")?;
            (meta, text)
        }
        InvokeBody::Json(val) => {
            let parsed: SaveJsonRequest = serde_json::from_value(val.clone()).map_err(|e| format!("无效保存参数: {e}"))?;
            (parsed.meta, parsed.text)
        }
    };
    let SaveMeta { path, name, encoding, bom, line_ending, revision, save_as } = meta;
    validate_save_line_ending(&line_ending)?;
    let old = path.map(PathBuf::from);
    let selected = save_as || old.is_none();
    let dest = if selected {
        let mut dialog = rfd::AsyncFileDialog::new().set_parent(&window);
        if let Some((label, exts)) = save_dialog_filter(&name) {
            let refs: Vec<&str> = exts.iter().map(String::as_str).collect();
            dialog = dialog.add_filter(label, &refs);
        }
        if let Some(p) = &old {
            if let Some(parent) = p.parent().filter(|d| d.is_dir()) { dialog = dialog.set_directory(parent); }
            if let Some(n) = p.file_name() { dialog = dialog.set_file_name(n.to_string_lossy()); }
        } else {
            dialog = dialog.set_file_name(name);
        }
        let Some(file) = dialog.save_file().await else { return Ok(None) };
        file.path().to_path_buf()
    } else {
        old.clone().unwrap()
    };
    let access = access.inner().clone();
    let writes = writes.0.clone();
    blocking(move || {
        let bytes = document::encode_owned(text, &encoding, bom, &line_ending)?;
        save_bytes_checked(&writes, (!selected).then_some(&access), &dest, &bytes, (!selected).then_some(revision.as_deref()))?;
        access.insert(&dest)?;
        let read_only = std::fs::metadata(&dest).map(|m| m.permissions().readonly()).unwrap_or(false);
        Ok(Some(SavedDocument {
            path: dest.to_string_lossy().into_owned(),
            encoding, bom, line_ending, revision: document::revision(&bytes), read_only,
        }))
    })
    .await
}

pub(crate) fn percent_decode(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() { return Err("无效文件名编码".into()); }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).map_err(|_| "无效文件名编码")?;
            out.push(u8::from_str_radix(hex, 16).map_err(|_| "无效文件名编码")?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "无效 UTF-8 文件名".into())
}

#[tauri::command]
pub(crate) async fn native_export(
    window: tauri::WebviewWindow,
    writes: State<'_, Writes>,
    request: tauri::ipc::Request<'_>,
) -> Result<bool, String> {
    let name = percent_decode(header_str(&request, "x-znote-name").unwrap_or("未命名"))?;
    let (ext, label) = match header_str(&request, "x-znote-format").unwrap_or("") {
        "docx" => ("docx", "Word 文档"),
        "pdf" => ("pdf", "PDF 文档"),
        _ => return Err("不支持的导出格式".into()),
    };
    let InvokeBody::Raw(data) = request.body() else { return Err("导出数据必须以二进制传输".into()) };
    if data.is_empty() || data.len() > 40 * 1024 * 1024 {
        return Err("导出文件为空或超过 40 MB 限制".into());
    }
    let bytes = data.clone();
    let stem = Path::new(&name).file_stem().and_then(|v| v.to_str()).filter(|v| !v.is_empty()).unwrap_or("未命名");
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .add_filter(label, &[ext])
        .set_file_name(format!("{stem}.{ext}"))
        .save_file()
        .await
    else { return Ok(false) };
    let path = file.path().to_path_buf();
    if path.extension().and_then(|v| v.to_str()).map(|v| v.eq_ignore_ascii_case(ext)) != Some(true) {
        return Err("导出文件扩展名与所选格式不一致".into());
    }
    let writes = writes.0.clone();
    blocking(move || {
        let _write = writes.lock().map_err(|_| "文件写入状态不可用")?;
        document::atomic_write(&path, &bytes)?;
        Ok(true)
    })
    .await
}

fn save_bytes_checked(
    writes: &std::sync::Mutex<()>,
    require_access: Option<&Access>,
    dest: &Path,
    bytes: &[u8],
    expected: Option<Option<&str>>,
) -> Result<(), String> {
    let _write = writes.lock().map_err(|_| "文件写入状态不可用")?;
    if let Some(access) = require_access {
        if !access.contains(dest)? {
            return Err("请通过打开对话框、系统文件关联或另存为选择文件".into());
        }
    }
    if let Some(expected) = expected {
        if expected.is_none() {
            return Err("文件已被外部修改或删除。请重新打开或另存为，避免覆盖外部修改。".into());
        }
        return document::guarded_write(dest, bytes, expected);
    }
    document::atomic_write(dest, bytes)
}

#[cfg(test)]
pub(crate) fn save_bytes(
    writes: &std::sync::Mutex<()>,
    dest: &Path,
    bytes: &[u8],
    expected: Option<Option<&str>>,
) -> Result<(), String> {
    save_bytes_checked(writes, None, dest, bytes, expected)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percent_decodes_utf8_names() {
        assert_eq!(percent_decode("%E7%AC%94%E8%AE%B0%201.md").unwrap(), "笔记 1.md");
        assert_eq!(percent_decode("plain.md").unwrap(), "plain.md");
        assert!(percent_decode("%ZZ").is_err());
    }

    #[test]
    fn makes_only_authorized_files_writable_and_preserves_content() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("readonly.txt");
        std::fs::write(&path, b"original").unwrap();
        let mut permissions = std::fs::metadata(&path).unwrap().permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&path, permissions).unwrap();
        assert!(document::read(&path).unwrap().read_only);
        let access = Access::default();
        assert!(make_writable(&access, &path).is_err());
        assert!(std::fs::metadata(&path).unwrap().permissions().readonly());
        access.insert(&path).unwrap();
        let before = document::read(&path).unwrap();
        assert!(!make_writable(&access, &path).unwrap());
        let after = document::read(&path).unwrap();
        assert!(!after.read_only);
        assert_eq!(before.text, after.text);
        assert_eq!(before.revision, after.revision);
        save_bytes(&std::sync::Mutex::new(()), &path, b"edited", Some(Some(&before.revision))).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"edited");
        access.insert(dir.path()).unwrap();
        assert!(make_writable(&access, dir.path()).is_err());
    }

    #[test]
    fn concurrent_saves_of_same_revision_have_one_winner() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("concurrent.txt");
        std::fs::write(&path, b"old").unwrap();
        let revision = document::revision(b"old");
        let writes = std::sync::Mutex::new(());
        let barrier = std::sync::Barrier::new(2);
        let results = std::thread::scope(|scope| {
            let handles: Vec<_> = [b"one", b"two"]
                .into_iter()
                .map(|bytes| {
                    let (path, revision, writes, barrier) = (&path, &revision, &writes, &barrier);
                    scope.spawn(move || { barrier.wait(); save_bytes(writes, path, bytes, Some(Some(revision))) })
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect::<Vec<_>>()
        });
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
        let bytes = std::fs::read(&path).unwrap();
        assert!(bytes == b"one" || bytes == b"two");
    }

    #[test]
    fn deleted_document_is_not_silently_recreated() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("deleted.txt");
        assert!(save_bytes(&std::sync::Mutex::new(()), &path, b"new", Some(Some(&document::revision(b"old")))).is_err());
        assert!(!path.exists());
    }
}
