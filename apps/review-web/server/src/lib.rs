//! review-web 服务端的业务层：目录遍历、内存索引、按日筛选、三个接口的纯函数实现。
//!
//! 不含 axum 路由与进程启动，那些在 `main.rs`。这样业务逻辑可以在测试与性能门禁里直接调用，
//! 不必起 HTTP 服务。提取在调用方用 `spawn_blocking` 包一层，因为 mmap 与 serde 都是同步 CPU 工作。

pub mod catalog;

use std::path::PathBuf;
use std::sync::Arc;

pub use catalog::Catalog;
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
    pub prompts: usize,
    pub replies: usize,
    pub llm: review_core::LlmStats,
}

/// 摘要里的首条 prompt：空白压成单个空格，按字符数截到 `MAX_FIRST_PROMPT` 个字符。
/// 截断按 `char` 边界走，避免切碎多字节字符。
const MAX_FIRST_PROMPT: usize = 200;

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
        out.push(SessionSummary {
            id: e.id.clone(),
            cwd: e.cwd,
            parent_session: e.parent_session,
            first_message_at: e.first_message_at,
            last_message_at: e.last_message_at,
            prompts: e.prompts.len(),
            replies: e.replies.len(),
            first_prompt: summarize_first_prompt(&e.prompts),
            llm: e.llm,
        });
    }
    out.sort_by_key(|s| std::cmp::Reverse(s.last_message_at.unwrap_or(0)));
    Ok(out)
}

/// `GET /api/sessions/{id}?day=`：单个会话全文。不在该日返回 NotFound。
pub fn get_session(catalog: &Catalog, id: &str, day: &str, tz: chrono_tz::Tz) -> std::io::Result<review_core::SessionExtract> {
    let (start, end) = day_bounds(day, tz).ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "day 要是 YYYY-MM-DD"))?;
    let _ = catalog.refresh();
    let path = catalog.find_by_id(id).ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "session_not_found"))?;
    let e = catalog.extract(&path)?;
    let in_day = matches!((e.first_message_at, e.last_message_at), (Some(f), Some(l)) if f < end && l >= start);
    if !in_day {
        return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "not in day"));
    }
    Ok(e)
}

/// 进程状态：索引与静态目录。
#[derive(Clone)]
pub struct AppState {
    pub catalog: Arc<Catalog>,
    pub static_dir: PathBuf,
}

#[cfg(test)]
mod tests {
    use super::summarize_first_prompt;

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
}
