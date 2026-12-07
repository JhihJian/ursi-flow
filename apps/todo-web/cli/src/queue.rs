use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::path::Path;
use uuid::Uuid;

use crate::remote::create_done_task_remote;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueuedTask {
    pub id: String,
    pub created_at: DateTime<Utc>,
    pub device: String,
    pub project_path: String,
    pub project_uri: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    pub title: String,
    pub record: String,
    pub result: String,
    #[serde(default)]
    pub attempts: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

impl QueuedTask {
    pub fn new(
        device: String,
        project_path: String,
        project_uri: String,
        project_name: Option<String>,
        title: String,
        record: String,
        result: String,
        last_error: Option<String>,
    ) -> Self {
        let hex = Uuid::now_v7().simple().to_string();
        Self {
            id: hex[24..].to_string(),
            created_at: Utc::now(),
            device,
            project_path,
            project_uri,
            project_name,
            title,
            record,
            result,
            attempts: 0,
            last_error,
        }
    }
}

pub fn load_queue(queue_path: &Path) -> Result<Vec<QueuedTask>> {
    if !queue_path.exists() {
        return Ok(Vec::new());
    }
    let content = std::fs::read_to_string(queue_path)
        .with_context(|| format!("Failed to read queue file {}", queue_path.display()))?;
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let items: Vec<QueuedTask> = serde_json::from_str(trimmed)
        .with_context(|| format!("Failed to parse queue file {}", queue_path.display()))?;
    Ok(items)
}

pub fn save_queue(queue_path: &Path, items: &[QueuedTask]) -> Result<()> {
    if let Some(parent) = queue_path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("Failed to create queue directory {}", parent.display()))?;
    }
    let json = serde_json::to_string_pretty(items)?;
    let tmp_path = queue_path.with_extension(format!("json.tmp.{}", std::process::id()));
    std::fs::write(&tmp_path, json)
        .with_context(|| format!("Failed to write temp queue file {}", tmp_path.display()))?;
    std::fs::rename(&tmp_path, queue_path)
        .with_context(|| format!("Failed to replace queue file {}", queue_path.display()))?;
    Ok(())
}

pub fn enqueue(queue_path: &Path, item: QueuedTask) -> Result<usize> {
    let mut items = load_queue(queue_path)?;
    items.push(item);
    let len = items.len();
    save_queue(queue_path, &items)?;
    Ok(len)
}

#[derive(Debug)]
pub struct PushSummary {
    pub pushed: usize,
    pub remaining: usize,
    pub last_error: Option<String>,
}

pub async fn push_queue(
    queue_path: &Path,
    api_url: &str,
    home: Option<&str>,
) -> Result<PushSummary> {
    let items = load_queue(queue_path)?;
    if items.is_empty() {
        return Ok(PushSummary {
            pushed: 0,
            remaining: 0,
            last_error: None,
        });
    }

    let mut remaining = Vec::new();
    let mut pushed = 0usize;
    let mut last_error = None;
    let mut aborted = false;

    for mut item in items {
        if aborted {
            remaining.push(item);
            continue;
        }
        match create_done_task_remote(
            api_url,
            item.project_name.as_deref(),
            &item.project_uri,
            &item.title,
            &item.record,
            &item.result,
            home,
            None,
            None,
        )
        .await
        {
            Ok(_) => {
                pushed += 1;
            }
            Err(err) => {
                let msg = err.to_string();
                item.attempts += 1;
                item.last_error = Some(msg.clone());
                last_error = Some(msg);
                remaining.push(item);
                aborted = true;
            }
        }
    }

    save_queue(queue_path, &remaining)?;

    Ok(PushSummary {
        pushed,
        remaining: remaining.len(),
        last_error,
    })
}
