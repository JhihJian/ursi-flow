use serde::{Deserialize, Serialize};
use std::fmt;
use std::time::Duration;
use todo_core::Project;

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
