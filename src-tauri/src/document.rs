use encoding_rs::GBK;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    fs,
    io::{Read, Write},
    path::Path,
};

pub const MAX_BYTES: u64 = 100 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    pub path: String,
    pub text: String,
    pub encoding: String,
    pub bom: bool,
    pub line_ending: String,
    pub revision: String,
    pub read_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedDocument {
    pub path: String,
    pub encoding: String,
    pub bom: bool,
    pub line_ending: String,
    pub revision: String,
    pub read_only: bool,
}

pub fn revision(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn check_utf32_bom(bytes: &[u8]) -> Result<(), String> {
    if bytes.starts_with(&[0xff, 0xfe, 0x00, 0x00]) || bytes.starts_with(&[0x00, 0x00, 0xfe, 0xff])
    {
        return Err("暂不支持 UTF-32 编码，请转换为 UTF-8 或 UTF-16 后打开".into());
    }
    Ok(())
}

fn decode_utf16(data: &[u8], little_endian: bool) -> Result<String, String> {
    if !data.len().is_multiple_of(2) {
        return Err("UTF-16 文件长度无效".into());
    }
    let mut text = String::with_capacity(data.len());
    let units = data.chunks_exact(2).map(|b| {
        if little_endian {
            u16::from_le_bytes([b[0], b[1]])
        } else {
            u16::from_be_bytes([b[0], b[1]])
        }
    });
    for decoded in char::decode_utf16(units) {
        let ch = decoded.map_err(|_| "UTF-16 包含无效字符")?;
        if ch == '\0' {
            return Err("文件包含 NUL 字符，可能是二进制文件或无 BOM 的 UTF-16".into());
        }
        text.push(ch);
    }
    Ok(text)
}

fn decode_gbk(data: &[u8]) -> Result<String, String> {
    let decoded = GBK
        .decode_without_bom_handling_and_without_replacement(data)
        .ok_or("文件不是有效的 UTF-8、GBK 或带 BOM 的 UTF-16 文本")?;
    let (encoded, _, errors) = GBK.encode(&decoded);
    if errors || encoded.as_ref() != data {
        return Err("GBK 内容不能无损往返转换".into());
    }
    if decoded.contains('\0') {
        return Err("文件包含 NUL 字符，可能是二进制文件或无 BOM 的 UTF-16".into());
    }
    Ok(decoded.into_owned())
}

pub fn decode(bytes: &[u8]) -> Result<(String, String, bool), String> {
    if bytes.len() as u64 > MAX_BYTES {
        return Err("文件超过 100 MiB 限制".into());
    }
    check_utf32_bom(bytes)?;
    let (encoding, bom, data) = if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        ("UTF-8", true, &bytes[3..])
    } else if bytes.starts_with(&[0xff, 0xfe]) {
        ("UTF-16LE", true, &bytes[2..])
    } else if bytes.starts_with(&[0xfe, 0xff]) {
        ("UTF-16BE", true, &bytes[2..])
    } else {
        ("UTF-8", false, bytes)
    };
    let mut actual = encoding;
    let text = match encoding {
        "UTF-16LE" => decode_utf16(data, true)?,
        "UTF-16BE" => decode_utf16(data, false)?,
        _ => match std::str::from_utf8(data) {
            Ok(s) => {
                if s.contains('\0') {
                    return Err("文件包含 NUL 字符，可能是二进制文件或无 BOM 的 UTF-16".into());
                }
                s.to_owned()
            }
            Err(_) if !bom => {
                actual = "GBK";
                decode_gbk(data)?
            }
            Err(_) => return Err("UTF-8 BOM 文件包含无效字符".into()),
        },
    };
    Ok((text, actual.into(), bom))
}

pub fn decode_owned(bytes: Vec<u8>) -> Result<(String, String, bool), String> {
    if bytes.len() as u64 > MAX_BYTES {
        return Err("文件超过 100 MiB 限制".into());
    }
    check_utf32_bom(&bytes)?;
    // 无 BOM UTF-8 走零拷贝路径，避免 100 MiB 大文件双倍内存峰值。
    if !bytes.starts_with(&[0xef, 0xbb, 0xbf])
        && !bytes.starts_with(&[0xff, 0xfe])
        && !bytes.starts_with(&[0xfe, 0xff])
    {
        return match String::from_utf8(bytes) {
            Ok(text) => {
                if text.contains('\0') {
                    return Err("文件包含 NUL 字符，可能是二进制文件或无 BOM 的 UTF-16".into());
                }
                Ok((text, "UTF-8".into(), false))
            }
            Err(err) => {
                let raw = err.into_bytes();
                let text = decode_gbk(&raw)?;
                Ok((text, "GBK".into(), false))
            }
        };
    }
    decode(&bytes)
}

pub fn encode(text: &str, encoding: &str, bom: bool, eol: &str) -> Result<Vec<u8>, String> {
    if text.contains('\0') {
        return Err("保存内容包含 NUL 字符，无法作为文本重新打开".into());
    }
    if encoding.starts_with("UTF-16") && !bom {
        return Err("UTF-16 保存必须包含 BOM，以保证下次准确识别编码".into());
    }
    let output = normalize_line_endings(text, eol)?;
    let bytes = match encoding {
        "UTF-8" => {
            if bom {
                let mut bytes = Vec::with_capacity(output.len().saturating_add(3));
                bytes.extend_from_slice(&[0xef, 0xbb, 0xbf]);
                bytes.extend_from_slice(output.as_bytes());
                bytes
            } else {
                output.into_owned().into_bytes()
            }
        }
        "UTF-16LE" | "UTF-16BE" => {
            let le = encoding == "UTF-16LE";
            let mut bytes = Vec::with_capacity(output.len().saturating_mul(2).saturating_add(2));
            if bom {
                bytes.extend_from_slice(if le { &[0xff, 0xfe] } else { &[0xfe, 0xff] });
            }
            for ch in output.encode_utf16() {
                bytes.extend_from_slice(&if le {
                    ch.to_le_bytes()
                } else {
                    ch.to_be_bytes()
                });
            }
            bytes
        }
        "GBK" => {
            if bom {
                return Err("GBK 不支持 BOM".into());
            }
            let (data, _, errors) = GBK.encode(&output);
            if errors {
                return Err("当前文字无法用 GBK 无损保存，请选择 UTF-8".into());
            }
            data.into_owned()
        }
        _ => return Err("不支持的编码".into()),
    };
    if bytes.len() as u64 > MAX_BYTES {
        return Err("保存内容超过 100 MiB 限制".into());
    }
    Ok(bytes)
}

fn normalize_line_endings<'a>(text: &'a str, eol: &str) -> Result<Cow<'a, str>, String> {
    let replacement = match eol {
        "CRLF" => "\r\n",
        "CR" => "\r",
        "LF" => "\n",
        "Mixed" => return Ok(Cow::Borrowed(text)),
        _ => return Err("未知换行格式".into()),
    };
    let mut output: Option<String> = None;
    let mut start = 0;
    let mut index = 0;
    let bytes = text.as_bytes();
    while index < bytes.len() {
        if bytes[index] != b'\r' && bytes[index] != b'\n' {
            index += 1;
            continue;
        }
        let end = index
            + if bytes[index] == b'\r' && bytes.get(index + 1) == Some(&b'\n') {
                2
            } else {
                1
            };
        if &text[index..end] != replacement {
            let buffer = output.get_or_insert_with(|| {
                let extra = if replacement.len() > 1 {
                    text.len() / 16
                } else {
                    0
                };
                String::with_capacity(text.len().saturating_add(extra))
            });
            buffer.push_str(&text[start..index]);
            buffer.push_str(replacement);
            start = end;
        }
        index = end;
    }
    Ok(match output {
        Some(mut buffer) => {
            buffer.push_str(&text[start..]);
            Cow::Owned(buffer)
        }
        None => Cow::Borrowed(text),
    })
}

pub fn line_ending(text: &str) -> String {
    let mut kinds: u8 = 0;
    let mut bytes = text.bytes().peekable();
    while let Some(byte) = bytes.next() {
        kinds |= match byte {
            b'\r' if bytes.peek() == Some(&b'\n') => {
                bytes.next();
                1
            }
            b'\r' => 2,
            b'\n' => 4,
            _ => 0,
        };
        if kinds.count_ones() > 1 {
            return "Mixed".into();
        }
    }
    match kinds {
        1 => "CRLF",
        2 => "CR",
        _ => "LF",
    }
    .into()
}

#[cfg(test)]
pub fn read_bytes(path: &Path) -> Result<Vec<u8>, String> {
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    read_bytes_from_file(file).map(|(bytes, _)| bytes)
}

fn read_bytes_from_file(file: fs::File) -> Result<(Vec<u8>, fs::Metadata), String> {
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if metadata.len() > MAX_BYTES {
        return Err("文件超过 100 MiB 限制".into());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("文件超过 100 MiB 限制".into());
    }
    Ok((bytes, metadata))
}

pub fn read(path: &Path) -> Result<Document, String> {
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    let (bytes, metadata) = read_bytes_from_file(file)?;
    let rev = revision(&bytes);
    let (text, encoding, bom) = decode_owned(bytes)?;
    Ok(Document {
        path: path.to_string_lossy().into_owned(),
        line_ending: line_ending(&text),
        text,
        encoding,
        bom,
        revision: rev,
        read_only: metadata.permissions().readonly(),
    })
}

pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    write_impl(path, bytes, None, true)
}

pub fn atomic_write_options(path: &Path, bytes: &[u8], sync: bool) -> Result<(), String> {
    write_impl(path, bytes, None, sync)
}

pub fn guarded_write(path: &Path, bytes: &[u8], expected: Option<&str>) -> Result<(), String> {
    write_impl(path, bytes, Some(expected), true)
}

pub fn disk_revision(path: &Path) -> Result<Option<String>, String> {
    let mut file = match fs::File::open(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
        Ok(file) => file,
    };
    if file.metadata().map_err(|e| e.to_string())?.len() > MAX_BYTES {
        return Err("目标文件超过 100 MiB 限制".into());
    }
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let count = match file.read(&mut buffer) {
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            result => result.map_err(|e| e.to_string())?,
        };
        if count == 0 {
            break;
        }
        total += count as u64;
        if total > MAX_BYTES {
            return Err("目标文件超过 100 MiB 限制".into());
        }
        hasher.update(&buffer[..count]);
    }
    Ok(Some(format!("{:x}", hasher.finalize())))
}

fn write_impl(
    path: &Path,
    bytes: &[u8],
    expected: Option<Option<&str>>,
    sync: bool,
) -> Result<(), String> {
    let parent = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        Some(_) => Path::new("."),
        None => return Err("无效保存路径".into()),
    };
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    temp.write_all(bytes).map_err(|e| e.to_string())?;
    if sync {
        temp.as_file().sync_all().map_err(|e| e.to_string())?;
    }
    if let Some(expected) = expected {
        if disk_revision(path)?.as_deref() != expected {
            return Err("文件已被外部修改，请重新打开或另存为".into());
        }
    }
    #[cfg(not(windows))]
    if expected != Some(None) {
        match fs::metadata(path) {
            Ok(meta) => {
                let permissions = meta.permissions();
                if permissions.readonly() {
                    return Err("目标文件为只读，无法保存".into());
                }
                let _ = fs::set_permissions(temp.path(), permissions);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    let temp = temp.into_temp_path();
    #[cfg(windows)]
    if expected != Some(None) && path.exists() {
        use std::os::windows::ffi::OsStrExt;
        let target: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        let replacement: Vec<u16> = temp.as_os_str().encode_wide().chain(Some(0)).collect();
        let ok = unsafe {
            windows_sys::Win32::Storage::FileSystem::ReplaceFileW(
                target.as_ptr(),
                replacement.as_ptr(),
                std::ptr::null(),
                0,
                std::ptr::null(),
                std::ptr::null(),
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        // ReplaceFileW 已移走临时文件，避免 TempPath::drop 多做一次 DeleteFileW。
        let _ = temp.keep();
        return Ok(());
    }
    #[cfg(not(windows))]
    if expected != Some(None) {
        temp.persist(path).map_err(|e| e.to_string())?;
        return Ok(());
    }
    temp.persist_noclobber(path).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        for enc in ["UTF-8", "GBK", "UTF-16LE", "UTF-16BE"] {
            let bom = enc != "GBK";
            let b = encode("你好\r\n世界", enc, bom, "CRLF").unwrap();
            let (t, e, bm) = decode(&b).unwrap();
            assert_eq!(t, "你好\r\n世界");
            assert_eq!(e, enc);
            assert_eq!(bm, bom);
            let (t2, e2, bm2) = decode_owned(b).unwrap();
            assert_eq!((t2, e2, bm2), (t, e, bm));
        }
    }

    #[test]
    fn reject_loss() {
        assert!(encode("😀", "GBK", false, "LF").is_err());
        assert!(encode("abc", "UTF-16LE", false, "LF").is_err());
        assert!(decode(&[0xff, 0xfe, 0x00, 0xd8]).is_err());
        assert!(decode(&[0xef, 0xbb, 0xbf, 0xff]).is_err());
        for encoding in ["UTF-8", "GBK", "UTF-16LE", "UTF-16BE"] {
            assert!(encode("a\0b", encoding, encoding != "GBK", "Mixed").is_err());
        }
    }

    #[test]
    fn rejects_utf32_bom_explicitly() {
        let err_le = decode(&[0xff, 0xfe, 0x00, 0x00, b'a', 0, 0, 0]).unwrap_err();
        assert!(err_le.contains("UTF-32"));
        let err_be = decode(&[0x00, 0x00, 0xfe, 0xff, 0, 0, 0, b'a']).unwrap_err();
        assert!(err_be.contains("UTF-32"));
        assert!(decode_owned(vec![0xff, 0xfe, 0x00, 0x00]).is_err());
    }

    #[test]
    fn normalizes_all_line_endings_without_changing_unicode() {
        for text in [
            "",
            "你好😀",
            "\r",
            "\n",
            "\r\n",
            "你\r\n好\n😀\r尾",
            "\r\r\n\n",
        ] {
            for eol in ["LF", "CR", "CRLF", "Mixed"] {
                let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
                let expected = match eol {
                    "LF" => normalized,
                    "CR" => normalized.replace('\n', "\r"),
                    "CRLF" => normalized.replace('\n', "\r\n"),
                    _ => text.to_owned(),
                };
                for encoding in ["UTF-8", "UTF-16LE", "UTF-16BE"] {
                    let bytes = encode(text, encoding, true, eol).unwrap();
                    assert_eq!(decode(&bytes).unwrap().0, expected);
                }
            }
        }
        assert!(matches!(
            normalize_line_endings("你好\r\n世界", "CRLF").unwrap(),
            Cow::Borrowed(_)
        ));
        assert!(matches!(
            normalize_line_endings("你好\n世界", "LF").unwrap(),
            Cow::Borrowed(_)
        ));
        assert!(normalize_line_endings("", "invalid").is_err());
    }

    #[test]
    fn detects_newline_combinations() {
        for (text, expected) in [
            ("", "LF"),
            ("你好", "LF"),
            ("\r", "CR"),
            ("\n", "LF"),
            ("\r\n", "CRLF"),
            ("\r\r\n", "Mixed"),
            ("\r\n\n", "Mixed"),
            ("\r\n\r", "Mixed"),
            ("\n\r", "Mixed"),
        ] {
            assert_eq!(line_ending(text), expected);
        }
    }

    #[test]
    fn accepts_100_mib_and_rejects_larger_documents() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("limit.txt");
        let mut bytes = vec![b'x'; 100 * 1024 * 1024];
        assert!(decode(&bytes).is_ok());
        assert!(encode(std::str::from_utf8(&bytes).unwrap(), "UTF-8", false, "LF").is_ok());
        fs::write(&path, &bytes).unwrap();
        assert_eq!(read_bytes(&path).unwrap().len(), bytes.len());
        assert!(disk_revision(&path).unwrap().is_some());
        bytes.push(b'x');
        assert!(decode(&bytes).is_err());
        assert!(encode(std::str::from_utf8(&bytes).unwrap(), "UTF-8", false, "LF").is_err());
        fs::write(&path, &bytes).unwrap();
        assert!(read(&path).is_err());
        assert!(read_bytes(&path).is_err());
        assert!(disk_revision(&path).is_err());
    }

    #[test]
    fn streaming_revision_matches_memory_and_enforces_limit() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("revision.txt");
        assert_eq!(disk_revision(&path).unwrap(), None);
        for length in [0, 65535, 65536, 65537, 150000] {
            let bytes = vec![b'x'; length];
            fs::write(&path, &bytes).unwrap();
            assert_eq!(
                disk_revision(&path).unwrap().as_deref(),
                Some(revision(&bytes).as_str())
            );
        }
        fs::File::create(&path)
            .unwrap()
            .set_len(MAX_BYTES + 1)
            .unwrap();
        assert!(disk_revision(&path).is_err());
    }

    #[test]
    fn guarded_create_and_replace() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("guarded.txt");
        guarded_write(&path, b"first", None).unwrap();
        guarded_write(&path, b"second", Some(&revision(b"first"))).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"second");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        assert!(guarded_write(&path, b"conflict", None).is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    #[ignore = "手动 release 性能基准：cargo test --release --lib document::tests::benchmark_large_document -- --ignored --nocapture"]
    fn benchmark_large_document() {
        use std::{hint::black_box, time::Instant};
        let text = "标题 content 你好\r\n".repeat(500_000);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("benchmark.txt");
        fs::write(&path, text.as_bytes()).unwrap();
        for name in [
            "line_ending_before",
            "line_ending",
            "encode_utf8_before",
            "encode_utf8",
            "disk_revision",
        ] {
            let start = Instant::now();
            for _ in 0..10 {
                match name {
                    "line_ending_before" => {
                        let source = black_box(&text);
                        let crlf = source.matches("\r\n").count();
                        let rest = source.replace("\r\n", "");
                        black_box((crlf, rest.contains('\n'), rest.contains('\r')));
                    }
                    "line_ending" => {
                        black_box(line_ending(black_box(&text)));
                    }
                    "encode_utf8_before" => {
                        let normalized = black_box(&text).replace("\r\n", "\n").replace('\r', "\n");
                        let output = normalized.replace('\n', "\r\n");
                        black_box(output.as_bytes().to_vec());
                    }
                    "encode_utf8" => {
                        black_box(encode(black_box(&text), "UTF-8", false, "CRLF").unwrap());
                    }
                    _ => {
                        black_box(disk_revision(black_box(&path)).unwrap());
                    }
                }
            }
            eprintln!(
                "{name}: {} bytes, 10 iterations, {:?}",
                text.len(),
                start.elapsed()
            );
        }
    }

    #[test]
    fn mixed_preserved() {
        let t = "a\r\nb\nc\r";
        assert_eq!(line_ending(t), "Mixed");
        assert_eq!(encode(t, "UTF-8", false, "Mixed").unwrap(), t.as_bytes());
    }

    #[cfg(windows)]
    #[test]
    #[allow(clippy::permissions_set_readonly_false)] // 仅 Windows 测试清理只读属性。
    fn preserves_stream_and_rejects_readonly() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("private.txt");
        atomic_write(&path, b"old").unwrap();
        let stream = path.with_file_name("private.txt:note");
        fs::write(&stream, b"metadata").unwrap();
        atomic_write(&path, b"new").unwrap();
        assert_eq!(fs::read(&stream).unwrap(), b"metadata");
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&path, permissions).unwrap();
        assert!(atomic_write(&path, b"bad").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"new");
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_readonly(false);
        fs::set_permissions(&path, permissions).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn unix_rejects_readonly_and_preserves_mode() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("script.sh");
        atomic_write(&path, b"#!/bin/sh\n").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        atomic_write(&path, b"#!/bin/sh\necho ok\n").unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o755
        );
        fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).unwrap();
        assert!(atomic_write(&path, b"blocked").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"#!/bin/sh\necho ok\n");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    }

    #[test]
    fn rejects_stale_revision() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("conflict.md");
        atomic_write(&p, b"external").unwrap();
        assert!(guarded_write(&p, b"ours", Some(&revision(b"old"))).is_err());
        assert!(guarded_write(&p, b"ours", None).is_err());
        assert_eq!(fs::read(&p).unwrap(), b"external");
    }

    #[test]
    fn replace_existing() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("test.md");
        atomic_write(&p, b"old").unwrap();
        atomic_write(&p, b"new").unwrap();
        assert_eq!(fs::read(&p).unwrap(), b"new");
    }
}
