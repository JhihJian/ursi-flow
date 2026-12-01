//! Agy（Antigravity CLI）会话轨迹 `transcript.jsonl` 的零 IO 纯函数解析层。
//!
//! - `head_created_at_agy`：从文件头 4KB 提取首条 step 的 `created_at`（epoch ms）。
//! - `extract_agy`：单次线性扫描，跳过大体积 `GENERIC` 行正文解码，提取问答与通用遥测。
//! - `index_agy`：构建与 `pi` 同构的 `TrajectoryIndex`，供 `tail_slice` 尾端优先分页。

use std::borrow::Cow;

use serde::Deserialize;

use crate::canonical::{to_workspace_uri, CanonicalExtract, LlmTelemetry, QaTurn};
use crate::lines::split_lines;
use crate::trajectory::{LineIndex, LineKind, TrajectoryIndex, TurnIndex};

/// 来自 `conversation_summaries.db` 的会话元数据。
#[derive(Clone, Debug)]
pub struct AgyMeta {
    pub id: String,
    pub workspace_uris: Vec<String>,
    pub parent_id: Option<String>,
    pub title: Option<String>,
    pub fallback_created_at: Option<i64>,
    pub fallback_modified_at: Option<i64>,
}

#[derive(Deserialize)]
struct AgyHeaderProbe<'a> {
    #[serde(rename = "type", borrow, default)]
    kind: Option<Cow<'a, str>>,
    #[serde(default)]
    created_at: Option<chrono::DateTime<chrono::Utc>>,
}

#[derive(Deserialize)]
struct AgyUserRow<'a> {
    #[serde(borrow, default)]
    content: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
struct AgyPlannerRow<'a> {
    #[serde(borrow, default)]
    content: Option<Cow<'a, str>>,
    #[serde(default)]
    input_tokens: f64,
    #[serde(default)]
    output_tokens: f64,
    #[serde(default)]
    cache_read_tokens: f64,
}

/// 剥离 `USER_INPUT.content` 中的 `<USER_REQUEST>...</USER_REQUEST>` 包装标签。
pub fn strip_user_request_wrapper(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(start) = trimmed.find("<USER_REQUEST>") {
        let after = &trimmed[start + "<USER_REQUEST>".len()..];
        if let Some(end) = after.rfind("</USER_REQUEST>") {
            return after[..end].trim().to_string();
        }
        return after.trim().to_string();
    }
    trimmed.to_string()
}

/// 从 `transcript.jsonl` 头部窗口提取首条有效 step 的 `created_at`（epoch ms）。
pub fn head_created_at_agy(head_bytes: &[u8]) -> Option<i64> {
    for span in split_lines(head_bytes) {
        let line = &head_bytes[span.start as usize..span.end as usize];
        if let Ok(probe) = serde_json::from_slice::<AgyHeaderProbe>(line) {
            if let Some(dt) = probe.created_at {
                return Some(dt.timestamp_millis());
            }
        }
    }
    None
}

fn pick_workspace(uris: &[String]) -> String {
    uris.first()
        .map(|u| to_workspace_uri(u))
        .unwrap_or_else(|| "(unknown)".to_string())
}

/// 从完整的 `transcript.jsonl` 字节切片提取通用会话摘要与按轮次对齐的正文。
pub fn extract_agy(bytes: &[u8], meta: &AgyMeta) -> CanonicalExtract {
    let mut turns: Vec<QaTurn> = Vec::new();
    let mut first_at: Option<i64> = None;
    let mut last_at: Option<i64> = None;

    let mut requests: u64 = 0;
    let mut sampled: u64 = 0;
    let mut ctx_sum: f64 = 0.0;
    let mut total_tokens_sum: f64 = 0.0;

    for span in split_lines(bytes) {
        let line = &bytes[span.start as usize..span.end as usize];
        let Ok(probe) = serde_json::from_slice::<AgyHeaderProbe>(line) else {
            continue;
        };
        if let Some(dt) = probe.created_at {
            let ms = dt.timestamp_millis();
            first_at = Some(first_at.map_or(ms, |cur| cur.min(ms)));
            last_at = Some(last_at.map_or(ms, |cur| cur.max(ms)));
        }
        match probe.kind.as_deref() {
            Some("USER_INPUT") => {
                if let Ok(row) = serde_json::from_slice::<AgyUserRow>(line) {
                    if let Some(content) = row.content {
                        let cleaned = strip_user_request_wrapper(&content);
                        if !cleaned.is_empty() {
                            turns.push(QaTurn { prompt: Some(cleaned), replies: Vec::new() });
                        }
                    }
                }
            }
            Some("PLANNER_RESPONSE") => {
                requests += 1;
                if let Ok(row) = serde_json::from_slice::<AgyPlannerRow>(line) {
                    if let Some(content) = row.content {
                        let trimmed = content.trim();
                        if !trimmed.is_empty() {
                            if turns.is_empty() {
                                turns.push(QaTurn { prompt: None, replies: Vec::new() });
                            }
                            turns.last_mut().unwrap().replies.push(trimmed.to_string());
                        }
                    }
                    let total = row.input_tokens + row.output_tokens + row.cache_read_tokens;
                    if total > 0.0 {
                        sampled += 1;
                        ctx_sum += row.input_tokens + row.cache_read_tokens;
                        total_tokens_sum += total;
                    }
                }
            }
            // GENERIC / SYSTEM_MESSAGE / ERROR_MESSAGE 跳过正文反序列化，保持高性能。
            _ => {}
        }
    }

    let avg_context_tokens = if sampled > 0 { Some(ctx_sum / sampled as f64) } else { None };
    let total_tokens = if sampled > 0 { Some(total_tokens_sum.round() as u64) } else { None };

    CanonicalExtract {
        id: meta.id.clone(),
        agent: "agy".to_string(),
        workspace: pick_workspace(&meta.workspace_uris),
        parent_id: meta.parent_id.clone().filter(|p| !p.is_empty()),
        title: meta.title.clone().filter(|t| !t.trim().is_empty()),
        started_at: first_at.or(meta.fallback_created_at),
        last_activity_at: last_at.or(meta.fallback_modified_at),
        turns,
        llm: LlmTelemetry {
            requests,
            sampled,
            avg_context_tokens,
            total_tokens,
            avg_duration_ms: None,
            total_cost_usd: None,
        },
    }
}

/// 为 `agy` 的 `transcript.jsonl` 建立与 `pi` 同构的轨迹字节索引（线性结构，全部 `on_branch = true`）。
pub fn index_agy(bytes: &[u8]) -> Option<TrajectoryIndex> {
    if bytes.is_empty() {
        return None;
    }
    let spans = split_lines(bytes);
    if spans.is_empty() {
        return None;
    }

    let mut lines = Vec::with_capacity(spans.len());
    let mut turns: Vec<TurnIndex> = Vec::new();
    let mut cur_turn: u32 = 0;

    for (idx, span) in spans.iter().enumerate() {
        let idx_u32 = idx as u32;
        let raw = &bytes[span.start as usize..span.end as usize];
        let probe = serde_json::from_slice::<AgyHeaderProbe>(raw).ok();
        let at = probe.as_ref().and_then(|p| p.created_at.map(|d| d.timestamp_millis()));
        let kind = match probe.as_ref().and_then(|p| p.kind.as_deref()) {
            Some("USER_INPUT") => LineKind::User,
            Some("PLANNER_RESPONSE") => LineKind::Assistant,
            Some("GENERIC") => LineKind::ToolResult,
            Some("SYSTEM_MESSAGE") => LineKind::System,
            _ => LineKind::Other,
        };

        if kind == LineKind::User {
            if let Some(prev) = turns.last_mut() {
                prev.last_line = idx_u32.saturating_sub(1);
                prev.end = lines.last().map_or(span.start, |l: &LineIndex| l.end);
            }
            cur_turn = (turns.len() + 1) as u32;
            turns.push(TurnIndex {
                turn: cur_turn,
                first_line: idx_u32,
                last_line: idx_u32,
                start: span.start,
                end: span.end,
                id: None,
                at,
            });
        }

        lines.push(LineIndex {
            line: idx_u32,
            start: span.start,
            end: span.end,
            kind,
            on_branch: true,
            turn: cur_turn,
            at,
        });
    }

    if let Some(last) = turns.last_mut() {
        last.last_line = lines.len().saturating_sub(1) as u32;
        last.end = lines.last().map_or(last.end, |l| l.end);
    }

    Some(TrajectoryIndex {
        len: bytes.len() as u64,
        lines,
        turns,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_agy_transcript_and_skips_generic_body() {
        let data = concat!(
            r#"{"type":"USER_INPUT","step_index":0,"created_at":"2026-12-01T02:00:00Z","content":"<USER_REQUEST>\nHello Agy\n</USER_REQUEST>"}"#,
            "\n",
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-12-01T02:00:05Z","content":"Hi there","input_tokens":100,"output_tokens":20,"cache_read_tokens":50}"#,
            "\n",
            r#"{"type":"GENERIC","step_index":2,"created_at":"2026-12-01T02:00:06Z","content":"huge output"}"#,
            "\n",
        );
        let meta = AgyMeta {
            id: "conv-1".into(),
            workspace_uris: vec!["file:///data/dev/ursi-flow".into()],
            parent_id: Some("parent-0".into()),
            title: Some("Test".into()),
            fallback_created_at: None,
            fallback_modified_at: None,
        };
        let out = extract_agy(data.as_bytes(), &meta);
        assert_eq!(out.agent, "agy");
        assert_eq!(out.workspace, "file:///data/dev/ursi-flow");
        assert_eq!(out.parent_id.as_deref(), Some("parent-0"));
        assert_eq!(out.turns.len(), 1);
        assert_eq!(out.turns[0].prompt.as_deref(), Some("Hello Agy"));
        assert_eq!(out.turns[0].replies, vec!["Hi there"]);
        assert_eq!(out.llm.requests, 1);
        assert_eq!(out.llm.sampled, 1);
        assert_eq!(out.llm.avg_context_tokens, Some(150.0));
        assert_eq!(out.llm.total_tokens, Some(170));
        assert_eq!(out.llm.avg_duration_ms, None);
        assert_eq!(out.llm.total_cost_usd, None);
    }

    #[test]
    fn indexes_agy_turns_on_user_input() {
        let data = concat!(
            r#"{"type":"SYSTEM_MESSAGE","created_at":"2026-12-01T02:00:00Z","content":"sys"}"#,
            "\n",
            r#"{"type":"USER_INPUT","created_at":"2026-12-01T02:00:01Z","content":"q1"}"#,
            "\n",
            r#"{"type":"PLANNER_RESPONSE","created_at":"2026-12-01T02:00:02Z","content":"a1"}"#,
            "\n",
            r#"{"type":"USER_INPUT","created_at":"2026-12-01T02:00:03Z","content":"q2"}"#,
            "\n",
        );
        let idx = index_agy(data.as_bytes()).unwrap();
        assert_eq!(idx.lines.len(), 4);
        assert_eq!(idx.turns.len(), 2);
        assert_eq!(idx.turns[0].first_line, 1);
        assert_eq!(idx.turns[0].last_line, 2);
        assert_eq!(idx.turns[1].first_line, 3);
        assert_eq!(idx.turns[1].last_line, 3);
    }
}
