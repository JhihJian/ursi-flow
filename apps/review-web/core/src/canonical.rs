//! 多 Agent 通用会话中间模型（Canonical Session IR）。
//!
//! 对齐 Agent 本质（身份与谱系、时间与体量、模型遥测、按轮次对齐的问答正文），
//! 不与单一 Agent（如 pi 的 `piVersion` / `sections.skills`）绑定。

use crate::extract::SessionExtract;

/// 按轮次对齐的问答单元：一个可选的用户提问 + 零到多条模型文本回复。
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QaTurn {
    pub prompt: Option<String>,
    pub replies: Vec<String>,
}

/// 通用模型遥测统计。无采样或 Agent 未记录的指标显式为 `None`。
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmTelemetry {
    pub requests: u64,
    pub sampled: u64,
    pub avg_context_tokens: Option<f64>,
    pub total_tokens: Option<u64>,
    pub avg_duration_ms: Option<f64>,
    pub total_cost_usd: Option<f64>,
}

/// 跨 Agent 统一的会话提取结果。
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalExtract {
    pub id: String,
    pub agent: String,
    pub workspace: String,
    pub parent_id: Option<String>,
    pub title: Option<String>,
    pub started_at: Option<i64>,
    pub last_activity_at: Option<i64>,
    pub turns: Vec<QaTurn>,
    pub llm: LlmTelemetry,
}

/// 将本地裸路径规范为位置契约 URI；已是 URI 的原样保留。
pub fn to_workspace_uri(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "(unknown)".to_string();
    }
    if trimmed.contains("://") {
        return trimmed.to_string();
    }
    if trimmed.starts_with('/') {
        return format!("file://{trimmed}");
    }
    trimmed.to_string()
}

/// 从 `pi` 的 `parentSession`（可能是路径 `<dir>/<ts>_<uuid>.jsonl` 或裸 id）提取父会话 id。
pub fn extract_pi_parent_id(parent_session: &str) -> String {
    let file = parent_session.rsplit('/').next().unwrap_or(parent_session);
    let stem = file.strip_suffix(".jsonl").unwrap_or(file);
    match stem.split_once('_') {
        Some((_, id)) if !id.is_empty() => id.to_string(),
        _ => stem.to_string(),
    }
}

/// 将 `pi` 原生提取结果投影为通用中间模型（按轮次对齐回复）。
pub fn pi_to_canonical(e: SessionExtract, title: Option<String>) -> CanonicalExtract {
    let has_usage = e.llm.sampled > 0;
    let mut pre_replies = Vec::new();
    let mut turns: Vec<QaTurn> = e
        .prompts
        .into_iter()
        .map(|p| QaTurn { prompt: Some(p), replies: Vec::new() })
        .collect();

    for (idx, reply) in e.replies.into_iter().enumerate() {
        let turn_no = e.reply_turns.get(idx).copied().unwrap_or(0);
        if turn_no == 0 || turn_no > turns.len() {
            pre_replies.push(reply);
        } else {
            turns[turn_no - 1].replies.push(reply);
        }
    }
    if !pre_replies.is_empty() {
        turns.insert(0, QaTurn { prompt: None, replies: pre_replies });
    }

    CanonicalExtract {
        id: e.id,
        agent: "pi".to_string(),
        workspace: to_workspace_uri(&e.cwd),
        parent_id: e.parent_session.as_deref().map(extract_pi_parent_id),
        title,
        started_at: e.first_message_at,
        last_activity_at: e.last_message_at,
        turns,
        llm: LlmTelemetry {
            requests: e.llm.requests,
            sampled: e.llm.sampled,
            avg_context_tokens: e.llm.avg_context_tokens,
            total_tokens: if has_usage { Some(e.llm.total_tokens) } else { None },
            avg_duration_ms: e.llm.avg_duration_ms,
            total_cost_usd: if has_usage { Some(e.llm.total_cost_usd) } else { None },
        },
    }
}
