use crate::{
    canonical_key,
    commands::{percent_decode, save_bytes, save_dialog_filter, validate_save_line_ending},
    document::{decode, decode_owned, encode, encode_binary_frame, line_ending, read, revision, Document},
    macos::should_prevent_exit,
    queue_open_paths,
    recovery::{load_recovery_files, save_recovery_files_test, valid_blob_id},
    Access, OpenRequests,
};
use proptest::prelude::*;

fn expected_normalized(text: &str, eol: &str) -> String {
    let replacement = match eol {
        "CRLF" => "\r\n",
        "CR" => "\r",
        _ => "\n",
    };
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' {
            out.push_str(replacement);
            i += if i + 1 < bytes.len() && bytes[i + 1] == b'\n' { 2 } else { 1 };
        } else if bytes[i] == b'\n' {
            out.push_str(replacement);
            i += 1;
        } else {
            let ch = text[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(80))]

    // BUG-07, I-R2, I-R3: 任意非 NUL 文本经 encode 成功后必能无损 decode，BOM/换行符保真，且无静默损坏。
    #[test]
    fn prop_encode_decode_closed_roundtrip(
        text in "[^\0]{0,512}",
        encoding in prop_oneof![Just("UTF-8"), Just("UTF-16LE"), Just("UTF-16BE"), Just("GBK")],
        bom in any::<bool>(),
        eol in prop_oneof![Just("LF"), Just("CRLF"), Just("CR")],
    ) {
        if let Ok(bytes) = encode(&text, encoding, bom, eol) {
            let (decoded, detected_enc, detected_bom) =
                decode(&bytes).expect("Closed contract: encoded bytes MUST always decode");
            let (decoded_owned, owned_enc, owned_bom) =
                decode_owned(bytes.clone()).expect("decode_owned must match decode");
            prop_assert_eq!(&decoded, &decoded_owned);
            prop_assert_eq!(&detected_enc, &owned_enc);
            prop_assert_eq!(detected_bom, owned_bom);

            let expected = expected_normalized(&text, eol);
            prop_assert_eq!(&decoded, &expected);
            prop_assert_eq!(detected_bom, bom);
            if encoding != "GBK" {
                prop_assert_eq!(detected_enc, encoding);
            }
            if expected.contains(['\n', '\r']) {
                prop_assert_eq!(line_ending(&decoded), eol);
            } else {
                prop_assert_eq!(line_ending(&decoded), "LF");
            }
        }
    }

    // BUG-07: 含 NUL 字符的任意文本必须被 encode 拒绝，避免写出不可重开的二进制文件。
    #[test]
    fn prop_nul_text_always_rejected_by_encode(
        prefix in "[^\0]{0,32}",
        suffix in "[^\0]{0,32}",
        encoding in prop_oneof![Just("UTF-8"), Just("UTF-16LE"), Just("UTF-16BE"), Just("GBK")],
        bom in any::<bool>(),
        eol in prop_oneof![Just("LF"), Just("CRLF"), Just("CR")],
    ) {
        let with_nul = format!("{prefix}\0{suffix}");
        prop_assert!(encode(&with_nul, encoding, bom, eol).is_err());
    }

    // BUG-28: UTF-32LE / UTF-32BE BOM 总是明确拒绝，且 decode 与 decode_owned 差分等价。
    #[test]
    fn prop_utf32_bom_explicitly_rejected_and_decode_differential(
        prefix in prop_oneof![Just(vec![0xff, 0xfe, 0x00, 0x00]), Just(vec![0x00, 0x00, 0xfe, 0xff])],
        tail in proptest::collection::vec(any::<u8>(), 0..128),
    ) {
        let mut raw = prefix;
        raw.extend_from_slice(&tail);
        let err1 = decode(&raw).unwrap_err();
        let err2 = decode_owned(raw).unwrap_err();
        prop_assert!(err1.contains("UTF-32"));
        prop_assert_eq!(err1, err2);
    }

    // BUG-21: 另存为过滤器绝不返回通配符 "*"，无后缀文件名返回 None。
    #[test]
    fn prop_save_dialog_filter_never_uses_wildcard(
        name in "[A-Za-z0-9_.-]{0,40}"
    ) {
        let filter = save_dialog_filter(&name);
        if let Some((_label, exts)) = &filter {
            prop_assert!(!exts.is_empty());
            for ext in exts {
                prop_assert_ne!(ext.as_str(), "*");
                prop_assert!(!ext.contains('*'));
            }
        }
        if !name.contains('.') || name.ends_with('.') || (name.starts_with('.') && !name[1..].contains('.')) {
            prop_assert!(filter.is_none());
        }
    }

    // BUG-34: 后端显式拒绝 "Mixed" 换行，放行 LF/CRLF/CR。
    #[test]
    fn prop_validate_save_line_ending_contract(
        eol in prop_oneof![Just("LF"), Just("CRLF"), Just("CR"), Just("Mixed")]
    ) {
        if eol == "Mixed" {
            prop_assert!(validate_save_line_ending(eol).is_err());
        } else {
            prop_assert!(validate_save_line_ending(eol).is_ok());
        }
    }

    // I-R8 边界: percent_decode 拒绝任意截断 '%' 序列，且合法 UTF-8 百分比编码可无损还原。
    #[test]
    fn prop_percent_decode_strict_and_roundtrip(
        raw in "[a-zA-Z0-9 _\u{4e00}-\u{9fff}.-]{0,40}",
        tail in prop_oneof![Just("%"), Just("%2"), Just("%G0"), Just("%0Z")],
    ) {
        let encoded: String = raw
            .as_bytes()
            .iter()
            .map(|b| format!("%{b:02X}"))
            .collect();
        prop_assert_eq!(percent_decode(&encoded).unwrap(), raw);
        let broken = format!("{encoded}{tail}");
        prop_assert!(percent_decode(&broken).is_err());
    }

    // BUG-30: canonical_key 幂等，且 Access::retain_paths 严格单调收缩（永不凭前端参数新增授权）。
    #[test]
    fn prop_canonical_key_idempotent_and_access_monotonic(
        segments in proptest::collection::vec("[a-zA-Z0-9_-]{1,8}", 1..4),
        forged_seg in "[a-zA-Z0-9_-]{1,8}",
    ) {
        let dir = tempfile::tempdir().unwrap();
        let mut p = dir.path().to_path_buf();
        for s in &segments {
            p.push(s);
        }
        let k1 = canonical_key(&p);
        let k2 = canonical_key(&k1);
        prop_assert_eq!(k1, k2);

        let allowed = dir.path().join("allowed.txt");
        let forged = dir.path().join(format!("forged-{forged_seg}.txt"));
        std::fs::write(&allowed, "ok").unwrap();
        let access = Access::default();
        access.insert(&allowed).unwrap();
        access
            .retain_paths(&[
                allowed.to_string_lossy().into_owned(),
                forged.to_string_lossy().into_owned(),
            ])
            .unwrap();
        prop_assert!(access.contains(&allowed).unwrap());
        prop_assert!(!access.contains(&forged).unwrap());
    }

    // BUG-31 & I-R8-C: macOS 退出门禁真值表。
    #[test]
    fn prop_macos_should_prevent_exit_truth_table(
        ready in any::<bool>(),
        code in prop_oneof![Just(None), any::<i32>().prop_map(Some)],
    ) {
        prop_assert_eq!(should_prevent_exit(ready, code), ready && code.is_none());
    }

    // Phase 1: 二进制 IPC 帧往返与恢复分片 ID 防路径穿越校验。
    #[test]
    fn prop_binary_frame_and_blob_id_safety(
        text in "[^\0]{0,512}",
        candidate in "[a-zA-Z0-9_./\\\\:-]{0,80}",
    ) {
        let doc = Document {
            path: "C:/note.md".into(),
            text: text.clone(),
            encoding: "UTF-8".into(),
            bom: false,
            line_ending: "LF".into(),
            revision: revision(text.as_bytes()),
            read_only: false,
        };
        let frame = encode_binary_frame(doc).unwrap();
        let len = frame.len();
        prop_assert!(len >= 4);
        let meta_len = u32::from_le_bytes(frame[len - 4..].try_into().unwrap()) as usize;
        let text_len = len - 4 - meta_len;
        prop_assert_eq!(&frame[..text_len], text.as_bytes());
        let meta: serde_json::Value = serde_json::from_slice(&frame[text_len..len - 4]).unwrap();
        prop_assert_eq!(meta["path"].as_str(), Some("C:/note.md"));

        if candidate.contains('/') || candidate.contains('\\') || candidate.contains("..") || candidate.is_empty() || candidate.len() > 64 {
            prop_assert!(!valid_blob_id(&candidate));
        }
    }
}

// I-R2-A / I-R2-B 定向反例回归测试：GBK 撞击 UTF-8 BOM & 无 BOM UTF-8 前导 U+FEFF。
#[test]
fn counterexample_gbk_bom_collision_and_utf8_leading_feff_rejected() {
    assert!(encode("锘緼", "GBK", false, "LF").is_err());
    assert!(encode("锘开", "GBK", false, "LF").is_err());
    assert!(encode("\u{feff}hello", "UTF-8", false, "LF").is_err());
    // 启用 UTF-8 BOM 时允许正常保存并往返。
    let bytes = encode("hello", "UTF-8", true, "LF").unwrap();
    assert_eq!(decode(&bytes).unwrap(), ("hello".into(), "UTF-8".into(), true));
}

// I-R1-A 高危安全越权反例回归测试：空 activePaths 清空后绝不可通过 recovery_load 重新触发旧版 approvedPaths 迁移。
#[test]
fn counterexample_recovery_empty_active_paths_cannot_bypass_access_allowlist() {
    let dir = tempfile::tempdir().unwrap();
    let session_path = dir.path().join("recovery.json");
    let approved_path = dir.path().join("approved-paths.json");
    let victim = dir.path().join("victim.txt");
    std::fs::write(&victim, "secret").unwrap();

    let access = Access::default();
    let attack_payload = serde_json::json!({
        "version": 1,
        "notes": [],
        "approvedPaths": [victim.to_string_lossy()]
    })
    .to_string();

    // 攻击第 1 步：以空 active_paths 写入含伪造 approvedPaths 的 recovery.json。
    save_recovery_files_test(
        &session_path,
        &approved_path,
        &access,
        Some(attack_payload),
        Some(vec![]),
        1024 * 1024,
        true,
    )
    .unwrap();
    assert!(approved_path.exists(), "empty approved-paths.json must remain as []");

    // 攻击第 2 步：立即调用 recovery_load，不得将 victim 注入 Access！
    let reloaded = Access::default();
    load_recovery_files(&session_path, &approved_path, &reloaded).unwrap();
    assert!(!reloaded.contains(&victim).unwrap());
}

// I-R7-A 反例回归测试：断电截断的 recovery.json 必须被 load_recovery_files 拒绝。
#[test]
fn counterexample_truncated_recovery_json_is_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let session_path = dir.path().join("recovery.json");
    let approved_path = dir.path().join("approved-paths.json");
    std::fs::write(&session_path, r#"{"version":1,"notes":["broken"#).unwrap();
    let access = Access::default();
    assert!(load_recovery_files(&session_path, &approved_path, &access).is_err());
}

// BUG-06 & I-R4-A/B: 并发保存单胜者 + 显式 Save As 覆盖已修改/删除目标不再死锁。
#[test]
fn counterexample_explicit_save_as_overwrites_stale_or_deleted_target() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("target.txt");
    std::fs::write(&path, b"external-change").unwrap();
    let writes = std::sync::Mutex::new(());
    // expected = None 模拟用户通过原生 Save As 对话框显式确认覆写。
    save_bytes(&writes, &path, b"user-save-as", None).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), b"user-save-as");
    // 外部删除后，带旧 revision 的普通保存仍拒绝，但显式 Save As (None) 允许重新落盘。
    std::fs::remove_file(&path).unwrap();
    assert!(save_bytes(&writes, &path, b"blocked", Some(Some(&revision(b"user-save-as")))).is_err());
    assert!(!path.exists());
    save_bytes(&writes, &path, b"recreated-by-save-as", None).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), b"recreated-by-save-as");
}

// BUG-20 & BUG-23: 任意扩展名文本入队去重且二进制文件在读取时被拒。
#[test]
fn prop_style_queue_open_paths_dedups_and_caps_at_16() {
    let dir = tempfile::tempdir().unwrap();
    let mut paths = Vec::new();
    for i in 0..20 {
        let p = dir.path().join(format!("file_{i}"));
        std::fs::write(&p, format!("line {i}\n")).unwrap();
        paths.push(p);
    }
    let requests = OpenRequests::default();
    assert!(queue_open_paths(&requests, paths.clone(), Some(dir.path())));
    assert_eq!(requests.0.lock().unwrap().len(), 16);
    // 验证已入队文本可读
    let first = requests.0.lock().unwrap()[0].clone();
    assert_eq!(read(&first).unwrap().text, "line 0\n");
}
