//! review-web 服务端的业务层：多 Agent 目录聚合、内存索引、按日筛选与通用会话接口实现。
//!
//! 不含 axum 路由与进程启动，那些在 `main.rs`。

pub mod agy;
pub mod catalog;

use std::path::PathBuf;
use std::sync::Arc;

pub use catalog::{Candidate, Catalog, RangeRead};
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
    pub agent: String,
    pub workspace: String,
    pub parent_id: Option<String>,
    pub title: Option<String>,
    pub started_at: Option<i64>,
    pub last_activity_at: Option<i64>,
    /// 首条 prompt 的一行摘录，截到 200 字符。
    pub first_prompt: Option<String>,
    /// `prompts` 与 `replies` 的字符总数，等于详情接口的正文规模。
    pub content_chars: usize,
    pub turn_count: usize,
    pub reply_count: usize,
    pub llm: review_core::LlmTelemetry,
}

const MAX_FIRST_PROMPT: usize = 200;

/// turns 中所有 prompt 与 reply 的字符总数。
pub fn content_chars(turns: &[review_core::QaTurn]) -> usize {
    turns
        .iter()
        .map(|t| {
            t.prompt.as_deref().map_or(0, |p| p.chars().count())
                + t.replies.iter().map(|r| r.chars().count()).sum::<usize>()
        })
        .sum()
}

pub fn summarize_first_prompt(turns: &[review_core::QaTurn]) -> Option<String> {
    let first = turns.iter().find_map(|t| t.prompt.as_deref())?;
    let flat = first.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.is_empty() {
        return None;
    }
    match flat.char_indices().nth(MAX_FIRST_PROMPT) {
        Some((cut, _)) => Some(flat[..cut].to_string()),
        None => Some(flat),
    }
}

pub fn turn_counts(turns: &[review_core::QaTurn]) -> (usize, usize) {
    let prompt_count = turns.iter().filter(|t| t.prompt.is_some()).count();
    let reply_count = turns.iter().map(|t| t.replies.len()).sum();
    (prompt_count, reply_count)
}

pub fn tz_of(s: &Option<String>) -> chrono_tz::Tz {
    s.as_deref().and_then(|t| t.parse().ok()).unwrap_or(chrono_tz::Asia::Shanghai)
}

/// `[day 00:00, 次日 00:00)` 在给定 IANA 时区的 epoch 毫秒。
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
    let (start, end) = day_bounds(day, tz)
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "day 要是 YYYY-MM-DD"))?;
    let candidates = catalog.candidates_for_day(day, start, end)?;
    let mut out = Vec::with_capacity(candidates.len());
    for c in candidates {
        let e = catalog.extract(&c)?;
        let content_chars = content_chars(&e.turns);
        let (turn_count, reply_count) = turn_counts(&e.turns);
        out.push(SessionSummary {
            id: e.id,
            agent: e.agent,
            workspace: e.workspace,
            parent_id: e.parent_id,
            title: e.title,
            started_at: e.started_at,
            last_activity_at: e.last_activity_at,
            first_prompt: summarize_first_prompt(&e.turns),
            content_chars,
            turn_count,
            reply_count,
            llm: e.llm,
        });
    }
    out.sort_by_key(|s| std::cmp::Reverse(s.last_activity_at.unwrap_or(0)));
    Ok(out)
}

/// 单个会话的正文。`only=user` 时 `replies` 被清空，但 `reply_count` 与 `content_chars` 不变。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetail {
    #[serde(flatten)]
    pub extract: review_core::CanonicalExtract,
    pub turn_count: usize,
    pub reply_count: usize,
    pub content_chars: usize,
}

/// `GET /api/sessions/{id}?day=&only=user`：单个会话正文。不在该日返回 NotFound。
pub fn get_session(
    catalog: &Catalog,
    id: &str,
    day: &str,
    tz: chrono_tz::Tz,
    only_user: bool,
) -> std::io::Result<SessionDetail> {
    let (start, end) = day_bounds(day, tz)
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "day 要是 YYYY-MM-DD"))?;
    let _ = catalog.refresh();
    let candidate = catalog
        .find_by_id(id)
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "session_not_found"))?;
    let e = catalog.extract(&candidate)?;
    let in_day = matches!((e.started_at, e.last_activity_at), (Some(f), Some(l)) if f < end && l >= start);
    if !in_day {
        return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "not in day"));
    }
    let (turn_count, reply_count) = turn_counts(&e.turns);
    let content_chars = content_chars(&e.turns);
    let mut extract = e;
    if only_user {
        for t in &mut extract.turns {
            t.replies.clear();
        }
    }
    Ok(SessionDetail { extract, turn_count, reply_count, content_chars })
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TrajectoryIndexResponse {
    pub session_id: String,
    pub agent: String,
    pub revision: String,
    pub len: u64,
    pub lines: Vec<review_core::LineIndex>,
    pub turns: Vec<review_core::TurnIndex>,
}

/// `GET /api/sessions/{id}/trajectory/index`：轨迹索引。
pub fn trajectory_index(catalog: &Catalog, id: &str) -> std::io::Result<TrajectoryIndexResponse> {
    let (agent, revision, idx) = catalog.trajectory_index(id)?;
    Ok(TrajectoryIndexResponse {
        session_id: id.to_string(),
        agent,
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
    use super::{content_chars, get_session, list_days, list_sessions, summarize_first_prompt, Catalog};
    use chrono_tz::Asia::Shanghai;
    use review_core::QaTurn;
    use rusqlite::Connection;

    fn q(prompt: &str, replies: &[&str]) -> QaTurn {
        QaTurn {
            prompt: Some(prompt.to_string()),
            replies: replies.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn first_prompt_flattens_and_truncates() {
        assert_eq!(summarize_first_prompt(&[]), None);
        assert_eq!(summarize_first_prompt(&[q("  \n ", &[])]), None);
        assert_eq!(
            summarize_first_prompt(&[q("第一行\n\n第二行\t缩进", &[])]),
            Some("第一行 第二行 缩进".to_string())
        );
        let long = "汉".repeat(500);
        let cut = summarize_first_prompt(&[q(&long, &[])]).unwrap();
        assert_eq!(cut.chars().count(), 200);
    }

    #[test]
    fn content_chars_counts_characters_not_bytes() {
        assert_eq!(content_chars(&[]), 0);
        assert_eq!(content_chars(&[q("问题一", &["答"])]), 4);
    }

    fn write_pi_session(dir: &std::path::Path) -> std::path::PathBuf {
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

    fn write_agy_home(agy_dir: &std::path::Path) {
        std::fs::create_dir_all(agy_dir.join("brain/agy-1/.system_generated/logs")).unwrap();
        let db = Connection::open(agy_dir.join("conversation_summaries.db")).unwrap();
        db.execute(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT,
                workspace_uris TEXT,
                last_modified_time TEXT,
                last_user_input_time TEXT,
                parent_conversation_id TEXT,
                killed INTEGER DEFAULT 0
            )",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
            (
                "agy-1",
                "Agy 测试会话",
                r#"["file:///tmp/demo"]"#,
                "2026-11-20T01:00:10Z",
                "2026-11-20T01:00:00Z",
                "",
            ),
        )
        .unwrap();
        let transcript = [
            r#"{"type":"USER_INPUT","step_index":0,"created_at":"2026-11-20T01:00:00Z","content":"<USER_REQUEST>\nAgy 提问\n</USER_REQUEST>"}"#,
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-20T01:00:10Z","content":"Agy 回复","input_tokens":50,"output_tokens":10,"cache_read_tokens":20}"#,
        ]
        .join("\n")
            + "\n";
        std::fs::write(
            agy_dir.join("brain/agy-1/.system_generated/logs/transcript.jsonl"),
            transcript,
        )
        .unwrap();
    }

    #[test]
    fn summary_carries_content_chars_and_only_user_drops_replies() {
        let dir = std::env::temp_dir().join(format!("review-web-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        write_pi_session(&dir);
        let catalog = Catalog::new(&dir);

        let list = list_sessions(&catalog, "2026-11-20", Shanghai).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].agent, "pi");
        assert_eq!(list[0].workspace, "file:///tmp/demo");
        assert_eq!(list[0].first_prompt.as_deref(), Some("问题一"));
        assert_eq!(list[0].content_chars, 3 + 3 + 3 + 3);

        let full = get_session(&catalog, "testid", "2026-11-20", Shanghai, false).unwrap();
        assert_eq!(full.reply_count, 2);
        assert_eq!(full.extract.turns.len(), 2);
        assert_eq!(full.extract.turns[0].replies, vec!["回答一"]);
        assert_eq!(full.content_chars, list[0].content_chars);

        let user_only = get_session(&catalog, "testid", "2026-11-20", Shanghai, true).unwrap();
        assert_eq!(user_only.reply_count, 2);
        assert_eq!(user_only.content_chars, full.content_chars);
        assert!(user_only.extract.turns.iter().all(|t| t.replies.is_empty()));
        assert_eq!(user_only.extract.turns.len(), 2);

        let idx = super::trajectory_index(&catalog, "testid").unwrap();
        assert_eq!(idx.session_id, "testid");
        assert_eq!(idx.agent, "pi");
        assert_eq!(idx.turns.len(), 2);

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

    #[test]
    fn multi_source_catalog_merges_pi_and_agy() {
        let root = std::env::temp_dir().join(format!("review-web-multi-{}", std::process::id()));
        let pi_dir = root.join("pi");
        let agy_dir = root.join("agy");
        std::fs::create_dir_all(&pi_dir).unwrap();
        write_pi_session(&pi_dir);
        write_agy_home(&agy_dir);

        let catalog = Catalog::with_agy(&pi_dir, Some(agy_dir));
        let days = list_days(&catalog, Shanghai).unwrap();
        assert_eq!(days.len(), 1);
        assert_eq!(days[0].day, "2026-11-20");
        assert_eq!(days[0].sessions, 2);

        let list = list_sessions(&catalog, "2026-11-20", Shanghai).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].agent, "agy");
        assert_eq!(list[0].id, "agy-1");
        assert_eq!(list[0].title.as_deref(), Some("Agy 测试会话"));
        assert_eq!(list[0].first_prompt.as_deref(), Some("Agy 提问"));
        assert_eq!(list[0].llm.total_tokens, Some(80));
        assert_eq!(list[0].llm.total_cost_usd, None);
        assert_eq!(list[1].agent, "pi");

        let detail = get_session(&catalog, "agy-1", "2026-11-20", Shanghai, false).unwrap();
        assert_eq!(detail.extract.turns.len(), 1);
        assert_eq!(detail.extract.turns[0].prompt.as_deref(), Some("Agy 提问"));
        assert_eq!(detail.extract.turns[0].replies, vec!["Agy 回复"]);

        let idx = super::trajectory_index(&catalog, "agy-1").unwrap();
        assert_eq!(idx.agent, "agy");
        assert_eq!(idx.turns.len(), 1);

        std::fs::remove_dir_all(&root).ok();
    }
}
