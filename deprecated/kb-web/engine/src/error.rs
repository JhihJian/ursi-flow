use std::fmt;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IssueLevel {
    Error,
    Warn,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub level: IssueLevel,
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueCounts {
    pub error: usize,
    pub warn: usize,
}

impl IssueCounts {
    pub fn from_issues(issues: &[Issue]) -> Self {
        let mut counts = Self::default();
        for issue in issues {
            match issue.level {
                IssueLevel::Error => counts.error += 1,
                IssueLevel::Warn => counts.warn += 1,
            }
        }
        counts
    }
}

#[derive(Debug, Clone)]
pub struct EngineError {
    pub code: String,
    pub message: String,
    pub issues: Vec<Issue>,
}

impl EngineError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            issues: Vec::new(),
        }
    }

    pub fn with_issues(
        code: impl Into<String>,
        message: impl Into<String>,
        issues: Vec<Issue>,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            issues,
        }
    }

    pub fn validation_failed(issues: Vec<Issue>) -> Self {
        let err_count = issues
            .iter()
            .filter(|i| i.level == IssueLevel::Error)
            .count();
        Self::with_issues(
            "E_VALIDATION_FAILED",
            format!("校验未通过，存在 {err_count} 个阻断性错误"),
            issues,
        )
    }
}

impl From<kb_core::CoreError> for EngineError {
    fn from(err: kb_core::CoreError) -> Self {
        Self::new(err.code, err.message)
    }
}

impl fmt::Display for EngineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

impl std::error::Error for EngineError {}
