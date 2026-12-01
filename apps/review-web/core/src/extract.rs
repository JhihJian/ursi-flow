//! typed 反序列化与提取主体。只为用到的字段建结构，`text`、`path` 借用 mmap 生命周期，零拷贝。
//!
//! 口径（与设计文档第 1 节一致）：
//! - 首末消息时间：主线上所有 message 条目的条目级 `timestamp`，不区分 role。
//! - 上下文长度：`input + cacheRead + cacheWrite`，`input` 已排除缓存。
//! - 延迟：`durationMs`，请求发起到响应结束。
//! - usage 为零的请求不参与上下文平均，参与延迟平均。

use std::borrow::Cow;
use std::collections::HashSet;

use serde::Deserialize;

use crate::branch::{mainline, Node};
use crate::lines::{classify, entry_timestamp, id_and_parent, split_lines, Kind};

/// 一个 skill。
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillRef {
    pub name: String,
    pub location: String,
}

/// LLM 统计。
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmStats {
    pub requests: u64,
    pub sampled: u64,
    pub unsampled: u64,
    pub avg_context_tokens: Option<f64>,
    pub avg_duration_ms: Option<f64>,
    pub total_tokens: u64,
    pub total_cost_usd: f64,
}

/// 一个会话的提取结果。
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionExtract {
    pub id: String,
    pub cwd: String,
    pub parent_session: Option<String>,
    pub pi_version: Option<u64>,
    pub first_message_at: Option<i64>,
    pub last_message_at: Option<i64>,
    pub prompts: Vec<String>,
    pub replies: Vec<String>,
    /// 每条 reply 所属的 user 轮次（1-based；0 表示首条 user 之前的回复）。
    #[serde(skip)]
    pub reply_turns: Vec<usize>,
    pub skills_listed: Vec<SkillRef>,
    pub skills_read: Vec<String>,
    pub llm: LlmStats,
}

/// 只要时间的轻量结果，给首尾读用。
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeRange {
    pub first_message_at: Option<i64>,
    pub last_message_at: Option<i64>,
}

// ---------- typed 结构 ----------

#[derive(Deserialize)]
struct Usage {
    #[serde(default)]
    input: f64,
    #[serde(rename = "cacheRead", default)]
    cache_read: f64,
    #[serde(rename = "cacheWrite", default)]
    cache_write: f64,
    #[serde(rename = "totalTokens", default)]
    total_tokens: f64,
    #[serde(default)]
    cost: Option<Cost>,
}

#[derive(Deserialize)]
struct Cost {
    #[serde(default)]
    total: f64,
}

/// 文本字段用 `Cow`：没有转义序列时借用 mmap，有 `\n` 等转义时才分配。
/// `#[serde(borrow)]` 的 `&str` 遇到转义会直接报错而不是回退，真实回复里换行很常见。
#[derive(Deserialize)]
struct Args<'a> {
    #[serde(borrow, default)]
    path: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
struct Block<'a> {
    #[serde(rename = "type", borrow)]
    kind: &'a str,
    #[serde(borrow, default)]
    text: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    name: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    arguments: Option<Args<'a>>,
}

#[derive(Deserialize)]
struct AssistantMessage<'a> {
    #[serde(borrow, default)]
    content: Option<Vec<Block<'a>>>,
    #[serde(default)]
    usage: Option<Usage>,
    #[serde(rename = "durationMs", default)]
    duration_ms: Option<f64>,
}

#[derive(Deserialize)]
struct UserMessage<'a> {
    /// content 允许是字符串或块数组。
    #[serde(borrow, default)]
    content: Option<Content<'a>>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Content<'a> {
    #[serde(borrow)]
    Text(Cow<'a, str>),
    Blocks(Vec<Block<'a>>),
}

#[derive(Deserialize)]
struct SystemMessage {
    #[serde(default)]
    sections: Option<Sections>,
}

#[derive(Deserialize)]
struct Sections {
    #[serde(default)]
    skills: Option<String>,
}

/// 三种 message 行各一个具体类型：serde 的 `borrow` 要直接标在借用字段上，泛型包装不行。
#[derive(Deserialize)]
struct UserRow<'a> {
    #[serde(default)]
    timestamp: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(borrow)]
    message: Option<UserMessage<'a>>,
}

#[derive(Deserialize)]
struct AssistantRow<'a> {
    #[serde(default)]
    timestamp: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(borrow)]
    message: Option<AssistantMessage<'a>>,
}

#[derive(Deserialize)]
struct SystemRow {
    #[serde(default)]
    timestamp: Option<chrono::DateTime<chrono::Utc>>,
    message: Option<SystemMessage>,
}

#[derive(Deserialize)]
struct HeaderRow {
    #[serde(default)]
    id: String,
    #[serde(default)]
    cwd: String,
    #[serde(rename = "parentSession", default)]
    parent_session: Option<String>,
    #[serde(default)]
    version: Option<u64>,
}

#[derive(Deserialize)]
struct CompactionRow {
    #[serde(rename = "systemMessage", default)]
    system_message: Option<SystemMessage>,
}

// ---------- 提取 ----------

/// 解析 ISO 8601 为 epoch 毫秒。认不出返回 None。
fn parse_iso_ms(bytes: &[u8]) -> Option<i64> {
    let s = std::str::from_utf8(bytes).ok()?;
    chrono::DateTime::parse_from_rfc3339(s).ok().map(|t| t.timestamp_millis())
}

/// 从提示词 skills 分区解析清单，嵌套标签式与属性式都认。
pub fn parse_listed_skills(section: &str) -> Vec<SkillRef> {
    let mut out = Vec::new();
    let mut rest = section;
    while let Some(start) = rest.find("<skill") {
        let after = &rest[start..];
        let Some(open_end) = after.find('>') else { break };
        let attrs = &after[..open_end];
        let Some(close) = after.find("</skill>") else { break };
        let body = &after[open_end + 1..close];
        let tag = |name: &str, body: &str| -> Option<String> {
            let open = format!("<{name}>");
            let close = format!("</{name}>");
            let s = body.find(&open)? + open.len();
            let e = body[s..].find(&close)? + s;
            Some(body[s..e].trim().to_string())
        };
        let attr = |key: &str, attrs: &str| -> Option<String> {
            let key = format!("{key}=\"");
            let s = attrs.find(&key)? + key.len();
            let e = attrs[s..].find('"')? + s;
            Some(attrs[s..e].to_string())
        };
        let name = tag("name", body).or_else(|| attr("name", attrs));
        if let Some(name) = name {
            let location = tag("location", body).or_else(|| attr("location", attrs)).unwrap_or_default();
            out.push(SkillRef { name, location });
        }
        rest = &after[close + "</skill>".len()..];
    }
    out
}

/// 完整提取。`bytes` 是整个文件。
///
/// 第一行是 header，它不是树节点（没有任何行的 parentId 指向它），单独处理。
pub fn extract(bytes: &[u8]) -> SessionExtract {
    let spans = split_lines(bytes);
    let nodes: Vec<Node<'_>> = spans
        .iter()
        .skip(1)
        .map(|span| {
            let line = &bytes[span.start as usize..span.end as usize];
            let (id, parent_id) = id_and_parent(line);
            Node { index: 0, id, parent_id, kind: classify(line) }
        })
        .collect();
    let on_branch: HashSet<usize> = mainline(&nodes).into_iter().collect();

    let mut out = SessionExtract {
        id: String::new(),
        cwd: String::new(),
        parent_session: None,
        pi_version: None,
        first_message_at: None,
        last_message_at: None,
        prompts: Vec::new(),
        replies: Vec::new(),
        reply_turns: Vec::new(),
        skills_listed: Vec::new(),
        skills_read: Vec::new(),
        llm: LlmStats { requests: 0, sampled: 0, unsampled: 0, avg_context_tokens: None, avg_duration_ms: None, total_tokens: 0, total_cost_usd: 0.0 },
    };
    // header
    if let Some(span) = spans.first() {
        let line = &bytes[span.start as usize..span.end as usize];
        if classify(line) == Kind::Header {
            if let Ok(h) = serde_json::from_slice::<HeaderRow>(line) {
                out.id = h.id;
                out.cwd = h.cwd;
                out.parent_session = h.parent_session;
                out.pi_version = h.version;
            }
        }
    }
    let mut listed_section: Option<String> = None;
    let mut ctx_sum = 0.0;
    let mut dur_sum = 0.0;
    let mut read_set: HashSet<String> = HashSet::new();
    let mut read_order: Vec<String> = Vec::new();

    let mut parse_typed = |line: &[u8], kind: Kind, out: &mut SessionExtract| {
        match kind {
            Kind::User => {
                if let Ok(row) = serde_json::from_slice::<UserRow>(line) {
                    note_time(out, line, row.timestamp);
                    let text = match row.message.and_then(|m| m.content) {
                        Some(Content::Text(s)) => s.to_string(),
                        Some(Content::Blocks(blocks)) => {
                            blocks.iter().filter(|b| b.kind == "text").filter_map(|b| b.text.as_deref()).collect::<Vec<_>>().join("")
                        }
                        None => String::new(),
                    };
                    out.prompts.push(text);
                }
            }
            Kind::Assistant => {
                if let Ok(row) = serde_json::from_slice::<AssistantRow>(line) {
                    note_time(out, line, row.timestamp);
                    let Some(m) = row.message else { return };
                    let mut text = String::new();
                    if let Some(blocks) = m.content.as_ref() {
                        for b in blocks {
                            match b.kind {
                                "text" => text.push_str(b.text.as_deref().unwrap_or("")),
                                "toolCall" => {
                                    let path = b.arguments.as_ref().and_then(|a| a.path.as_ref());
                                    if let Some(path) = path.filter(|_| b.name.as_deref() == Some("read")) {
                                        if path.ends_with("SKILL.md") && read_set.insert(path.to_string()) {
                                            read_order.push(path.to_string());
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    if !text.is_empty() {
                        out.replies.push(text);
                        out.reply_turns.push(out.prompts.len());
                    }
                    let llm = &mut out.llm;
                    llm.requests += 1;
                    if let Some(u) = m.usage {
                        if u.total_tokens > 0.0 {
                            llm.sampled += 1;
                            ctx_sum += u.input + u.cache_read + u.cache_write;
                            llm.total_tokens += u.total_tokens as u64;
                            llm.total_cost_usd += u.cost.map(|c| c.total).unwrap_or(0.0);
                        } else {
                            llm.unsampled += 1;
                        }
                    } else {
                        llm.unsampled += 1;
                    }
                    if let Some(d) = m.duration_ms {
                        dur_sum += d;
                    }
                }
            }
            Kind::System => {
                if let Ok(row) = serde_json::from_slice::<SystemRow>(line) {
                    note_time(out, line, row.timestamp);
                    if let Some(s) = row.message.and_then(|m| m.sections).and_then(|s| s.skills) {
                        listed_section = Some(s);
                    }
                }
            }
            Kind::Compaction => {
                if let Ok(row) = serde_json::from_slice::<CompactionRow>(line) {
                    if let Some(s) = row.system_message.and_then(|m| m.sections).and_then(|s| s.skills) {
                        listed_section = Some(s);
                    }
                }
            }
            _ => {}
        }
    };

    for (index, node) in nodes.iter().enumerate() {
        if !on_branch.contains(&index) {
            continue;
        }
        let span = spans[index + 1];
        let line = &bytes[span.start as usize..span.end as usize];
        if node.kind == Kind::ToolResult {
            // 口径是「所有 message 条目」，toolResult 也是。它的 timestamp 在行首固定位置，
            // 一次 memmem 就拿到，不解码整行（toolResult 占 79% 字节，正是要跳过的那部分）。
            if let Some(ms) = entry_timestamp(line).and_then(parse_iso_ms) {
                note_time_ms(&mut out, ms);
            }
            continue;
        }
        parse_typed(line, node.kind, &mut out);
    }

    if out.llm.sampled > 0 {
        out.llm.avg_context_tokens = Some(ctx_sum / out.llm.sampled as f64);
    }
    if out.llm.requests > 0 {
        out.llm.avg_duration_ms = Some(dur_sum / out.llm.requests as f64);
    }
    out.skills_listed = listed_section.map(|s| parse_listed_skills(&s)).unwrap_or_default();
    out.skills_read = read_order;
    out
}

fn note_time(out: &mut SessionExtract, line: &[u8], ts: Option<chrono::DateTime<chrono::Utc>>) {
    let ms = ts.map(|t| t.timestamp_millis()).or_else(|| entry_timestamp(line).and_then(parse_iso_ms));
    if let Some(ms) = ms {
        note_time_ms(out, ms);
    }
}

fn note_time_ms(out: &mut SessionExtract, ms: i64) {
    {
        out.first_message_at = Some(match out.first_message_at {
            Some(a) => a.min(ms),
            None => ms,
        });
        out.last_message_at = Some(match out.last_message_at {
            Some(a) => a.max(ms),
            None => ms,
        });
    }
}

/// 首尾读：只看文件头 4KB 与尾部 4KB 内的 message 行，取首末时间。不解析中间。
///
/// 尾部从最后一个换行之前往前找：最后一个换行之后是 pi 正在写的半行，忽略。
pub fn time_range(bytes: &[u8]) -> TimeRange {
    let mut range = TimeRange { first_message_at: None, last_message_at: None };
    const HEAD: usize = 4 * 1024;
    const TAIL: usize = 4 * 1024;

    // 头部：逐行直到第一个 message 行
    let head = &bytes[..bytes.len().min(HEAD)];
    let mut start = 0usize;
    while let Some(i) = memchr::memchr(b'\n', &head[start..]) {
        let line = &head[start..start + i];
        if matches!(classify(line), Kind::User | Kind::Assistant | Kind::System | Kind::ToolResult) {
            if let Some(ms) = entry_timestamp(line).and_then(parse_iso_ms) {
                range.first_message_at = Some(ms);
                break;
            }
        }
        start += i + 1;
    }
    if range.first_message_at.is_none() {
        // 4KB 内没有 message 行（长 cwd 或 system 行很大），读到 64KB
        let head = &bytes[..bytes.len().min(64 * 1024)];
        let mut start = 0usize;
        while let Some(i) = memchr::memchr(b'\n', &head[start..]) {
            let line = &head[start..start + i];
            if matches!(classify(line), Kind::User | Kind::Assistant | Kind::System | Kind::ToolResult) {
                if let Some(ms) = entry_timestamp(line).and_then(parse_iso_ms) {
                    range.first_message_at = Some(ms);
                    break;
                }
            }
            start += i + 1;
        }
    }

    // 尾部：从末尾向前，找最后一个完整行里的 message 行
    let tail_start = bytes.len().saturating_sub(TAIL);
    let tail = &bytes[tail_start..];
    let mut end = match memchr::memrchr(b'\n', tail) {
        Some(i) => i, // 最后一个完整行的结尾
        None => tail.len(),
    };
    while end > 0 {
        let line_start = memchr::memrchr(b'\n', &tail[..end]).map(|i| i + 1).unwrap_or(0);
        let line = &tail[line_start..end];
        if matches!(classify(line), Kind::User | Kind::Assistant | Kind::System | Kind::ToolResult) {
            if let Some(ms) = entry_timestamp(line).and_then(parse_iso_ms) {
                range.last_message_at = Some(ms);
                break;
            }
        }
        if line_start == 0 {
            break;
        }
        end = line_start - 1;
    }
    range
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(s: &str) -> String {
        format!("{s}\n")
    }

    fn header(id: &str) -> String {
        row(&format!(r#"{{"type":"session","version":3,"id":"{id}","timestamp":"2026-11-20T00:00:00.000Z","cwd":"/demo/alpha"}}"#))
    }

    fn user(id: &str, parent: &str, text: &str, at: &str) -> String {
        row(&format!(r#"{{"type":"message","id":"{id}","parentId":"{parent}","timestamp":"{at}","message":{{"role":"user","content":[{{"type":"text","text":"{text}"}}],"timestamp":1}}}}"#))
    }

    fn assistant(id: &str, parent: &str, body: &str, usage: &str, duration: i64, at: &str) -> String {
        row(&format!(
            r#"{{"type":"message","id":"{id}","parentId":"{parent}","timestamp":"{at}","message":{{"role":"assistant","content":[{body}],"api":"x","provider":"p","model":"m","usage":{usage},"stopReason":"stop","timestamp":2,"durationMs":{duration}}}}}"#
        ))
    }

    const FULL_USAGE: &str = r#"{"input":100,"output":20,"cacheRead":900,"cacheWrite":0,"totalTokens":1020,"cost":{"total":0.01}}"#;
    const ZERO_USAGE: &str = r#"{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":0,"cost":{"total":0}}"#;

    #[test]
    fn extracts_all_five_requirements() {
        let text_block = r#"{"type":"text","text":"答案"}"#;
        let read_call = r#"{"type":"toolCall","id":"c","name":"read","arguments":{"path":"/skills/alpha/SKILL.md"}}"#;
        let bash_call = r#"{"type":"toolCall","id":"c2","name":"bash","arguments":{"command":"cat /x/SKILL.md"}}"#;
        let file = format!(
            "{}{}{}{}{}{}{}",
            header("s1"),
            row(r#"{"type":"message","id":"sys","parentId":null,"timestamp":"2026-11-20T00:00:01.000Z","message":{"role":"system","content":"","sections":{"skills":"<skills><available_skills><skill><name>alpha</name><location>/skills/alpha/SKILL.md</location></skill></available_skills></skills>"}}}"#),
            user("u1", "sys", "第一个问题", "2026-11-20T00:00:02.000Z"),
            assistant("a1", "u1", &format!("{text_block},{read_call},{bash_call}"), FULL_USAGE, 500, "2026-11-20T00:00:03.000Z"),
            row(r#"{"type":"message","id":"t1","parentId":"a1","timestamp":"2026-11-20T00:00:04.000Z","message":{"role":"toolResult","toolName":"read","content":[{"type":"text","text":"x"}]}}"#),
            user("u2", "t1", "第二个问题", "2026-11-20T00:00:05.000Z"),
            assistant("a2", "u2", text_block, ZERO_USAGE, 300, "2026-11-20T00:00:06.000Z"),
        );
        let out = extract(file.as_bytes());
        assert_eq!(out.cwd, "/demo/alpha");
        let ms = |s: &str| chrono::DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis();
        assert_eq!(out.first_message_at, Some(ms("2026-11-20T00:00:01.000Z"))); // system 行也是 message
        assert_eq!(out.last_message_at, Some(ms("2026-11-20T00:00:06.000Z")));
        assert_eq!(out.prompts, vec!["第一个问题", "第二个问题"]);
        assert_eq!(out.replies, vec!["答案", "答案"]);
        assert_eq!(out.skills_listed, vec![SkillRef { name: "alpha".into(), location: "/skills/alpha/SKILL.md".into() }]);
        assert_eq!(out.skills_read, vec!["/skills/alpha/SKILL.md"]); // bash 的 cat 不计入
        assert_eq!(out.llm.requests, 2);
        assert_eq!(out.llm.sampled, 1);
        assert_eq!(out.llm.unsampled, 1);
        assert_eq!(out.llm.avg_context_tokens, Some(1000.0)); // 100 + 900 + 0，不含 output
        assert_eq!(out.llm.avg_duration_ms, Some(400.0));
        assert_eq!(out.llm.total_tokens, 1020);
    }

    #[test]
    fn compaction_snapshot_overrides_skills() {
        let after = "<skills><available_skills><skill><name>gamma</name><location>/g/SKILL.md</location></skill></available_skills></skills>";
        let file = format!(
            "{}{}{}{}{}",
            header("s"),
            row(r#"{"type":"message","id":"sys","parentId":null,"timestamp":"2026-11-20T00:00:00.100Z","message":{"role":"system","content":"","sections":{"skills":"<skills><available_skills><skill><name>alpha</name><location>/a/SKILL.md</location></skill></available_skills></skills>"}}}"#),
            user("u1", "sys", "q", "2026-11-20T00:00:01.000Z"),
            row(&format!(r#"{{"type":"compaction","id":"k","parentId":"u1","timestamp":"2026-11-20T00:00:02.000Z","summary":"{}","firstKeptEntryId":"u1","systemMessage":{{"role":"system","content":"","sections":{{"skills":"{after}"}}}}}}"#, "摘要".repeat(5000))),
            row(r#"{"type":"message","id":"a1","parentId":"k","timestamp":"2026-11-20T00:00:03.000Z","message":{"role":"assistant","content":[{"type":"text","text":"after"}],"timestamp":2,"durationMs":10}}"#),
        );
        let out = extract(file.as_bytes());
        assert_eq!(out.skills_listed[0].name, "gamma");
        assert_eq!(out.replies, vec!["after"]);
    }

    #[test]
    fn time_range_reads_head_and_tail_only() {
        let mut file = header("s");
        file.push_str(&user("u1", "null", "q", "2026-11-20T00:00:01.000Z"));
        for i in 0..500 {
            file.push_str(&format!(r#"{{"type":"message","id":"t{i}","parentId":"u1","timestamp":"2026-11-20T00:00:02.000Z","message":{{"role":"toolResult","content":[{{"type":"text","text":"{}"}}]}}}}"#, "x".repeat(2000)));
            file.push('\n');
        }
        file.push_str(&user("u9", "t499", "last", "2026-11-20T23:59:59.000Z"));
        let bytes = file.as_bytes();
        assert!(bytes.len() > 1_000_000);
        let ms = |s: &str| chrono::DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis();
        let range = time_range(bytes);
        assert_eq!(range.first_message_at, Some(ms("2026-11-20T00:00:01.000Z")));
        assert_eq!(range.last_message_at, Some(ms("2026-11-20T23:59:59.000Z")));
    }

    #[test]
    fn time_range_ignores_half_written_tail() {
        let mut file = header("s");
        file.push_str(&user("u1", "null", "q", "2026-11-20T00:00:01.000Z"));
        file.push_str(r#"{"type":"message","id":"u2","parentId":"u1","timestamp":"2026-11-20T00:00:02.000Z","message":{"role":"user","con"#);
        let range = time_range(file.as_bytes());
        let ms = |s: &str| chrono::DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis();
        assert_eq!(range.last_message_at, Some(ms("2026-11-20T00:00:01.000Z")));
    }

    #[test]
    fn bad_lines_are_skipped() {
        let file = format!("{}{{not json}}\n{}{}", header("s"), user("u1", "null", "q", "2026-11-20T00:00:01.000Z"), assistant("a1", "u1", r#"{"type":"text","text":"ok"}"#, FULL_USAGE, 10, "2026-11-20T00:00:02.000Z"));
        let out = extract(file.as_bytes());
        assert_eq!(out.replies, vec!["ok"]);
    }
}
