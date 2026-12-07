use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::str::FromStr;
use std::time::Duration;
use todo_core::{parse_id, ImplicitRelation, Neighbors, Priority, Project, Status, Task, TaskSearchHit};

use crate::ops::{
    build_merge_plan, parse_clearable, resolve_opt_temp_id, resolve_project_filter,
    resolve_temp_id, validate_no_cycles, MergeOutcome, SubmitOp, SubmitOutcome, SubmitPayload,
    TaskFilter, TaskUpdate,
};
use crate::resolver::{resolve_project_id, UNKNOWN_PROJECT_ID, UNKNOWN_PROJECT_NAME};

#[derive(Debug)]
pub enum RemoteError {
    Unreachable(String),
    ClientError(String),
}

impl fmt::Display for RemoteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RemoteError::Unreachable(msg) | RemoteError::ClientError(msg) => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for RemoteError {}

#[derive(Debug, Deserialize)]
struct ProjectsResponse {
    projects: Vec<Project>,
}

#[derive(Debug, Serialize)]
struct CreateTaskPayload<'a> {
    title: &'a str,
    status: &'a str,
    project_id: &'a str,
    log: &'a str,
    result: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pre_id: Option<&'a str>,
}

#[derive(Debug, Deserialize)]
struct CreateResponse {
    id: String,
}

#[derive(Debug, Deserialize)]
struct ApiErrorBody {
    error: Option<String>,
    code: Option<String>,
}

pub struct RemoteOutcome {
    pub task_id: String,
    pub project_id: String,
    pub project_name: String,
}

fn build_client() -> Result<reqwest::Client, RemoteError> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .connect_timeout(Duration::from_secs(5))
        .build()
        .map_err(|e| RemoteError::Unreachable(format!("Failed to build HTTP client: {e}")))
}

fn classify_reqwest_error(err: reqwest::Error) -> RemoteError {
    if let Some(status) = err.status() {
        if status.is_client_error() {
            return RemoteError::ClientError(format!("HTTP {status}: {err}"));
        }
    }
    RemoteError::Unreachable(err.to_string())
}

pub async fn create_done_task_remote(
    api_url: &str,
    project_name: Option<&str>,
    project_uri: &str,
    title: &str,
    record: &str,
    result: &str,
    home: Option<&str>,
    parent_id: Option<&str>,
    pre_id: Option<&str>,
) -> Result<RemoteOutcome, RemoteError> {
    let client = build_client()?;
    let base = api_url.trim_end_matches('/');

    let projects_url = format!("{base}/api/projects?active_only=false");
    let resp = client
        .get(&projects_url)
        .send()
        .await
        .map_err(classify_reqwest_error)?;

    if resp.status().is_server_error() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(RemoteError::Unreachable(format!(
            "GET {projects_url} returned {status}: {body}"
        )));
    }
    if resp.status().is_client_error() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(RemoteError::ClientError(format!(
            "GET {projects_url} returned {status}: {body}"
        )));
    }

    let projects_resp: ProjectsResponse = resp
        .json()
        .await
        .map_err(|e| RemoteError::Unreachable(format!("Invalid projects response: {e}")))?;

    let resolved_id =
        resolve_project_id(&projects_resp.projects, project_name, project_uri, home);
    let resolved_name = if resolved_id == UNKNOWN_PROJECT_ID {
        UNKNOWN_PROJECT_NAME.to_string()
    } else {
        projects_resp
            .projects
            .iter()
            .find(|p| p.id == resolved_id)
            .map(|p| p.name.clone())
            .unwrap_or_else(|| resolved_id.clone())
    };

    let tasks_url = format!("{base}/api/tasks");
    let payload = CreateTaskPayload {
        title,
        status: "done",
        project_id: &resolved_id,
        log: record,
        result,
        parent_id,
        pre_id,
    };

    let create_resp = client
        .post(&tasks_url)
        .json(&payload)
        .send()
        .await
        .map_err(classify_reqwest_error)?;

    let status = create_resp.status();
    if status.is_server_error() {
        let body = create_resp.text().await.unwrap_or_default();
        return Err(RemoteError::Unreachable(format!(
            "POST {tasks_url} returned {status}: {body}"
        )));
    }
    if status.is_client_error() {
        let body = create_resp.text().await.unwrap_or_default();
        let msg = serde_json::from_str::<ApiErrorBody>(&body)
            .ok()
            .and_then(|e| match (e.code, e.error) {
                (Some(c), Some(m)) => Some(format!("{c}: {m}")),
                (None, Some(m)) => Some(m),
                _ => None,
            })
            .unwrap_or(body);
        return Err(RemoteError::ClientError(format!(
            "POST {tasks_url} failed ({status}): {msg}"
        )));
    }

    let created: CreateResponse = create_resp
        .json()
        .await
        .map_err(|e| RemoteError::Unreachable(format!("Invalid create task response: {e}")))?;

    Ok(RemoteOutcome {
        task_id: created.id,
        project_id: resolved_id,
        project_name: resolved_name,
    })
}

#[derive(Debug, Deserialize)]
struct TasksResponse {
    tasks: Vec<Task>,
}

#[derive(Debug, Serialize)]
struct CreateProjectPayload<'a> {
    name: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<&'a str>,
}

#[derive(Debug, Serialize)]
struct UpdateProjectPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<Option<String>>,
}

#[derive(Debug, Serialize)]
struct UpdateTaskPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    priority: Option<Priority>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<Status>,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_id: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_id: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pre_id: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    log: Option<Option<String>>,
}

async fn send_json<T: for<'de> Deserialize<'de>>(
    req: reqwest::RequestBuilder,
    label: &str,
) -> Result<T, RemoteError> {
    let resp = req.send().await.map_err(classify_reqwest_error)?;
    let status = resp.status();
    if status.is_server_error() {
        let body = resp.text().await.unwrap_or_default();
        return Err(RemoteError::Unreachable(format!(
            "{label} returned {status}: {body}"
        )));
    }
    if status.is_client_error() {
        let body = resp.text().await.unwrap_or_default();
        let msg = serde_json::from_str::<ApiErrorBody>(&body)
            .ok()
            .and_then(|e| match (e.code, e.error) {
                (Some(c), Some(m)) => Some(format!("{c}: {m}")),
                (None, Some(m)) => Some(m),
                _ => None,
            })
            .unwrap_or(body);
        return Err(RemoteError::ClientError(format!(
            "{label} failed ({status}): {msg}"
        )));
    }
    resp.json()
        .await
        .map_err(|e| RemoteError::Unreachable(format!("Invalid response from {label}: {e}")))
}

pub async fn list_projects_remote(api_url: &str) -> Result<Vec<Project>, RemoteError> {
    let client = build_client()?;
    let base = api_url.trim_end_matches('/');
    let url = format!("{base}/api/projects?active_only=false");
    let resp: ProjectsResponse = send_json(client.get(&url), &format!("GET {url}")).await?;
    Ok(resp.projects)
}

pub async fn create_project_remote(
    api_url: &str,
    name: &str,
    path: Option<&str>,
    description: Option<&str>,
) -> Result<String, RemoteError> {
    let client = build_client()?;
    let base = api_url.trim_end_matches('/');
    let url = format!("{base}/api/projects");
    let payload = CreateProjectPayload {
        name,
        description,
        path,
    };
    let resp: CreateResponse =
        send_json(client.post(&url).json(&payload), &format!("POST {url}")).await?;
    Ok(resp.id)
}

pub async fn update_project_remote(
    api_url: &str,
    id: &str,
    name: Option<String>,
    path: Option<Option<String>>,
    description: Option<Option<String>>,
) -> Result<(), RemoteError> {
    let client = build_client()?;
    let base = api_url.trim_end_matches('/');
    let url = format!("{base}/api/projects/{id}");
    let payload = UpdateProjectPayload {
        name,
        description,
        path,
    };
    let _: serde_json::Value =
        send_json(client.put(&url).json(&payload), &format!("PUT {url}")).await?;
    Ok(())
}

pub async fn list_tasks_remote(
    api_url: &str,
    filter: &TaskFilter,
) -> Result<Vec<Task>, RemoteError> {
    let client = build_client()?;
    let base = api_url.trim_end_matches('/');

    let mut params: Vec<(&str, String)> = Vec::new();
    if let Some(proj) = &filter.project {
        let projects = list_projects_remote(api_url).await?;
        if let Some(resolved) = resolve_project_filter(&projects, proj) {
            params.push(("project", resolved));
        }
    }
    if let Some(status) = &filter.status {
        params.push(("status", status.to_string()));
    }
    if let Some(period) = &filter.period {
        params.push(("period", period.clone()));
    }

    let url = format!("{base}/api/tasks");
    let resp: TasksResponse =
        send_json(client.get(&url).query(&params), &format!("GET {url}")).await?;
    Ok(resp.tasks)
}

pub async fn get_task_remote(api_url: &str, id: &str) -> Result<Task, RemoteError> {
    let tasks = list_tasks_remote(api_url, &TaskFilter::default()).await?;
    tasks
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| RemoteError::ClientError(format!("Task not found: {id}")))
}

async fn put_task_remote(
    client: &reqwest::Client,
    base: &str,
    id: &str,
    payload: &UpdateTaskPayload,
) -> Result<(), RemoteError> {
    let url = format!("{base}/api/tasks/{id}");
    let _: serde_json::Value =
        send_json(client.put(&url).json(payload), &format!("PUT {url}")).await?;
    Ok(())
}

pub async fn update_task_remote(
    api_url: &str,
    id: &str,
    update: &TaskUpdate,
) -> Result<Task, RemoteError> {
    let client = build_client()?;
    let base = api_url.trim_end_matches('/');

    let resolved_project_id = match &update.project_id {
        Some(Some(raw)) => {
            let projects = list_projects_remote(api_url).await?;
            Some(Some(
                resolve_project_filter(&projects, raw).unwrap_or_else(|| raw.clone()),
            ))
        }
        other => other.clone(),
    };

    let payload = UpdateTaskPayload {
        title: update.title.clone(),
        priority: update.priority.clone(),
        status: update.status.clone(),
        project_id: resolved_project_id,
        parent_id: update.parent_id.clone(),
        pre_id: update.pre_id.clone(),
        result: update.result.clone(),
        log: update.log.clone(),
    };

    put_task_remote(&client, base, id, &payload).await?;
    get_task_remote(api_url, id).await
}

pub async fn delete_tasks_remote(
    api_url: &str,
    ids: &[String],
) -> Result<Vec<String>, RemoteError> {
    if ids.is_empty() {
        return Err(RemoteError::ClientError(
            "At least one task ID is required".to_string(),
        ));
    }
    let client = build_client()?;
    let base = api_url.trim_end_matches('/');
    let all_tasks = list_tasks_remote(api_url, &TaskFilter::default()).await?;
    let del_set: HashSet<&str> = ids.iter().map(String::as_str).collect();

    for id in ids {
        if !all_tasks.iter().any(|t| t.id == *id) {
            return Err(RemoteError::ClientError(format!("Task not found: {id}")));
        }
    }

    for task in &all_tasks {
        if del_set.contains(task.id.as_str()) {
            continue;
        }
        let parent_hit = task
            .parent_id
            .as_deref()
            .is_some_and(|pid| del_set.contains(pid));
        let pre_hit = task
            .pre_id
            .as_deref()
            .is_some_and(|pid| del_set.contains(pid));
        if parent_hit || pre_hit {
            let payload = UpdateTaskPayload {
                title: None,
                priority: None,
                status: None,
                project_id: None,
                parent_id: parent_hit.then_some(None),
                pre_id: pre_hit.then_some(None),
                result: None,
                log: None,
            };
            put_task_remote(&client, base, &task.id, &payload).await?;
        }
    }

    for id in ids {
        let url = format!("{base}/api/tasks/{id}");
        let _: serde_json::Value = send_json(client.delete(&url), &format!("DELETE {url}")).await?;
    }
    Ok(ids.to_vec())
}

pub async fn merge_tasks_remote(
    api_url: &str,
    target_id: &str,
    source_ids: &[String],
    title: Option<String>,
    record: Option<String>,
    result: Option<String>,
    dry_run: bool,
) -> Result<MergeOutcome, RemoteError> {
    let all_tasks = list_tasks_remote(api_url, &TaskFilter::default()).await?;
    let plan = build_merge_plan(target_id, source_ids, &all_tasks, title, record, result)
        .map_err(|e| RemoteError::ClientError(e.to_string()))?;

    if !dry_run {
        let client = build_client()?;
        let base = api_url.trim_end_matches('/');

        let target_payload = UpdateTaskPayload {
            title: Some(plan.title.clone()),
            priority: None,
            status: None,
            project_id: None,
            parent_id: None,
            pre_id: plan.target_pre_id.clone(),
            result: Some(plan.result.clone()),
            log: Some(plan.log.clone()),
        };
        put_task_remote(&client, base, &plan.target_id, &target_payload).await?;

        for redirect in &plan.redirects {
            let redirect_payload = UpdateTaskPayload {
                title: None,
                priority: None,
                status: None,
                project_id: None,
                parent_id: redirect.parent_id.clone(),
                pre_id: redirect.pre_id.clone(),
                result: None,
                log: None,
            };
            put_task_remote(&client, base, &redirect.task_id, &redirect_payload).await?;
        }

        for sid in &plan.source_ids {
            let url = format!("{base}/api/tasks/{sid}");
            let _: serde_json::Value =
                send_json(client.delete(&url), &format!("DELETE {url}")).await?;
        }
    }

    Ok(MergeOutcome { dry_run, plan })
}

pub async fn neighbors_task_remote(api_url: &str, id: &str) -> Result<Neighbors, RemoteError> {
    let client = build_client()?;
    let base = api_url.trim_end_matches('/');
    let url = format!("{base}/api/tasks/{id}/neighbors");
    send_json(client.get(&url), &format!("GET {url}")).await
}

#[derive(Debug, Deserialize)]
struct SearchTasksResponse {
    hits: Vec<TaskSearchHit>,
}

pub async fn search_tasks_remote(
    api_url: &str,
    query: &str,
    filter: &TaskFilter,
    limit: usize,
) -> Result<Vec<TaskSearchHit>, RemoteError> {
    let client = build_client()?;
    let base = api_url.trim_end_matches('/');

    let mut params: Vec<(&str, String)> = vec![
        ("q", query.to_string()),
        ("limit", limit.clamp(1, 50).to_string()),
    ];
    if let Some(proj) = &filter.project {
        let projects = list_projects_remote(api_url).await?;
        if let Some(resolved) = resolve_project_filter(&projects, proj) {
            params.push(("project", resolved));
        }
    }
    if let Some(status) = &filter.status {
        params.push(("status", status.to_string()));
    }

    let url = format!("{base}/api/tasks/search");
    let resp: SearchTasksResponse =
        send_json(client.get(&url).query(&params), &format!("GET {url}")).await?;
    Ok(resp.hits)
}

fn simulate_submit_dry_run(
    projects: &[Project],
    initial_tasks: &[Task],
    payload: &SubmitPayload,
) -> anyhow::Result<SubmitOutcome> {
    if payload.ops.is_empty() {
        anyhow::bail!("ops list cannot be empty");
    }
    let mut tasks = initial_tasks.to_vec();
    let mut assigned_ids: HashMap<String, String> = HashMap::new();
    let mut used_ids: HashSet<String> = tasks.iter().map(|t| t.id.clone()).collect();
    let mut operations_applied = 0usize;

    for op in &payload.ops {
        match op {
            SubmitOp::Create {
                temp_id,
                title,
                status,
                priority,
                project,
                parent_id,
                pre_id,
                record,
                log,
                result,
            } => {
                let trimmed = title.trim();
                if trimmed.is_empty() {
                    anyhow::bail!("Task title cannot be empty");
                }
                let resolved_parent = match parent_id {
                    Some(raw) => {
                        let pid = resolve_temp_id(raw, &assigned_ids)?;
                        if !tasks.iter().any(|t| t.id == pid) {
                            anyhow::bail!("Referenced task not found: {pid}");
                        }
                        Some(pid)
                    }
                    None => None,
                };
                let resolved_pre = match pre_id {
                    Some(raw) => {
                        let pid = resolve_temp_id(raw, &assigned_ids)?;
                        if !tasks.iter().any(|t| t.id == pid) {
                            anyhow::bail!("Referenced task not found: {pid}");
                        }
                        Some(pid)
                    }
                    None => None,
                };
                let relation = if let Some(pid) = &resolved_parent {
                    parse_id(pid).map(|_| ImplicitRelation::Congener { target: pid.clone() })
                } else if let Some(pid) = &resolved_pre {
                    parse_id(pid).map(|_| ImplicitRelation::Adjacent { target: pid.clone() })
                } else {
                    None
                };
                let new_id = todo_core::allocate_id(&used_ids, relation.as_ref())?;
                used_ids.insert(new_id.clone());

                let mut task = Task::new(new_id.clone(), trimmed);
                if let Some(proj) = project {
                    let pid = resolve_project_filter(projects, proj).unwrap_or_else(|| proj.clone());
                    if !projects.iter().any(|p| p.id == pid) {
                        anyhow::bail!("Project not found: {pid}");
                    }
                    task.project_id = Some(pid);
                }
                if let Some(p) = priority {
                    task.priority = Priority::from_str(p).map_err(|e| anyhow::anyhow!("{e}"))?;
                }
                task.parent_id = resolved_parent;
                task.pre_id = resolved_pre;
                task.log = record.clone().or_else(|| log.clone());
                task.result = result.clone();
                if let Some(st) = status {
                    let target_status = Status::from_str(st).map_err(|e| anyhow::anyhow!("{e}"))?;
                    if target_status == Status::Done
                        && task.result.as_deref().map_or(true, |s| s.trim().is_empty())
                    {
                        anyhow::bail!("result is required when creating a done task");
                    }
                    task.status = target_status;
                }
                tasks.push(task);
                if let Some(tid) = temp_id {
                    if !tid.starts_with('$') {
                        anyhow::bail!("tempId must start with '$': {tid}");
                    }
                    if assigned_ids.insert(tid.clone(), new_id).is_some() {
                        anyhow::bail!("Duplicate tempId: {tid}");
                    }
                }
            }
            SubmitOp::Update {
                id,
                title,
                status,
                priority,
                project,
                parent_id,
                pre_id,
                record,
                log,
                result,
            } => {
                let target_id = resolve_temp_id(id, &assigned_ids)?;
                let resolved_parent = resolve_opt_temp_id(parent_id, &assigned_ids)?;
                let resolved_pre = resolve_opt_temp_id(pre_id, &assigned_ids)?;
                if let Some(Some(pid)) = &resolved_parent {
                    if pid == &target_id || !tasks.iter().any(|t| &t.id == pid) {
                        anyhow::bail!("Invalid parent_id target: {pid}");
                    }
                }
                if let Some(Some(pid)) = &resolved_pre {
                    if pid == &target_id || !tasks.iter().any(|t| &t.id == pid) {
                        anyhow::bail!("Invalid pre_id target: {pid}");
                    }
                }
                let task = tasks
                    .iter_mut()
                    .find(|t| t.id == target_id)
                    .ok_or_else(|| anyhow::anyhow!("Task not found: {target_id}"))?;
                if let Some(t) = title {
                    task.title = t.trim().to_string();
                }
                if let Some(s) = status {
                    let st = Status::from_str(s).map_err(|e| anyhow::anyhow!("{e}"))?;
                    task.transition(
                        st,
                        todo_core::TransitionContext {
                            result: result.clone().flatten(),
                            ..Default::default()
                        },
                    )?;
                }
                if let Some(p) = priority {
                    task.priority = Priority::from_str(p).map_err(|e| anyhow::anyhow!("{e}"))?;
                }
                if let Some(proj_opt) = project {
                    task.project_id = proj_opt
                        .as_deref()
                        .and_then(parse_clearable)
                        .map(|raw| resolve_project_filter(projects, &raw).unwrap_or(raw));
                }
                if let Some(p) = resolved_parent {
                    task.parent_id = p;
                }
                if let Some(p) = resolved_pre {
                    task.pre_id = p;
                }
                if let Some(l) = record.clone().or_else(|| log.clone()) {
                    task.log = l;
                }
                if let Some(r) = result {
                    task.result = r.clone();
                }
            }
            SubmitOp::Merge {
                into,
                sources,
                title,
                record,
                log,
                result,
            } => {
                let target_id = resolve_temp_id(into, &assigned_ids)?;
                let mut resolved_sources = Vec::with_capacity(sources.len());
                for s in sources {
                    resolved_sources.push(resolve_temp_id(s, &assigned_ids)?);
                }
                let plan = build_merge_plan(
                    &target_id,
                    &resolved_sources,
                    &tasks,
                    title.clone(),
                    record.clone().or_else(|| log.clone()),
                    result.clone(),
                )?;
                if let Some(t) = tasks.iter_mut().find(|t| t.id == plan.target_id) {
                    t.title = plan.title.clone();
                    t.log = plan.log.clone();
                    t.result = plan.result.clone();
                    if let Some(tp) = &plan.target_pre_id {
                        t.pre_id = tp.clone();
                    }
                }
                for r in &plan.redirects {
                    if let Some(t) = tasks.iter_mut().find(|t| t.id == r.task_id) {
                        if let Some(p) = &r.parent_id {
                            t.parent_id = p.clone();
                        }
                        if let Some(p) = &r.pre_id {
                            t.pre_id = p.clone();
                        }
                    }
                }
                let src_set: HashSet<&str> =
                    plan.source_ids.iter().map(String::as_str).collect();
                tasks.retain(|t| !src_set.contains(t.id.as_str()));
            }
            SubmitOp::Rm { ids } => {
                let mut resolved = HashSet::new();
                for raw in ids {
                    let id = resolve_temp_id(raw, &assigned_ids)?;
                    if !tasks.iter().any(|t| t.id == id) {
                        anyhow::bail!("Task not found: {id}");
                    }
                    resolved.insert(id);
                }
                for t in &mut tasks {
                    if t.parent_id.as_deref().is_some_and(|p| resolved.contains(p)) {
                        t.parent_id = None;
                    }
                    if t.pre_id.as_deref().is_some_and(|p| resolved.contains(p)) {
                        t.pre_id = None;
                    }
                }
                tasks.retain(|t| !resolved.contains(&t.id));
            }
        }
        operations_applied += 1;
    }

    validate_no_cycles(&tasks)?;
    Ok(SubmitOutcome {
        dry_run: true,
        assigned_ids,
        operations_applied,
    })
}

#[derive(Debug, Serialize)]
struct SubmitCreatePayload {
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    priority: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pre_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    log: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<String>,
}

pub async fn submit_ops_remote(
    api_url: &str,
    payload: &SubmitPayload,
    dry_run: bool,
) -> Result<SubmitOutcome, RemoteError> {
    let projects = list_projects_remote(api_url).await?;
    let all_tasks = list_tasks_remote(api_url, &TaskFilter::default()).await?;

    let preview = simulate_submit_dry_run(&projects, &all_tasks, payload)
        .map_err(|e| RemoteError::ClientError(e.to_string()))?;
    if dry_run {
        return Ok(preview);
    }

    let client = build_client()?;
    let base = api_url.trim_end_matches('/');
    let mut assigned_ids: HashMap<String, String> = HashMap::new();
    let mut operations_applied = 0usize;

    for op in &payload.ops {
        match op {
            SubmitOp::Create {
                temp_id,
                title,
                status,
                priority,
                project,
                parent_id,
                pre_id,
                record,
                log,
                result,
            } => {
                let resolved_parent = match parent_id {
                    Some(raw) => Some(
                        resolve_temp_id(raw, &assigned_ids)
                            .map_err(|e| RemoteError::ClientError(e.to_string()))?,
                    ),
                    None => None,
                };
                let resolved_pre = match pre_id {
                    Some(raw) => Some(
                        resolve_temp_id(raw, &assigned_ids)
                            .map_err(|e| RemoteError::ClientError(e.to_string()))?,
                    ),
                    None => None,
                };
                let resolved_project = project
                    .as_deref()
                    .and_then(|raw| resolve_project_filter(&projects, raw));
                let body = SubmitCreatePayload {
                    title: title.clone(),
                    status: status.clone(),
                    priority: priority.clone(),
                    project_id: resolved_project,
                    parent_id: resolved_parent,
                    pre_id: resolved_pre,
                    log: record.clone().or_else(|| log.clone()),
                    result: result.clone(),
                };
                let url = format!("{base}/api/tasks");
                let created: CreateResponse =
                    send_json(client.post(&url).json(&body), &format!("POST {url}")).await?;
                if let Some(tid) = temp_id {
                    assigned_ids.insert(tid.clone(), created.id);
                }
            }
            SubmitOp::Update {
                id,
                title,
                status,
                priority,
                project,
                parent_id,
                pre_id,
                record,
                log,
                result,
            } => {
                let target_id = resolve_temp_id(id, &assigned_ids)
                    .map_err(|e| RemoteError::ClientError(e.to_string()))?;
                let mut upd = TaskUpdate {
                    title: title.clone(),
                    parent_id: resolve_opt_temp_id(parent_id, &assigned_ids)
                        .map_err(|e| RemoteError::ClientError(e.to_string()))?,
                    pre_id: resolve_opt_temp_id(pre_id, &assigned_ids)
                        .map_err(|e| RemoteError::ClientError(e.to_string()))?,
                    log: record.clone().or_else(|| log.clone()),
                    result: result.clone(),
                    ..Default::default()
                };
                if let Some(s) = status {
                    upd.status = Some(
                        Status::from_str(s).map_err(|e| RemoteError::ClientError(e.to_string()))?,
                    );
                }
                if let Some(p) = priority {
                    upd.priority = Some(
                        Priority::from_str(p)
                            .map_err(|e| RemoteError::ClientError(e.to_string()))?,
                    );
                }
                if let Some(proj_opt) = project {
                    upd.project_id = Some(proj_opt.as_deref().and_then(parse_clearable));
                }
                update_task_remote(api_url, &target_id, &upd).await?;
            }
            SubmitOp::Merge {
                into,
                sources,
                title,
                record,
                log,
                result,
            } => {
                let target_id = resolve_temp_id(into, &assigned_ids)
                    .map_err(|e| RemoteError::ClientError(e.to_string()))?;
                let mut resolved_sources = Vec::with_capacity(sources.len());
                for s in sources {
                    resolved_sources.push(
                        resolve_temp_id(s, &assigned_ids)
                            .map_err(|e| RemoteError::ClientError(e.to_string()))?,
                    );
                }
                merge_tasks_remote(
                    api_url,
                    &target_id,
                    &resolved_sources,
                    title.clone(),
                    record.clone().or_else(|| log.clone()),
                    result.clone(),
                    false,
                )
                .await?;
            }
            SubmitOp::Rm { ids } => {
                let mut resolved = Vec::with_capacity(ids.len());
                for raw in ids {
                    resolved.push(
                        resolve_temp_id(raw, &assigned_ids)
                            .map_err(|e| RemoteError::ClientError(e.to_string()))?,
                    );
                }
                delete_tasks_remote(api_url, &resolved).await?;
            }
        }
        operations_applied += 1;
    }

    Ok(SubmitOutcome {
        dry_run: false,
        assigned_ids,
        operations_applied,
    })
}

pub async fn check_remote_health(api_url: &str) -> Result<(), RemoteError> {
    let client = build_client()?;
    let base = api_url.trim_end_matches('/');
    let health_url = format!("{base}/api/health");
    let resp = client
        .get(&health_url)
        .send()
        .await
        .map_err(classify_reqwest_error)?;
    let status = resp.status();
    if status.is_success() {
        return Ok(());
    }
    let body = resp.text().await.unwrap_or_default();
    if status.is_server_error() {
        Err(RemoteError::Unreachable(format!(
            "GET {health_url} returned {status}: {body}"
        )))
    } else {
        Err(RemoteError::ClientError(format!(
            "GET {health_url} returned {status}: {body}"
        )))
    }
}
