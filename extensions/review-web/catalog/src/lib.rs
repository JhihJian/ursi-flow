//! 会话目录扫描。纯 Rust，零 IO 依赖以外的依赖。Node 侧的 NAPI 包装在 `catalog-napi`。
//! 字段口径对齐 pi-web `scan.ts`：created 首行、modified 最后一条 user/assistant 行、
//! firstMessage 首条 user 行前 200 字。不数 messageCount。

use std::path::Path;

use review_core::{classify, entry_timestamp, split_lines, Kind};

/// 一个会话的磁盘事实。字段名与 pi-web `DiskRow` 一致，Node 侧按 camelCase 拿。
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionEntry {
    pub id: String,
    pub path: String,
    pub cwd: String,
    pub project_key: String,
    pub project_name: String,
    pub project_dir: String,
    pub parent_file: Option<String>,
    pub name: Option<String>,
    pub first_message: String,
    pub created: i64,
    pub modified: i64,
    pub size: u64,
    /// `pi` 是首行 `{"type":"session"}`；其它格式不收。
    pub format: String,
    /// 四元指纹，给调用方判断是否变化。
    /// 与 review-web 服务同一个四元指纹，可直接放进它的索引。
    pub fingerprint: review_core::Fingerprint,
}

/// 扫一个根目录，返回全部 pi 格式会话。跳过 `subagents/`。
/// 首行不是 `{"type":"session"}` 的文件跳过。
pub fn scan_root(root: &Path) -> std::io::Result<Vec<SessionEntry>> {
    let mut files = vec![];
    walk(root, &mut files);
    files.sort();
    let mut out = Vec::with_capacity(files.len());
    for path in files {
        if let Some(entry) = scan_one(&path)? {
            out.push(entry);
        }
    }
    Ok(out)
}

/// 扫一个文件：stat、mmap、首行、尾部、首条 user 行。
///
/// 不切全文件。只在头 256KB 与尾 64KB 两个窗口内找行边界，其余字节不碰。
/// 切全文件 974MB 要 30ms，首尾窗口只要几毫秒，而清单需要的字段全在两头。
fn scan_one(path: &Path) -> std::io::Result<Option<SessionEntry>> {
    use std::io::Read;
    let file = std::fs::File::open(path)?;
    let meta = file.metadata()?;
    if meta.len() < 20 {
        return Ok(None);
    }
    let mut reader = std::io::BufReader::new(&file);
    let mut head20 = [0u8; 20];
    if reader.read_exact(&mut head20).is_err() || !head20.starts_with(b"{\"type\":\"session\"") {
        return Ok(None);
    }
    let mapped = unsafe { memmap2::Mmap::map(&file)? };
    let bytes = &mapped[..];
    let len = bytes.len();
    const HEAD: usize = 256 * 1024;
    const TAIL: usize = 64 * 1024;

    // 头窗口：从 0 到 min(len, HEAD)，但要切到行边界，最后半个行不要
    let head_end = len.min(HEAD);
    let head_end = match memchr::memrchr(b'\n', &bytes[..head_end]) {
        Some(i) if i + 1 < head_end => i + 1,
        _ => head_end,
    };
    let head_spans = split_lines(&bytes[..head_end]);
    if head_spans.is_empty() {
        return Ok(None);
    }
    let first = &bytes[head_spans[0].start as usize..head_spans[0].end as usize];
    let header: serde_json::Value = match serde_json::from_slice(first) {
        Ok(v) => v,
        Err(_) => return Ok(None),
    };
    let id = header["id"].as_str().unwrap_or("").to_string();
    let cwd = header["cwd"].as_str().unwrap_or("").to_string();
    let parent_file = header["parentSession"].as_str().map(String::from);
    let created = parse_ms(header["timestamp"].as_str().unwrap_or("")).unwrap_or(0);

    // 尾窗口：从 max(0, len-TAIL) 到 len，起点切到下一个行边界
    let tail_start = len.saturating_sub(TAIL);
    let tail_start = if tail_start == 0 { 0 } else { memchr::memchr(b'\n', &bytes[tail_start..]).map(|i| tail_start + i + 1).unwrap_or(len) };
    let tail_spans = split_lines(&bytes[tail_start..]);
    let modified = last_activity(bytes, tail_start, &tail_spans).unwrap_or(created);
    let (first_message, name) = head_facts(bytes, &head_spans);

    let project_dir = path.parent().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let project_key = if cwd.is_empty() { project_dir.clone() } else { cwd.clone() };
    let project_name = if cwd.is_empty() { project_dir.trim_matches('-').to_string() } else { basename(&cwd) };

    Ok(Some(SessionEntry {
        id,
        path: path.to_string_lossy().to_string(),
        cwd,
        project_key,
        project_name,
        project_dir,
        parent_file,
        name,
        first_message,
        created,
        modified,
        size: meta.len(),
        format: "pi".into(),
        fingerprint: fingerprint_of(meta, bytes),
    }))
}

/// 尾窗口内最后一条带时间戳的消息行：user、assistant、system、toolResult 都算，与 `review_core::time_range`
/// 同口径。只算 user/assistant 会漏掉会话末尾正在跑的工具调用，按日筛选会把那天判成没有活动。
fn last_activity(bytes: &[u8], tail_start: usize, spans: &[review_core::Span]) -> Option<i64> {
    for s in spans.iter().rev() {
        let line = &bytes[tail_start + s.start as usize..tail_start + s.end as usize];
        match classify(line) {
            Kind::User | Kind::Assistant | Kind::System | Kind::ToolResult => {
                if let Some(ms) = entry_timestamp(line).and_then(|b| parse_ms(std::str::from_utf8(b).unwrap_or(""))) {
                    return Some(ms);
                }
            }
            _ => {}
        }
    }
    None
}

/// 头窗口内：首条 user 行的 text 前 200 字，与 `session_info` 行的 name。
fn head_facts(bytes: &[u8], spans: &[review_core::Span]) -> (String, Option<String>) {
    let mut first_message = String::new();
    let mut name = None;
    for s in spans.iter().skip(1) {
        let line = &bytes[s.start as usize..s.end as usize];
        match classify(line) {
            Kind::User if first_message.is_empty() => {
                if let Ok(v) = serde_json::from_slice::<serde_json::Value>(line) {
                    let txt: String = match &v["message"]["content"] {
                        serde_json::Value::String(s) => s.clone(),
                        serde_json::Value::Array(a) => a.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join(" "),
                        _ => String::new(),
                    };
                    first_message = txt.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(200).collect();
                }
            }
            Kind::Other if line.starts_with(b"{\"type\":\"session_info\"") => {
                if let Ok(v) = serde_json::from_slice::<serde_json::Value>(line) {
                    if let Some(n) = v["name"].as_str() {
                        name = Some(n.trim().to_string());
                    }
                }
            }
            _ => {}
        }
        if !first_message.is_empty() && name.is_some() {
            break;
        }
    }
    (first_message, name)
}

fn parse_ms(s: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(s).ok().map(|t| t.timestamp_millis())
}

fn basename(p: &str) -> String {
    p.rsplit('/').find(|s| !s.is_empty()).unwrap_or(p).to_string()
}

/// 从已经 mmap 的 `bytes` 算尾 4KB 哈希，不再 open 第二次。
fn fingerprint_of(meta: std::fs::Metadata, bytes: &[u8]) -> review_core::Fingerprint {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    #[cfg(unix)]
    let (mtime_ns, ctime_ns) = (meta.mtime_nsec(), meta.ctime_nsec());
    #[cfg(not(unix))]
    let (mtime_ns, ctime_ns) = (
        meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos() as i64).unwrap_or(0),
        meta.created().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos() as i64).unwrap_or(0),
    );
    let tail_len = meta.len().min(4 * 1024) as usize;
    let tail = &bytes[bytes.len() - tail_len..];
    let mut h = blake3::Hasher::new();
    h.update(tail);
    let full = h.finalize();
    let mut tail_hash = [0u8; 16];
    tail_hash.copy_from_slice(&full.as_bytes()[..16]);
    review_core::Fingerprint { size: meta.len(), mtime_ns, ctime_ns, tail_hash }
}

fn walk(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            if p.file_name().map(|n| n != "subagents").unwrap_or(true) {
                walk(&p, out);
            }
        } else if p.extension().map(|x| x == "jsonl").unwrap_or(false) {
            out.push(p);
        }
    }
}

// 让 serde 的 camelCase 与 napi 的 camelCase 一致：napi 默认就是 camelCase
#[test]
fn serializes_camel_case() {
    let e = SessionEntry { id: "a".into(), path: "p".into(), cwd: "c".into(), project_key: "k".into(), project_name: "n".into(), project_dir: "d".into(), parent_file: None, name: None, first_message: String::new(), created: 0, modified: 0, size: 0, format: "pi".into(), fingerprint: review_core::Fingerprint { size: 0, mtime_ns: 0, ctime_ns: 0, tail_hash: [0; 16] } };
    let s = serde_json::to_string(&e).unwrap();
    assert!(s.contains("\"projectKey\"") && s.contains("\"firstMessage\""));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_root(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("review-catalog-test-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("--proj--")).unwrap();
        dir
    }

    const L: &str = "\n";

    #[test]
    fn only_pi_format_and_skips_subagents() {
        let root = tmp_root("format");
        let d = root.join("--proj--");
        std::fs::write(d.join("a.jsonl"), format!("{{\"type\":\"session\",\"version\":3,\"id\":\"a\",\"timestamp\":\"2026-11-20T00:00:00.000Z\",\"cwd\":\"/a\"}}{L}{{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"timestamp\":\"2026-11-20T00:00:01.000Z\",\"message\":{{\"role\":\"user\",\"content\":[{{\"type\":\"text\",\"text\":\"你好\"}}]}}}}{L}")).unwrap();
        std::fs::write(d.join("b.jsonl"), format!("{{\"type\":\"queue-operation\",\"operation\":\"enqueue\"}}{L}")).unwrap();
        std::fs::write(d.join("c.txt"), "not jsonl").unwrap();
        std::fs::create_dir_all(d.join("subagents")).unwrap();
        std::fs::write(d.join("subagents/s.jsonl"), format!("{{\"type\":\"session\",\"id\":\"s\",\"timestamp\":\"t\",\"cwd\":\"/s\"}}{L}")).unwrap();
        let entries = scan_root(&root).unwrap();
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(entries.len(), 1, "只收 pi 格式，跳过 subagents 与非 jsonl");
        assert_eq!(entries[0].id, "a");
        assert_eq!(entries[0].first_message, "你好");
    }

    #[test]
    fn fields_come_from_head_and_tail_windows() {
        let root = tmp_root("windows");
        let d = root.join("--data-dev-x--");
        std::fs::create_dir_all(&d).unwrap();
        let mut f = String::from("{\"type\":\"session\",\"version\":3,\"id\":\"s1\",\"timestamp\":\"2026-11-20T00:00:00.000Z\",\"cwd\":\"/data/dev/x\",\"parentSession\":\"p1\"}\n");
        f.push_str("{\"type\":\"message\",\"id\":\"sys\",\"parentId\":null,\"timestamp\":\"2026-11-20T00:00:00.100Z\",\"message\":{\"role\":\"system\",\"content\":\"\",\"sections\":{\"skills\":\"x\"}}}\n");
        f.push_str("{\"type\":\"session_info\",\"id\":\"i\",\"parentId\":\"sys\",\"timestamp\":\"2026-11-20T00:00:00.200Z\",\"name\":\"我的会话\"}\n");
        f.push_str("{\"type\":\"message\",\"id\":\"u1\",\"parentId\":\"sys\",\"timestamp\":\"2026-11-20T00:00:01.000Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"  第一条   问题  \"}]}}\n");
        // 中间塞 300KB 的 toolResult 把尾窗口挤到看不见 u1
        f.push_str(&format!("{{\"type\":\"message\",\"id\":\"t1\",\"parentId\":\"u1\",\"timestamp\":\"2026-11-20T00:00:02.000Z\",\"message\":{{\"role\":\"toolResult\",\"content\":[{{\"type\":\"text\",\"text\":\"{}\"}}]}}}}\n", "r".repeat(300 * 1024)));
        f.push_str("{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"t1\",\"timestamp\":\"2026-11-20T23:59:59.000Z\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"答\"}]}}\n");
        std::fs::write(d.join("2026-11-20T00-00-00-000Z_s1.jsonl"), f).unwrap();
        let e = scan_root(&root).unwrap().remove(0);
        let _ = std::fs::remove_dir_all(&root);
        let ms = |s: &str| chrono::DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis();
        assert_eq!(e.cwd, "/data/dev/x");
        assert_eq!(e.parent_file.as_deref(), Some("p1"));
        assert_eq!(e.name.as_deref(), Some("我的会话"));
        assert_eq!(e.first_message, "第一条 问题", "空白折叠，不受尾窗口影响");
        assert_eq!(e.created, ms("2026-11-20T00:00:00.000Z"));
        assert_eq!(e.modified, ms("2026-11-20T23:59:59.000Z"), "尾窗口内最后一条 assistant");
        assert_eq!(e.project_key, "/data/dev/x");
        assert_eq!(e.project_name, "x");
        assert_eq!(e.project_dir, "--data-dev-x--");
        assert_eq!(e.format, "pi");
        assert_ne!(e.fingerprint, review_core::Fingerprint::default(), "指纹非零");
    }

    #[test]
    fn first_message_truncated_to_200_chars() {
        let root = tmp_root("trunc");
        let d = root.join("--p--");
        std::fs::create_dir_all(&d).unwrap();
        let long = "字".repeat(500);
        std::fs::write(d.join("x.jsonl"), format!("{{\"type\":\"session\",\"id\":\"x\",\"timestamp\":\"2026-11-20T00:00:00.000Z\",\"cwd\":\"/p\"}}{L}{{\"type\":\"message\",\"id\":\"u\",\"parentId\":null,\"timestamp\":\"2026-11-20T00:00:01.000Z\",\"message\":{{\"role\":\"user\",\"content\":[{{\"type\":\"text\",\"text\":\"{long}\"}}]}}}}{L}")).unwrap();
        let e = scan_root(&root).unwrap().remove(0);
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(e.first_message.chars().count(), 200);
    }
}
