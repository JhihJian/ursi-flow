use std::collections::{HashMap, HashSet};

use bm25_search::{Bm25Index, SearchDoc, SearchField};
use serde::{Deserialize, Serialize};
use ursi_id::{compare_ids, neighbors, Neighbors};

use crate::{Priority, Status, Task};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskSearchHit {
    pub id: String,
    pub title: String,
    pub status: Status,
    pub priority: Priority,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pre_id: Option<String>,
    pub score: f64,
    pub snippet: String,
    pub neighbors: Neighbors,
}

/// Searches candidate tasks with multi-field weighted BM25 and attaches O(1) ursi-id neighbors.
pub fn search_tasks(
    candidates: &[Task],
    all_existing_ids: &HashSet<String>,
    query: &str,
    limit: usize,
) -> Vec<TaskSearchHit> {
    if candidates.is_empty() || query.trim().is_empty() || limit == 0 {
        return Vec::new();
    }

    let tags_joined: Vec<String> = candidates.iter().map(|t| t.tags.join(" ")).collect();
    let snippet_sources: Vec<String> = candidates
        .iter()
        .map(|t| {
            t.result
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .or(t.log.as_deref().filter(|s| !s.trim().is_empty()))
                .unwrap_or(&t.title)
                .to_string()
        })
        .collect();

    let docs: Vec<SearchDoc<'_>> = candidates
        .iter()
        .enumerate()
        .map(|(i, task)| SearchDoc {
            id: &task.id,
            fields: vec![
                SearchField {
                    text: &task.title,
                    weight: 3.0,
                },
                SearchField {
                    text: &tags_joined[i],
                    weight: 2.0,
                },
                SearchField {
                    text: task.result.as_deref().unwrap_or(""),
                    weight: 1.5,
                },
                SearchField {
                    text: task.log.as_deref().unwrap_or(""),
                    weight: 1.0,
                },
            ],
            snippet_source: &snippet_sources[i],
            boost: 1.0,
        })
        .collect();

    let index = Bm25Index::build(&docs);
    let hits = index.search_with(query, limit, compare_ids);
    let task_map: HashMap<&str, &Task> = candidates.iter().map(|t| (t.id.as_str(), t)).collect();

    hits.into_iter()
        .filter_map(|hit| {
            let task = task_map.get(hit.id.as_str())?;
            let nb = neighbors(all_existing_ids, &task.id).unwrap_or(Neighbors {
                congeners: Vec::new(),
                adjacents: Vec::new(),
            });
            Some(TaskSearchHit {
                id: task.id.clone(),
                title: task.title.clone(),
                status: task.status.clone(),
                priority: task.priority.clone(),
                project_id: task.project_id.clone(),
                parent_id: task.parent_id.clone(),
                pre_id: task.pre_id.clone(),
                score: hit.score,
                snippet: hit.snippet,
                neighbors: nb,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_tasks_ranks_and_attaches_neighbors() {
        let mut t1 = Task::new("1", "重构工作台认证流程");
        t1.result = Some("完成登录态校验".into());

        let mut t1a = Task::new("1a", "修复认证 Token 过期");
        t1a.parent_id = Some("1".into());

        let t2 = Task::new("2", "优化构建脚本");

        let all_ids: HashSet<String> = ["1", "1a", "2"].into_iter().map(String::from).collect();
        let hits = search_tasks(&[t1, t1a, t2], &all_ids, "认证", 5);
        assert_eq!(hits.len(), 2);
        assert!(hits.iter().any(|h| h.id == "1" && h.neighbors.congeners == vec!["1a"]));
    }
}
