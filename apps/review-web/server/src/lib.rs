//! review-web 服务端的业务层：目录遍历、内存索引、按日筛选、三个接口的纯函数实现。
//!
//! 不含 axum 路由与进程启动，那些在 `main.rs`。这样业务逻辑可以在测试与性能门禁里直接调用，
//! 不必起 HTTP 服务。提取在调用方用 `spawn_blocking` 包一层，因为 mmap 与 serde 都是同步 CPU 工作。

pub mod catalog;

use std::path::PathBuf;
use std::sync::Arc;

pub use catalog::{Catalog, RangeRead};
use serde::Serialize;

use chrono::TimeZone;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DaySummary {
    pub day: String,
    pub sessions: usize,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub cwd: String,
    pub parent_session: Option<String>,
    pub first_message_at: Option<i64>,
    pub last_message_at: Option<i64>,
    /// 首条 prompt 的一行摘录，截到 200 字符。列表靠它认出是哪个会话。
    pub first_prompt: Option<String>,
    /// `prompts` 与 `replies` 的字符总数，等于详情接口的正文规模。按字节算的话中文一个字顶三个。
    pub content_chars: usize,
    pub prompts: usize,
    pub replies: usize,
    pub llm: review_core::LlmStats,
}

/// 摘要里的首条 prompt：空白压成单个空格，按字符数截到 `MAX_FIRST_PROMPT` 个字符。
/// 截断按 `char` 边界走，避免切碎多字节字符。
const MAX_FIRST_PROMPT: usize = 200;

/// prompts 与 replies 的字符总数。提取已经建好这两个向量，这里只多扫一遍正文。
pub fn content_chars(prompts: &[String], replies: &[String]) -> usize {
    prompts.iter().chain(replies.iter()).map(|text| text.chars().count()).sum()
}

pub fn summarize_first_prompt(prompts: &[String]) -> Option<String> {
    let first = prompts.first()?;
    let flat = first.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.is_empty() {
        return None;
    }
    match flat.char_indices().nth(MAX_FIRST_PROMPT) {
        Some((cut, _)) => Some(flat[..cut].to_string()),
        None => Some(flat),
    }
}

pub fn tz_of(s: &Option<String>) -> chrono_tz::Tz {
    s.as_deref().and_then(|t| t.parse().ok()).unwrap_or(chrono_tz::Asia::Shanghai)
}

/// `[day 00:00, 次日 00:00)` 在给定 IANA 时区的 epoch 毫秒。夏令时切换日也正确。
pub fn day_bounds(day: &str, tz: chrono_tz::Tz) -> Option<(i64, i64)> {
    let date = chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").ok()?;
    let start = date.and_hms_opt(0, 0, 0)?;
    let end = (date + chrono::Duration::days(1)).and_hms_opt(0, 0, 0)?;
    let s = tz.from_local_datetime(&start).single()?;
    let e = tz.from_local_datetime(&end).single()?;
    Some((s.timestamp_millis(), e.timestamp_millis()))
}

/// `GET /api/days`：有会话活动的日期与数量。
pub fn list_days(catalog: &Catalog, tz: chrono_tz::Tz) -> std::io::Result<Vec<DaySummary>> {
    Ok(catalog.days(tz)?.into_iter().map(|(day, sessions)| DaySummary { day, sessions }).collect())
}

/// `GET /api/sessions?day=`：该日有活动的会话摘要，按最后活动时间降序。
pub fn list_sessions(catalog: &Catalog, day: &str, tz: chrono_tz::Tz) -> std::io::Result<Vec<SessionSummary>> {
    let (start, end) = day_bounds(day, tz).ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "day 要是 YYYY-MM-DD"))?;
    let paths = catalog.candidates_for_day(day, start, end)?;
    let mut out = Vec::with_capacity(paths.len());
    for p in paths {
        let e = catalog.extract(&p)?;
        let content_chars = content_chars(&e.prompts, &e.replies);
        out.push(SessionSummary {
            id: e.id.clone(),
            cwd: e.cwd,
            parent_session: e.parent_session,
            first_message_at: e.first_message_at,
            last_message_at: e.last_message_at,
            prompts: e.prompts.len(),
            replies: e.replies.len(),
            first_prompt: summarize_first_prompt(&e.prompts),
            content_chars,
            llm: e.llm,
        });
    }
    out.sort_by_key(|s| std::cmp::Reverse(s.last_message_at.unwrap_or(0)));
    Ok(out)
}

/// 单个会话的正文。`reply_count` 是提取到的回复条数：`only_user` 时 `replies` 被清空，
/// 调用方只能从这里知道原本有多少轮回复。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetail {
    #[serde(flatten)]
    pub extract: review_core::SessionExtract,
    pub reply_count: usize,
    /// 与摘要里的 `contentChars` 同一个口径，`only=user` 时也不变。
    pub content_chars: usize,
}

/// `GET /api/sessions/{id}?day=&only=user`：单个会话正文。不在该日返回 NotFound。
/// `only_user` 为真时丢掉回复正文，只留提问，省掉传输大头。
pub fn get_session(
    catalog: &Catalog,
    id: &str,
    day: &str,
    tz: chrono_tz::Tz,
    only_user: bool,
) -> std::io::Result<SessionDetail> {
    let (start, end) = day_bounds(day, tz).ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "day 要是 YYYY-MM-DD"))?;
    let _ = catalog.refresh();
    let path = catalog.find_by_id(id).ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "session_not_found"))?;
    let e = catalog.extract(&path)?;
    let in_day = matches!((e.first_message_at, e.last_message_at), (Some(f), Some(l)) if f < end && l >= start);
    if !in_day {
        return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "not in day"));
    }
    let reply_count = e.replies.len();
    let content_chars = content_chars(&e.prompts, &e.replies);
    let mut extract = e;
    if only_user {
        extract.replies.clear();
    }
    Ok(SessionDetail { extract, reply_count, content_chars })
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TrajectoryIndexResponse {
    pub session_id: String,
    pub revision: String,
    pub len: u64,
    pub lines: Vec<review_core::LineIndex>,
    pub turns: Vec<review_core::TurnIndex>,
}

/// `GET /api/sessions/{id}/trajectory/index`：轨迹索引。
pub fn trajectory_index(catalog: &Catalog, id: &str) -> std::io::Result<TrajectoryIndexResponse> {
    let (revision, idx) = catalog.trajectory_index(id)?;
    Ok(TrajectoryIndexResponse {
        session_id: id.to_string(),
        revision,
        len: idx.len,
        lines: idx.lines.clone(),
        turns: idx.turns.clone(),
    })
}

/// `GET /api/sessions/{id}/trajectory/range?start=&end=`：轨迹原始字节 `[start, end)`。
pub fn trajectory_range(catalog: &Catalog, id: &str, start: u64, end: u64) -> std::io::Result<RangeRead> {
    if end <= start {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "start 与 end 要是非负整数且 end > start",
        ));
    }
    catalog.trajectory_range(id, start, end)
}

/// 进程状态：索引与静态目录。
#[derive(Clone)]
pub struct AppState {
    pub catalog: Arc<Catalog>,
    pub static_dir: PathBuf,
}

#[cfg(test)]
mod tests {
    use super::{content_chars, get_session, list_sessions, summarize_first_prompt, Catalog};
    use chrono_tz::Asia::Shanghai;

    #[test]
    fn first_prompt_flattens_and_truncates() {
        assert_eq!(summarize_first_prompt(&[]), None);
        assert_eq!(summarize_first_prompt(&["  \n ".to_string()]), None);
        assert_eq!(
            summarize_first_prompt(&["第一行\n\n第二行\t缩进".to_string()]),
            Some("第一行 第二行 缩进".to_string())
        );
        let long = "汉".repeat(500);
        let cut = summarize_first_prompt(&[long]).unwrap();
        assert_eq!(cut.chars().count(), 200);
    }

    #[test]
    fn content_chars_counts_characters_not_bytes() {
        assert_eq!(content_chars(&[], &[]), 0);
        // 「问题一」3 个字符、9 个字节。
        assert_eq!(content_chars(&["问题一".to_string()], &["答".to_string()]), 4);
    }

    /// 一行 pi 格式的文件，用来验证摘要里的字数与 only=user。
    fn write_session(dir: &std::path::Path) -> std::path::PathBuf {
        let path = dir.join("2026-11-20T00-00-00-000Z_testid.jsonl");
        let usage = r#"{"input":10,"output":2,"cacheRead":0,"cacheWrite":0,"totalTokens":12,"cost":{"total":0.5}}"#;
        let body = [
            r#"{"type":"session","version":3,"id":"testid","timestamp":"2026-11-20T00:00:00.000Z","cwd":"/tmp/demo"}"#.to_string(),
            r#"{"type":"message","id":"u1","parentId":null,"timestamp":"2026-11-20T00:00:01.000Z","message":{"role":"user","content":[{"type":"text","text":"问题一"}]}}"#.to_string(),
            format!(r#"{{"type":"message","id":"a1","parentId":"u1","timestamp":"2026-11-20T00:00:02.000Z","message":{{"role":"assistant","content":[{{"type":"text","text":"回答一"}}],"usage":{usage},"durationMs":10}}}}"#),
            r#"{"type":"message","id":"u2","parentId":"a1","timestamp":"2026-11-20T00:00:03.000Z","message":{"role":"user","content":[{"type":"text","text":"问题二"}]}}"#.to_string(),
            format!(r#"{{"type":"message","id":"a2","parentId":"u2","timestamp":"2026-11-20T00:00:04.000Z","message":{{"role":"assistant","content":[{{"type":"text","text":"回答二"}}],"usage":{usage},"durationMs":10}}}}"#),
        ];
        std::fs::write(&path, body.join("\n") + "\n").unwrap();
        path
    }

    #[test]
    fn summary_carries_content_chars_and_only_user_drops_replies() {
        let dir = std::env::temp_dir().join(format!("review-web-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        write_session(&dir);
        let catalog = Catalog::new(&dir);

        let list = list_sessions(&catalog, "2026-11-20", Shanghai).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].first_prompt.as_deref(), Some("问题一"));
        assert_eq!(list[0].content_chars, 3 + 3 + 3 + 3);

        let full = get_session(&catalog, "testid", "2026-11-20", Shanghai, false).unwrap();
        assert_eq!(full.reply_count, 2);
        assert_eq!(full.extract.replies.len(), 2);

        assert_eq!(full.content_chars, list[0].content_chars);

        let user_only = get_session(&catalog, "testid", "2026-11-20", Shanghai, true).unwrap();
        assert_eq!(user_only.reply_count, 2);
        assert_eq!(user_only.content_chars, full.content_chars);
        assert!(user_only.extract.replies.is_empty());
        assert_eq!(user_only.extract.prompts.len(), 2);

        let idx = super::trajectory_index(&catalog, "testid").unwrap();
        assert_eq!(idx.session_id, "testid");
        assert_eq!(idx.turns.len(), 2);
        assert!(idx.len > 0);

        let super::RangeRead::Bytes { data, start, end, total } =
            super::trajectory_range(&catalog, "testid", idx.turns[1].start as u64, idx.len).unwrap()
        else {
            panic!("expected bytes");
        };
        assert_eq!(total, idx.len);
        assert_eq!(start, idx.turns[1].start as u64);
        assert_eq!(end, idx.len);
        assert!(std::str::from_utf8(&data).unwrap().contains("问题二"));

        let super::RangeRead::OutOfRange { total: oob_total } =
            super::trajectory_range(&catalog, "testid", idx.len, idx.len + 10).unwrap()
        else {
            panic!("expected out of range");
        };
        assert_eq!(oob_total, idx.len);

        std::fs::remove_dir_all(&dir).ok();
    }
}
