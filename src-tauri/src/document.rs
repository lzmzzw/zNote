use encoding_rs::{GBK, UTF_16BE, UTF_16LE};
use memchr::{memchr, memchr2};
use serde::{Deserialize, Serialize};
use std::{borrow::Cow, fs, io::{Read, Write}, path::Path};

pub const MAX_BYTES: u64 = 100 * 1024 * 1024;
const ERR_NUL: &str = "文件包含 NUL 字符，可能是二进制文件或无 BOM 的 UTF-16";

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
    blake3::hash(bytes).to_hex().to_string()
}

pub fn encode_binary_frame(doc: Document) -> Result<Vec<u8>, String> {
    let meta = SavedDocument {
        path: doc.path, encoding: doc.encoding, bom: doc.bom,
        line_ending: doc.line_ending, revision: doc.revision, read_only: doc.read_only,
    };
    let meta_bytes = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
    let meta_len = u32::try_from(meta_bytes.len()).map_err(|_| "文档元数据过大")?;
    let mut frame = doc.text.into_bytes();
    frame.reserve(meta_bytes.len() + 4);
    frame.extend_from_slice(&meta_bytes);
    frame.extend_from_slice(&meta_len.to_le_bytes());
    Ok(frame)
}

fn decode_utf16(data: &[u8], le: bool) -> Result<String, String> {
    if !data.len().is_multiple_of(2) { return Err("UTF-16 文件长度无效".into()); }
    let decoded = (if le { UTF_16LE } else { UTF_16BE })
        .decode_without_bom_handling_and_without_replacement(data)
        .ok_or("UTF-16 包含无效字符")?;
    if memchr(0, decoded.as_bytes()).is_some() { return Err(ERR_NUL.into()); }
    Ok(decoded.into_owned())
}

fn decode_gbk(data: &[u8]) -> Result<String, String> {
    if memchr(0, data).is_some() { return Err(ERR_NUL.into()); }
    let decoded = GBK
        .decode_without_bom_handling_and_without_replacement(data)
        .ok_or("文件不是有效的 UTF-8、GBK 或带 BOM 的 UTF-16 文本")?;
    let (encoded, _, errors) = GBK.encode(&decoded);
    if errors || encoded.as_ref() != data { return Err("GBK 内容不能无损往返转换".into()); }
    Ok(decoded.into_owned())
}

#[cfg(test)]
pub fn decode(bytes: &[u8]) -> Result<(String, String, bool), String> {
    decode_impl(Cow::Borrowed(bytes))
}
pub fn decode_owned(bytes: Vec<u8>) -> Result<(String, String, bool), String> {
    decode_impl(Cow::Owned(bytes))
}

fn decode_impl(bytes: Cow<'_, [u8]>) -> Result<(String, String, bool), String> {
    if bytes.len() as u64 > MAX_BYTES { return Err("文件超过 100 MiB 限制".into()); }
    if bytes.starts_with(&[0xff, 0xfe, 0x00, 0x00]) || bytes.starts_with(&[0x00, 0x00, 0xfe, 0xff]) {
        return Err("暂不支持 UTF-32 编码，请转换为 UTF-8 或 UTF-16 后打开".into());
    }
    if bytes.starts_with(&[0xff, 0xfe]) { return Ok((decode_utf16(&bytes[2..], true)?, "UTF-16LE".into(), true)); }
    if bytes.starts_with(&[0xfe, 0xff]) { return Ok((decode_utf16(&bytes[2..], false)?, "UTF-16BE".into(), true)); }
    let bom = bytes.starts_with(&[0xef, 0xbb, 0xbf]);
    let offset = if bom { 3 } else { 0 };
    if memchr(0, &bytes[offset..]).is_some() { return Err(ERR_NUL.into()); }
    let utf8_res = match bytes {
        Cow::Owned(mut buf) => {
            if bom { let n = buf.len() - 3; buf.copy_within(3.., 0); buf.truncate(n); }
            String::from_utf8(buf).map_err(|e| Cow::Owned(e.into_bytes()))
        }
        Cow::Borrowed(slice) => std::str::from_utf8(&slice[offset..]).map(str::to_owned).map_err(|_| Cow::Borrowed(&slice[offset..])),
    };
    match utf8_res {
        Ok(text) => Ok((text, "UTF-8".into(), bom)),
        Err(_) if bom => Err("UTF-8 BOM 文件包含无效字符".into()),
        Err(raw) => Ok((decode_gbk(&raw)?, "GBK".into(), false)),
    }
}

#[cfg(test)]
pub fn encode(text: &str, encoding: &str, bom: bool, eol: &str) -> Result<Vec<u8>, String> {
    encode_impl(Cow::Borrowed(text), encoding, bom, eol)
}
pub fn encode_owned(text: String, encoding: &str, bom: bool, eol: &str) -> Result<Vec<u8>, String> {
    encode_impl(Cow::Owned(text), encoding, bom, eol)
}

fn encode_impl(text: Cow<'_, str>, encoding: &str, bom: bool, eol: &str) -> Result<Vec<u8>, String> {
    if memchr(0, text.as_bytes()).is_some() { return Err("保存内容包含 NUL 字符，无法作为文本重新打开".into()); }
    if encoding.starts_with("UTF-16") && !bom { return Err("UTF-16 保存必须包含 BOM，以保证下次准确识别编码".into()); }
    let norm = normalize_line_endings(text.as_ref(), eol)?;
    let bytes = match encoding {
        "UTF-8" if bom => {
            let mut out = Vec::with_capacity(norm.len().saturating_add(3));
            out.extend_from_slice(&[0xef, 0xbb, 0xbf]);
            out.extend_from_slice(norm.as_bytes());
            out
        }
        "UTF-8" => {
            if norm.starts_with('\u{feff}') {
                return Err("无 BOM 的 UTF-8 内容不能以 U+FEFF 开头，请启用 UTF-8 BOM 保存以避免重开时丢失前导字符".into());
            }
            match norm { Cow::Owned(s) => s.into_bytes(), Cow::Borrowed(_) => text.into_owned().into_bytes() }
        }
        "UTF-16LE" | "UTF-16BE" => {
            let le = encoding == "UTF-16LE";
            let len = norm.encode_utf16().count().saturating_mul(2).saturating_add(2);
            if len as u64 > MAX_BYTES { return Err("保存内容超过 100 MiB 限制".into()); }
            let mut out = Vec::with_capacity(len);
            out.extend_from_slice(if le { &[0xff, 0xfe] } else { &[0xfe, 0xff] });
            for ch in norm.encode_utf16() { out.extend_from_slice(&if le { ch.to_le_bytes() } else { ch.to_be_bytes() }); }
            out
        }
        "GBK" => {
            if bom { return Err("GBK 不支持 BOM".into()); }
            let (data, _, err) = GBK.encode(&norm);
            if err { return Err("当前文字无法用 GBK 无损保存，请选择 UTF-8".into()); }
            if data.starts_with(&[0xef, 0xbb, 0xbf]) || data.starts_with(&[0xff, 0xfe]) || data.starts_with(&[0xfe, 0xff]) || data.starts_with(&[0x00, 0x00, 0xfe, 0xff]) {
                return Err("当前开头文字的 GBK 字节与 Unicode BOM 冲突，请改用 UTF-8 保存以避免重开时乱码".into());
            }
            data.into_owned()
        }
        _ => return Err("不支持的编码".into()),
    };
    if bytes.len() as u64 > MAX_BYTES { return Err("保存内容超过 100 MiB 限制".into()); }
    Ok(bytes)
}

fn normalize_line_endings<'a>(text: &'a str, eol: &str) -> Result<Cow<'a, str>, String> {
    let rep = match eol { "CRLF" => "\r\n", "CR" => "\r", "LF" => "\n", "Mixed" => return Ok(Cow::Borrowed(text)), _ => return Err("未知换行格式".into()) };
    let (mut out, mut start, mut i, b) = (None::<String>, 0, 0, text.as_bytes());
    while let Some(rel) = memchr2(b'\r', b'\n', &b[i..]) {
        i += rel;
        let end = i + if b[i] == b'\r' && b.get(i + 1) == Some(&b'\n') { 2 } else { 1 };
        if &text[i..end] != rep {
            let buf = out.get_or_insert_with(|| String::with_capacity(text.len().saturating_add(if rep.len() > 1 { text.len() / 16 } else { 0 })));
            buf.push_str(&text[start..i]);
            buf.push_str(rep);
            start = end;
        }
        i = end;
    }
    Ok(match out { Some(mut buf) => { buf.push_str(&text[start..]); Cow::Owned(buf) } None => Cow::Borrowed(text) })
}

pub fn line_ending(text: &str) -> String {
    let (b, mut kinds, mut i) = (text.as_bytes(), 0u8, 0);
    while let Some(rel) = memchr2(b'\r', b'\n', &b[i..]) {
        i += rel;
        if b[i] == b'\r' && b.get(i + 1) == Some(&b'\n') { kinds |= 1; i += 2; }
        else if b[i] == b'\r' { kinds |= 2; i += 1; }
        else { kinds |= 4; i += 1; }
        if kinds.count_ones() > 1 { return "Mixed".into(); }
    }
    match kinds { 1 => "CRLF", 2 => "CR", _ => "LF" }.into()
}

pub(crate) fn read_bounded(path: &Path, limit: u64, limit_err: &str) -> Result<(Vec<u8>, fs::Metadata), String> {
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if meta.len() > limit { return Err(limit_err.into()); }
    let mut bytes = Vec::with_capacity(meta.len().saturating_add(1) as usize);
    file.take(limit + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > limit { return Err(limit_err.into()); }
    Ok((bytes, meta))
}

#[cfg(test)]
pub fn read_bytes(path: &Path) -> Result<Vec<u8>, String> {
    read_bounded(path, MAX_BYTES, "文件超过 100 MiB 限制").map(|(b, _)| b)
}

pub fn read(path: &Path) -> Result<Document, String> {
    let (bytes, meta) = read_bounded(path, MAX_BYTES, "文件超过 100 MiB 限制")?;
    if !bytes.starts_with(&[0xff, 0xfe]) && !bytes.starts_with(&[0xfe, 0xff]) && memchr(0, &bytes).is_some() {
        return Err(ERR_NUL.into());
    }
    let rev = revision(&bytes);
    let (text, encoding, bom) = decode_owned(bytes)?;
    Ok(Document {
        path: path.to_string_lossy().into_owned(),
        line_ending: line_ending(&text),
        text, encoding, bom, revision: rev,
        read_only: meta.permissions().readonly(),
    })
}

pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> { write_impl(path, bytes, None, true) }
pub fn atomic_write_options(path: &Path, bytes: &[u8], sync: bool) -> Result<(), String> { write_impl(path, bytes, None, sync) }
pub fn guarded_write(path: &Path, bytes: &[u8], expected: Option<&str>) -> Result<(), String> { write_impl(path, bytes, Some(expected), true) }

pub fn disk_revision(path: &Path) -> Result<Option<String>, String> {
    let file = match fs::File::open(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
        Ok(f) => f,
    };
    if file.metadata().map_err(|e| e.to_string())?.len() > MAX_BYTES { return Err("目标文件超过 100 MiB 限制".into()); }
    let mut hasher = blake3::Hasher::new();
    if std::io::copy(&mut file.take(MAX_BYTES + 1), &mut hasher).map_err(|e| e.to_string())? > MAX_BYTES {
        return Err("目标文件超过 100 MiB 限制".into());
    }
    Ok(Some(hasher.finalize().to_hex().to_string()))
}

fn write_impl(path: &Path, bytes: &[u8], expected: Option<Option<&str>>, sync: bool) -> Result<(), String> {
    let parent = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        Some(_) => Path::new("."),
        None => return Err("无效保存路径".into()),
    };
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    temp.write_all(bytes).map_err(|e| e.to_string())?;
    if sync { temp.as_file().sync_all().map_err(|e| e.to_string())?; }
    if let Some(exp) = expected {
        if disk_revision(path)?.as_deref() != exp { return Err("文件已被外部修改，请重新打开或另存为".into()); }
    }
    #[cfg(not(windows))]
    if expected != Some(None) {
        match fs::metadata(path) {
            Ok(meta) => {
                let perms = meta.permissions();
                if perms.readonly() { return Err("目标文件为只读，无法保存".into()); }
                let _ = fs::set_permissions(temp.path(), perms);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    let temp = temp.into_temp_path();
    #[cfg(windows)]
    if matches!(expected, Some(Some(_))) || (expected != Some(None) && path.exists()) {
        use std::os::windows::ffi::OsStrExt;
        let target: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        let repl: Vec<u16> = temp.as_os_str().encode_wide().chain(Some(0)).collect();
        let ok = unsafe {
            windows_sys::Win32::Storage::FileSystem::ReplaceFileW(
                target.as_ptr(), repl.as_ptr(), std::ptr::null(), 0, std::ptr::null(), std::ptr::null(),
            )
        };
        if ok == 0 { return Err(std::io::Error::last_os_error().to_string()); }
        let _ = temp.keep();
        return Ok(());
    }
    #[cfg(not(windows))]
    if expected != Some(None) { temp.persist(path).map_err(|e| e.to_string())?; return Ok(()); }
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
            assert_eq!((t.as_str(), e.as_str(), bm), ("你好\r\n世界", enc, bom));
            assert_eq!(decode_owned(b).unwrap(), (t, e, bm));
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
        assert!(decode(&[0xff, 0xfe, 0x00, 0x00, b'a', 0, 0, 0]).unwrap_err().contains("UTF-32"));
        assert!(decode(&[0x00, 0x00, 0xfe, 0xff, 0, 0, 0, b'a']).unwrap_err().contains("UTF-32"));
        assert!(decode_owned(vec![0xff, 0xfe, 0x00, 0x00]).is_err());
    }

    #[test]
    fn normalizes_all_line_endings_without_changing_unicode() {
        for text in ["", "你好😀", "\r", "\n", "\r\n", "你\r\n好\n😀\r尾", "\r\r\n\n"] {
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
        assert!(matches!(normalize_line_endings("你好\r\n世界", "CRLF").unwrap(), Cow::Borrowed(_)));
        assert!(matches!(normalize_line_endings("你好\n世界", "LF").unwrap(), Cow::Borrowed(_)));
        assert!(normalize_line_endings("", "invalid").is_err());
    }

    #[test]
    fn detects_newline_combinations() {
        for (text, expected) in [
            ("", "LF"), ("你好", "LF"), ("\r", "CR"), ("\n", "LF"), ("\r\n", "CRLF"),
            ("\r\r\n", "Mixed"), ("\r\n\n", "Mixed"), ("\r\n\r", "Mixed"), ("\n\r", "Mixed"),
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
            assert_eq!(disk_revision(&path).unwrap().as_deref(), Some(revision(&bytes).as_str()));
        }
        fs::File::create(&path).unwrap().set_len(MAX_BYTES + 1).unwrap();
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
        for name in ["line_ending_before", "line_ending", "encode_utf8_before", "encode_utf8", "disk_revision"] {
            let start = Instant::now();
            for _ in 0..10 {
                match name {
                    "line_ending_before" => {
                        let source = black_box(&text);
                        let crlf = source.matches("\r\n").count();
                        let rest = source.replace("\r\n", "");
                        black_box((crlf, rest.contains('\n'), rest.contains('\r')));
                    }
                    "line_ending" => { black_box(line_ending(black_box(&text))); }
                    "encode_utf8_before" => {
                        let output = black_box(&text).replace("\r\n", "\n").replace('\r', "\n").replace('\n', "\r\n");
                        black_box(output.as_bytes().to_vec());
                    }
                    "encode_utf8" => { black_box(encode(black_box(&text), "UTF-8", false, "CRLF").unwrap()); }
                    _ => { black_box(disk_revision(black_box(&path)).unwrap()); }
                }
            }
            eprintln!("{name}: {} bytes, 10 iterations, {:?}", text.len(), start.elapsed());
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
    #[allow(clippy::permissions_set_readonly_false)]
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
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o755);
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
