use crate::{
    blocking, canonical_key,
    document::{self, Document, SavedDocument},
    Access, Writes,
};
use std::path::PathBuf;
use tauri::{ipc::InvokeBody, State};

fn authorized_file_metadata(
    access: &Access,
    path: &std::path::Path,
) -> Result<std::fs::Metadata, String> {
    if !access.contains(path)? {
        return Err("仅允许操作已通过原生入口打开的文件".into());
    }
    let metadata = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("目标不是文件".into());
    }
    Ok(metadata)
}

#[tauri::command]
pub(crate) async fn native_read_only(
    access: State<'_, Access>,
    path: String,
) -> Result<bool, String> {
    let access = access.inner().clone();
    blocking(move || {
        Ok(
            authorized_file_metadata(&access, std::path::Path::new(&path))?
                .permissions()
                .readonly(),
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn native_revoke_path(
    access: State<'_, Access>,
    path: String,
) -> Result<(), String> {
    access.remove(std::path::Path::new(&path))
}

// Windows 仅清除只读属性；Unix 分支显式限制为所有者写权限。
#[cfg_attr(windows, allow(clippy::permissions_set_readonly_false))]
fn make_writable(access: &Access, path: &std::path::Path) -> Result<bool, String> {
    let mut permissions = authorized_file_metadata(access, path)?.permissions();
    if permissions.readonly() {
        #[cfg(windows)]
        permissions.set_readonly(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // 只恢复所有者写权限，不扩大组或其他用户的权限。
            permissions.set_mode(permissions.mode() | 0o200);
        }
        std::fs::set_permissions(path, permissions).map_err(|e| e.to_string())?;
    }
    let read_only = authorized_file_metadata(access, path)?
        .permissions()
        .readonly();
    if read_only {
        return Err("文件仍为只读，无法转为可写".into());
    }
    Ok(read_only)
}

#[tauri::command]
pub(crate) async fn native_make_writable(
    access: State<'_, Access>,
    writes: State<'_, Writes>,
    path: String,
) -> Result<bool, String> {
    let access = access.inner().clone();
    let writes = writes.0.clone();
    blocking(move || {
        let _write = writes.lock().map_err(|_| "文件写入状态不可用")?;
        make_writable(&access, std::path::Path::new(&path))
    })
    .await
}

#[tauri::command]
pub(crate) async fn native_open(
    window: tauri::WebviewWindow,
    access: State<'_, Access>,
) -> Result<Option<Document>, String> {
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .add_filter("所有文件", &["*"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    let path = file.path().to_path_buf();
    let access = access.inner().clone();
    blocking(move || {
        let doc = document::read(&path)?;
        access.insert(&path)?;
        Ok(Some(doc))
    })
    .await
}

// 保留现有前端具名参数契约；Window 与 State 参数由 Tauri 注入。
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub(crate) async fn native_save(
    window: tauri::WebviewWindow,
    access: State<'_, Access>,
    writes: State<'_, Writes>,
    path: Option<String>,
    name: String,
    text: String,
    encoding: String,
    bom: bool,
    line_ending: String,
    revision: Option<String>,
    save_as: bool,
) -> Result<Option<SavedDocument>, String> {
    if line_ending == "Mixed" {
        return Err("当前文件包含混合换行符，请先在设置中选择 LF、CRLF 或 CR 后保存".into());
    }
    let old = path.map(PathBuf::from);
    let selected = save_as || old.is_none();
    let dest = if selected {
        let extension = std::path::Path::new(&name)
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("");
        let mut dialog = rfd::AsyncFileDialog::new().set_parent(&window);
        dialog = match extension.to_ascii_lowercase().as_str() {
            "md" | "markdown" => dialog.add_filter("Markdown", &["md", "markdown"]),
            "json" | "jsonc" | "geojson" => {
                dialog.add_filter("JSON", &["json", "jsonc", "geojson"])
            }
            "csv" => dialog.add_filter("CSV", &["csv"]),
            "txt" => dialog.add_filter("文本", &["txt"]),
            other
                if !other.is_empty()
                    && other.len() <= 12
                    && other
                        .chars()
                        .all(|character| character.is_ascii_alphanumeric()) =>
            {
                dialog.add_filter("当前格式", &[other])
            }
            // 不设过滤器，避免 rfd 将通配符当作默认扩展名，生成 Dockerfile.*。
            _ => dialog,
        };
        if let Some(p) = &old {
            if let Some(parent) = p.parent().filter(|dir| dir.is_dir()) {
                dialog = dialog.set_directory(parent);
            }
            if let Some(n) = p.file_name() {
                dialog = dialog.set_file_name(n.to_string_lossy());
            }
        } else {
            dialog = dialog.set_file_name(name);
        }
        let Some(file) = dialog.save_file().await else {
            return Ok(None);
        };
        file.path().to_path_buf()
    } else {
        old.clone().unwrap()
    };
    if !selected && !access.contains(&dest)? {
        return Err("请通过打开对话框、系统文件关联或另存为选择文件".into());
    }
    let same_target = old
        .as_ref()
        .is_some_and(|prev| canonical_key(prev) == canonical_key(&dest));
    let access = access.inner().clone();
    let writes = writes.0.clone();
    blocking(move || {
        let bytes = document::encode(&text, &encoding, bom, &line_ending)?;
        save_bytes(
            &writes,
            &dest,
            &bytes,
            (!selected || same_target).then_some(revision.as_deref()),
        )?;
        access.insert(&dest)?;
        let read_only = std::fs::metadata(&dest)
            .map(|meta| meta.permissions().readonly())
            .unwrap_or(false);
        Ok(Some(SavedDocument {
            path: dest.to_string_lossy().into_owned(),
            encoding,
            bom,
            line_ending,
            revision: document::revision(&bytes),
            read_only,
        }))
    })
    .await
}

fn percent_decode(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).map_err(|_| "无效文件名编码")?;
            let value = u8::from_str_radix(hex, 16).map_err(|_| "无效文件名编码")?;
            out.push(value);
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
    let raw_name = request
        .headers()
        .get("x-znote-name")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("未命名");
    let name = percent_decode(raw_name)?;
    let format = request
        .headers()
        .get("x-znote-format")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let bytes = match request.body() {
        InvokeBody::Raw(data) => data.clone(),
        InvokeBody::Json(_) => return Err("导出数据必须以二进制传输".into()),
    };
    let (extension, label) = match format.as_str() {
        "docx" => ("docx", "Word 文档"),
        "pdf" => ("pdf", "PDF 文档"),
        _ => return Err("不支持的导出格式".into()),
    };
    if bytes.is_empty() || bytes.len() > 40 * 1024 * 1024 {
        return Err("导出文件为空或超过 40 MB 限制".into());
    }
    let stem = std::path::Path::new(&name)
        .file_stem()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .unwrap_or("未命名");
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .add_filter(label, &[extension])
        .set_file_name(format!("{stem}.{extension}"))
        .save_file()
        .await
    else {
        return Ok(false);
    };
    let path = file.path();
    if path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.eq_ignore_ascii_case(extension))
        != Some(true)
    {
        return Err("导出文件扩展名与所选格式不一致".into());
    }
    let path = path.to_path_buf();
    let writes = writes.0.clone();
    blocking(move || {
        let _write = writes.lock().map_err(|_| "文件写入状态不可用")?;
        document::atomic_write(&path, &bytes)?;
        Ok(true)
    })
    .await
}

// 同一进程内校验与替换串行化，避免两个旧版本保存同时通过检查。
fn save_bytes(
    writes: &std::sync::Mutex<()>,
    dest: &std::path::Path,
    bytes: &[u8],
    expected: Option<Option<&str>>,
) -> Result<(), String> {
    let _write = writes.lock().map_err(|_| "文件写入状态不可用")?;
    let current = document::disk_revision(dest)?;
    if let Some(expected) = expected {
        if current.is_none() || expected != current.as_deref() {
            return Err("文件已被外部修改或删除。请重新打开或另存为，避免覆盖外部修改。".into());
        }
    }
    document::guarded_write(dest, bytes, current.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percent_decodes_utf8_names() {
        assert_eq!(
            percent_decode("%E7%AC%94%E8%AE%B0%201.md").unwrap(),
            "笔记 1.md"
        );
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
        save_bytes(
            &std::sync::Mutex::new(()),
            &path,
            b"edited",
            Some(Some(&before.revision)),
        )
        .unwrap();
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
                    scope.spawn(move || {
                        barrier.wait();
                        save_bytes(writes, path, bytes, Some(Some(revision)))
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        let bytes = std::fs::read(&path).unwrap();
        assert!(bytes == b"one" || bytes == b"two");
    }

    #[test]
    fn deleted_document_is_not_silently_recreated() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("deleted.txt");
        assert!(save_bytes(
            &std::sync::Mutex::new(()),
            &path,
            b"new",
            Some(Some(&document::revision(b"old")))
        )
        .is_err());
        assert!(!path.exists());
    }
}
