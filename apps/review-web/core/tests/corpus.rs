//! 真实语料对照：typed 提取与「全量 serde_json::Value 解析后按同样口径累加」在全部 pi 文件上一致。
//! 语料不存在时跳过。用法：REVIEW_CORPUS=~/.pi/agent/sessions cargo test -p review-core --test corpus
use std::collections::HashSet;
use std::path::{Path, PathBuf};

use review_core::{extract, mainline, parse_listed_skills, split_lines, Kind, LlmStats, Node, SessionExtract};

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_dir() {
            if p.file_name().map(|n| n != "subagents").unwrap_or(true) {
                walk(&p, out);
            }
        } else if p.extension().map(|x| x == "jsonl").unwrap_or(false) {
            out.push(p);
        }
    }
}

/// 对照实现：每行都 serde_json::Value 全量解析，口径与 extract 相同。
fn reference(bytes: &[u8]) -> SessionExtract {
    let text = String::from_utf8_lossy(bytes);
    let rows: Vec<serde_json::Value> = text.split('\n').filter(|l| !l.is_empty()).filter_map(|l| serde_json::from_str(l).ok()).collect();
    let header = rows.first().cloned().unwrap_or_default();
    let leak = |s: &str| -> &'static [u8] { Box::leak(s.as_bytes().to_vec().into_boxed_slice()) };
    let nodes: Vec<Node> = rows
        .iter()
        .skip(1)
        .map(|r| {
            let kind = match r["type"].as_str().unwrap_or("") {
                "compaction" => Kind::Compaction,
                "label" => Kind::Label,
                "message" => match r["message"]["role"].as_str().unwrap_or("") {
                    "toolResult" => Kind::ToolResult,
                    "assistant" => Kind::Assistant,
                    "user" => Kind::User,
                    "system" => Kind::System,
                    _ => Kind::Other,
                },
                _ => Kind::Other,
            };
            let parent_id = if let Some(p) = r["parentId"].as_str() { Some(Some(leak(p))) } else if r.get("parentId").map(|v| v.is_null()).unwrap_or(false) { Some(None) } else { None };
            Node { index: 0, id: r["id"].as_str().map(leak), parent_id, kind }
        })
        .collect();
    let on: HashSet<usize> = mainline(&nodes).into_iter().collect();

    let mut out = SessionExtract {
        id: header["id"].as_str().unwrap_or("").into(),
        cwd: header["cwd"].as_str().unwrap_or("").into(),
        parent_session: header["parentSession"].as_str().map(String::from),
        pi_version: header["version"].as_u64(),
        first_message_at: None,
        last_message_at: None,
        prompts: vec![],
        replies: vec![],
        reply_turns: vec![],
        skills_listed: vec![],
        skills_read: vec![],
        llm: LlmStats { requests: 0, sampled: 0, unsampled: 0, avg_context_tokens: None, avg_duration_ms: None, total_tokens: 0, total_cost_usd: 0.0 },
    };
    let mut listed = None;
    let mut ctx = 0.0;
    let mut dur = 0.0;
    let mut reads: Vec<String> = vec![];
    let ts_of = |r: &serde_json::Value| -> Option<i64> {
        r["timestamp"].as_str().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map(|t| t.timestamp_millis())
    };
    let text_blocks = |m: &serde_json::Value| -> String {
        match &m["content"] {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Array(a) => a.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join(""),
            _ => String::new(),
        }
    };
    for (i, r) in rows.iter().enumerate().skip(1) {
        if !on.contains(&(i - 1)) {
            continue;
        }
        let m = &r["message"];
        if !m.is_object() {
            if r["type"] == "compaction" {
                if let Some(s) = r["systemMessage"]["sections"]["skills"].as_str() {
                    listed = Some(s.to_string());
                }
            }
            continue;
        }
        if let Some(t) = ts_of(r) {
            out.first_message_at = Some(out.first_message_at.map_or(t, |a| a.min(t)));
            out.last_message_at = Some(out.last_message_at.map_or(t, |a| a.max(t)));
        }
        match m["role"].as_str().unwrap_or("") {
            "system" => {
                if let Some(s) = m["sections"]["skills"].as_str() {
                    listed = Some(s.to_string());
                }
            }
            "user" => out.prompts.push(text_blocks(m)),
            "assistant" => {
                let txt = text_blocks(m);
                if !txt.is_empty() {
                    out.replies.push(txt);
                }
                if let Some(a) = m["content"].as_array() {
                    for b in a {
                        if b["type"] == "toolCall" && b["name"] == "read" {
                            if let Some(p) = b["arguments"]["path"].as_str() {
                                if p.ends_with("SKILL.md") && !reads.iter().any(|x| x == p) {
                                    reads.push(p.to_string());
                                }
                            }
                        }
                    }
                }
                let u = &m["usage"];
                out.llm.requests += 1;
                if u["totalTokens"].as_f64().unwrap_or(0.0) > 0.0 {
                    out.llm.sampled += 1;
                    ctx += u["input"].as_f64().unwrap_or(0.0) + u["cacheRead"].as_f64().unwrap_or(0.0) + u["cacheWrite"].as_f64().unwrap_or(0.0);
                    out.llm.total_tokens += u["totalTokens"].as_u64().unwrap_or(0);
                    out.llm.total_cost_usd += u["cost"]["total"].as_f64().unwrap_or(0.0);
                } else {
                    out.llm.unsampled += 1;
                }
                dur += m["durationMs"].as_f64().unwrap_or(0.0);
            }
            _ => {}
        }
    }
    if out.llm.sampled > 0 {
        out.llm.avg_context_tokens = Some(ctx / out.llm.sampled as f64);
    }
    if out.llm.requests > 0 {
        out.llm.avg_duration_ms = Some(dur / out.llm.requests as f64);
    }
    out.skills_listed = listed.map(|s| parse_listed_skills(&s)).unwrap_or_default();
    out.skills_read = reads;
    out
}

fn diff_keys(a: &SessionExtract, b: &SessionExtract) -> Vec<&'static str> {
    let mut keys = vec![];
    if a.cwd != b.cwd { keys.push("cwd"); }
    if a.first_message_at != b.first_message_at { keys.push("first_message_at"); }
    if a.last_message_at != b.last_message_at { keys.push("last_message_at"); }
    if a.prompts != b.prompts { keys.push("prompts"); }
    if a.replies != b.replies { keys.push("replies"); }
    if a.skills_listed != b.skills_listed { keys.push("skills_listed"); }
    if a.skills_read != b.skills_read { keys.push("skills_read"); }
    if (a.llm.requests, a.llm.sampled, a.llm.total_tokens) != (b.llm.requests, b.llm.sampled, b.llm.total_tokens) { keys.push("llm"); }
    keys
}

#[test]
fn typed_extract_matches_full_value_parse_on_real_corpus() {
    let Ok(root) = std::env::var("REVIEW_CORPUS") else {
        eprintln!("REVIEW_CORPUS 未设置，跳过");
        return;
    };
    let mut files = vec![];
    walk(Path::new(&root), &mut files);
    files.sort();
    let mut checked = 0;
    let mut mismatches = vec![];
    for f in &files {
        let Ok(bytes) = std::fs::read(f) else { continue };
        if !bytes.starts_with(b"{\"type\":\"session\"") {
            continue;
        }
        let a = extract(&bytes);
        let b = reference(&bytes);
        checked += 1;
        if serde_json::to_string(&a).unwrap() != serde_json::to_string(&b).unwrap() {
            mismatches.push((f.clone(), diff_keys(&a, &b)));
        }
    }
    for (f, keys) in mismatches.iter().take(10) {
        eprintln!("MISMATCH {} {:?}", f.display(), keys);
    }
    eprintln!("checked={checked} mismatch={}", mismatches.len());
    assert!(mismatches.is_empty(), "{} 个文件不一致", mismatches.len());
}

#[test]
fn split_lines_is_consistent_with_naive() {
    let Ok(root) = std::env::var("REVIEW_CORPUS") else { return };
    let mut files = vec![];
    walk(Path::new(&root), &mut files);
    for f in files.iter().take(50) {
        let Ok(bytes) = std::fs::read(f) else { continue };
        let naive: Vec<(u32, u32)> = {
            let mut v = vec![];
            let mut s = 0usize;
            for (i, b) in bytes.iter().enumerate() {
                if *b == b'\n' {
                    v.push((s as u32, i as u32));
                    s = i + 1;
                }
            }
            v
        };
        let fast: Vec<(u32, u32)> = split_lines(&bytes).into_iter().map(|s| (s.start, s.end)).collect();
        assert_eq!(naive, fast, "{}", f.display());
    }
}
