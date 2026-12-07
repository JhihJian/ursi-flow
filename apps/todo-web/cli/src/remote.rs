use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fmt;
use std::time::Duration;
use todo_core::{Neighbors, Priority, Project, Status, Task};

use crate::ops::{
    build_merge_plan, resolve_project_filter, MergeOutcome, TaskFilter, TaskUpdate,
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
