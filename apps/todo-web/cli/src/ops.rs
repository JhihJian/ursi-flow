use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use todo_core::{Priority, Project, Status, Task};

#[derive(Debug, Default, Clone)]
pub struct TaskFilter {
    pub project: Option<String>,
    pub status: Option<Status>,
    pub period: Option<String>,
}

/// 三态更新字段：`None` 不修改，`Some(None)` 清空，`Some(Some(v))` 设为新值。
#[derive(Debug, Default, Clone)]
pub struct TaskUpdate {
    pub title: Option<String>,
    pub status: Option<Status>,
    pub priority: Option<Priority>,
    pub project_id: Option<Option<String>>,
    pub parent_id: Option<Option<String>>,
    pub pre_id: Option<Option<String>>,
    pub log: Option<Option<String>>,
    pub result: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelationRedirect {
    pub task_id: String,
    pub parent_id: Option<Option<String>>,
    pub pre_id: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MergePlan {
    pub target_id: String,
    pub source_ids: Vec<String>,
    pub title: String,
    pub log: Option<String>,
    pub result: Option<String>,
    pub target_pre_id: Option<Option<String>>,
    pub redirects: Vec<RelationRedirect>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MergeOutcome {
    pub dry_run: bool,
    pub plan: MergePlan,
}

/// 解析 CLI 的可清空字符串参数：`"none"`（不区分大小写）或空字符串视为清空 (`None`)。
pub fn parse_clearable(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// 解析项目过滤参数：优先匹配项目 ID，其次按名称精确匹配。
pub fn resolve_project_filter(projects: &[Project], query: &str) -> Option<String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(p) = projects.iter().find(|p| p.id == trimmed) {
        return Some(p.id.clone());
    }
    if let Some(p) = projects.iter().find(|p| p.name == trimmed) {
        return Some(p.id.clone());
    }
    Some(trimmed.to_string())
}

fn format_task_log_entry(task: &Task) -> String {
    let mut out = format!("### [{}] {}", task.id, task.title.trim());
    if let Some(log) = &task.log {
        let trimmed = log.trim();
        if !trimmed.is_empty() {
            out.push('\n');
            out.push_str(trimmed);
        }
    }
    out
}

fn format_task_result_entry(task: &Task) -> String {
    match &task.result {
        Some(res) if !res.trim().is_empty() => res.trim().to_string(),
        _ => format!("- {}", task.title.trim()),
    }
}

/// 构建多任务合并计划：聚合标题、过程记录、结果，并计算需要重定向的 `parent_id`/`pre_id` 关系。
pub fn build_merge_plan(
    target_id: &str,
    source_ids: &[String],
    all_tasks: &[Task],
    title_override: Option<String>,
    log_override: Option<String>,
    result_override: Option<String>,
) -> Result<MergePlan> {
    if source_ids.is_empty() {
        bail!("At least one source task ID is required for merge");
    }

    let mut seen = HashSet::new();
    let mut dedup_sources = Vec::with_capacity(source_ids.len());
    for id in source_ids {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            bail!("Source task ID cannot be empty");
        }
        if trimmed == target_id {
            bail!("Target task '{target_id}' cannot also be in source task IDs");
        }
        if !seen.insert(trimmed.to_string()) {
            bail!("Duplicate source task ID: {trimmed}");
        }
        dedup_sources.push(trimmed.to_string());
    }

    let task_map: HashMap<&str, &Task> = all_tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let target = task_map
        .get(target_id)
        .copied()
        .ok_or_else(|| anyhow::anyhow!("Target task not found: {target_id}"))?;

    let mut sources = Vec::with_capacity(dedup_sources.len());
    for sid in &dedup_sources {
        let task = task_map
            .get(sid.as_str())
            .copied()
            .ok_or_else(|| anyhow::anyhow!("Source task not found: {sid}"))?;
        sources.push(task);
    }

    let title = match title_override {
        Some(t) => {
            let trimmed = t.trim().to_string();
            if trimmed.is_empty() {
                bail!("Task title cannot be empty");
            }
            trimmed
        }
        None => target.title.clone(),
    };

    let merged_log = match log_override {
        Some(l) => {
            let trimmed = l.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        }
        None => {
            let mut parts = Vec::with_capacity(1 + sources.len());
            parts.push(format_task_log_entry(target));
            for src in &sources {
                parts.push(format_task_log_entry(src));
            }
            Some(parts.join("\n\n"))
        }
    };

    let merged_result = match result_override {
        Some(r) => {
            let trimmed = r.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        }
        None => {
            let mut parts = Vec::with_capacity(1 + sources.len());
            parts.push(format_task_result_entry(target));
            for src in &sources {
                parts.push(format_task_result_entry(src));
            }
            Some(parts.join("\n\n"))
        }
    };

    // 若目标任务的 pre_id 指向被合并的源任务，沿链表向前寻找不在源集合中的前置任务，避免断链或自环。
    let mut target_pre_id = None;
    if let Some(mut cur_pre) = target.pre_id.clone() {
        if seen.contains(&cur_pre) {
            let mut visited = HashSet::new();
            visited.insert(target_id.to_string());
            let mut resolved = None;
            while let Some(prev_task) = task_map.get(cur_pre.as_str()) {
                if !visited.insert(cur_pre.clone()) {
                    break;
                }
                if !seen.contains(&cur_pre) && cur_pre != target_id {
                    resolved = Some(cur_pre);
                    break;
                }
                match &prev_task.pre_id {
                    Some(next) => cur_pre = next.clone(),
                    None => break,
                }
            }
            target_pre_id = Some(resolved);
        }
    }

    let mut redirects = Vec::new();
    for task in all_tasks {
        if seen.contains(&task.id) || task.id == target_id {
            continue;
        }
        let parent_hit = task
            .parent_id
            .as_ref()
            .is_some_and(|pid| seen.contains(pid));
        let pre_hit = task
            .pre_id
            .as_ref()
            .is_some_and(|pid| seen.contains(pid));

        if parent_hit || pre_hit {
            redirects.push(RelationRedirect {
                task_id: task.id.clone(),
                parent_id: parent_hit.then(|| Some(target_id.to_string())),
                pre_id: pre_hit.then(|| Some(target_id.to_string())),
            });
        }
    }

    // 若目标任务自身的 parent_id 指向某个源任务，清空以防止自环。
    if target
        .parent_id
        .as_ref()
        .is_some_and(|pid| seen.contains(pid))
    {
        redirects.push(RelationRedirect {
            task_id: target.id.clone(),
            parent_id: Some(None),
            pre_id: None,
        });
    }

    Ok(MergePlan {
        target_id: target_id.to_string(),
        source_ids: dedup_sources,
        title,
        log: merged_log,
        result: merged_result,
        target_pre_id,
        redirects,
    })
}

#[derive(Debug, Deserialize)]
pub struct SubmitPayload {
    pub ops: Vec<SubmitOp>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum SubmitOp {
    Create {
        #[serde(rename = "tempId")]
        temp_id: Option<String>,
        title: String,
        status: Option<String>,
        priority: Option<String>,
        project: Option<String>,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        #[serde(rename = "preId")]
        pre_id: Option<String>,
        record: Option<String>,
        log: Option<String>,
        result: Option<String>,
    },
    Update {
        id: String,
        title: Option<String>,
        status: Option<String>,
        priority: Option<String>,
        project: Option<Option<String>>,
        #[serde(default, rename = "parentId", deserialize_with = "deserialize_double_option")]
        parent_id: Option<Option<String>>,
        #[serde(default, rename = "preId", deserialize_with = "deserialize_double_option")]
        pre_id: Option<Option<String>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        record: Option<Option<String>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        log: Option<Option<String>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        result: Option<Option<String>>,
    },
    Merge {
        into: String,
        sources: Vec<String>,
        title: Option<String>,
        record: Option<String>,
        log: Option<String>,
        result: Option<String>,
    },
    Rm {
        ids: Vec<String>,
    },
}

fn deserialize_double_option<'de, D, T>(
    deserializer: D,
) -> std::result::Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitOutcome {
    pub dry_run: bool,
    pub assigned_ids: HashMap<String, String>,
    pub operations_applied: usize,
}

pub fn resolve_temp_id(raw: &str, temp_map: &HashMap<String, String>) -> Result<String> {
    if raw.starts_with('$') {
        temp_map
            .get(raw)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("Unknown tempId reference: {raw}"))
    } else {
        Ok(raw.to_string())
    }
}

pub fn resolve_opt_temp_id(
    opt: &Option<Option<String>>,
    temp_map: &HashMap<String, String>,
) -> Result<Option<Option<String>>> {
    match opt {
        None => Ok(None),
        Some(None) => Ok(Some(None)),
        Some(Some(raw)) => match parse_clearable(raw) {
            None => Ok(Some(None)),
            Some(v) => Ok(Some(Some(resolve_temp_id(&v, temp_map)?))),
        },
    }
}

/// 校验全库任务的 `parent_id` 与 `pre_id` 不存在环路。
pub fn validate_no_cycles(tasks: &[Task]) -> Result<()> {
    let by_id: HashMap<&str, &Task> = tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    for start in tasks {
        // Check parent_id chain
        let mut seen = HashSet::new();
        let mut cur = start.parent_id.as_deref();
        seen.insert(start.id.as_str());
        while let Some(next_id) = cur {
            if !seen.insert(next_id) {
                bail!("Cycle detected in parent_id chain involving task '{next_id}'");
            }
            cur = by_id.get(next_id).and_then(|t| t.parent_id.as_deref());
        }

        // Check pre_id chain
        let mut seen_pre = HashSet::new();
        let mut cur_pre = start.pre_id.as_deref();
        seen_pre.insert(start.id.as_str());
        while let Some(next_id) = cur_pre {
            if !seen_pre.insert(next_id) {
                bail!("Cycle detected in pre_id chain involving task '{next_id}'");
            }
            cur_pre = by_id.get(next_id).and_then(|t| t.pre_id.as_deref());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_task(id: &str, title: &str) -> Task {
        Task::new(id.to_string(), title)
    }

    #[test]
    fn merge_plan_aggregates_and_redirects_relations() {
        let mut t1 = make_task("t1", "实现按钮");
        t1.log = Some("加了点击事件".to_string());

        let mut t2 = make_task("t2", "补样式");
        t2.pre_id = Some("t1".to_string());
        t2.result = Some("样式已完成".to_string());

        let mut t3 = make_task("t3", "后续联调");
        t3.pre_id = Some("t2".to_string());

        let mut child = make_task("t4", "子任务");
        child.parent_id = Some("t2".to_string());

        let plan = build_merge_plan(
            "t1",
            &["t2".to_string()],
            &[t1, t2, t3, child],
            Some("完成页面交互".to_string()),
            None,
            None,
        )
        .unwrap();

        assert_eq!(plan.title, "完成页面交互");
        assert!(plan.log.as_deref().unwrap().contains("[t1] 实现按钮"));
        assert!(plan.log.as_deref().unwrap().contains("[t2] 补样式"));
        assert!(plan.result.as_deref().unwrap().contains("样式已完成"));
        assert_eq!(plan.redirects.len(), 2);
        assert!(plan
            .redirects
            .iter()
            .any(|r| r.task_id == "t3" && r.pre_id == Some(Some("t1".to_string()))));
        assert!(plan
            .redirects
            .iter()
            .any(|r| r.task_id == "t4" && r.parent_id == Some(Some("t1".to_string()))));
    }
}
