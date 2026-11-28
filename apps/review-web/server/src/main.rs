//! review-web 服务端：axum 路由、目录遍历、内存索引、静态托管。
//!
//! 监听 0.0.0.0，端口由 PORT 指定（默认 8092）。会话根目录由 REVIEW_SESSIONS 指定
//! （默认 ~/.pi/agent/sessions）。提取在 spawn_blocking 里跑，因为 mmap 与 serde 都是同步 CPU 工作。

use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::{Path as PathParam, Query, State};
use axum::routing::get;
use axum::{Json, Router};
use catalog::Catalog;
use serde::Serialize;
use tower_http::services::{ServeDir, ServeFile};

mod catalog;

#[derive(Clone)]
struct AppState {
    catalog: Arc<Catalog>,
    static_dir: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DaySummary {
    day: String,
    sessions: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionSummary {
    id: String,
    cwd: String,
    parent_session: Option<String>,
    first_message_at: Option<i64>,
    last_message_at: Option<i64>,
    prompts: usize,
    replies: usize,
    llm: review_core::LlmStats,
}

#[derive(serde::Deserialize)]
struct DayQuery {
    #[serde(default)]
    tz: Option<String>,
}

#[derive(serde::Deserialize)]
struct SessionsQuery {
    day: String,
    #[serde(default)]
    tz: Option<String>,
}

#[derive(serde::Deserialize)]
struct OneQuery {
    day: String,
    #[serde(default)]
    tz: Option<String>,
}

fn tz_of(s: &Option<String>) -> chrono_tz::Tz {
    s.as_deref().and_then(|t| t.parse().ok()).unwrap_or(chrono_tz::Asia::Shanghai)
}

/// `[day 00:00, 次日 00:00)` 在给定 IANA 时区的 epoch 毫秒。
fn day_bounds(day: &str, tz: chrono_tz::Tz) -> Option<(i64, i64)> {
    let date = chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").ok()?;
    let start = date.and_hms_opt(0, 0, 0)?;
    let end = (date + chrono::Duration::days(1)).and_hms_opt(0, 0, 0)?;
    let s = tz.from_local_datetime(&start).single()?;
    let e = tz.from_local_datetime(&end).single()?;
    Some((s.timestamp_millis(), e.timestamp_millis()))
}

async fn days(State(state): State<AppState>, Query(q): Query<DayQuery>) -> Result<Json<Vec<DaySummary>>, AppError> {
    let tz = tz_of(&q.tz);
    let list = tokio::task::spawn_blocking(move || state.catalog.days(tz)).await??;
    Ok(Json(list.into_iter().map(|(day, sessions)| DaySummary { day, sessions }).collect()))
}

async fn sessions(State(state): State<AppState>, Query(q): Query<SessionsQuery>) -> Result<Json<Vec<SessionSummary>>, AppError> {
    let tz = tz_of(&q.tz);
    let (start, end) = day_bounds(&q.day, tz).ok_or_else(|| AppError::bad("day 要是 YYYY-MM-DD"))?;
    let day = q.day.clone();
    let out = tokio::task::spawn_blocking(move || -> std::io::Result<Vec<SessionSummary>> {
        let paths = state.catalog.candidates_for_day(&day, start, end)?;
        let mut out = Vec::with_capacity(paths.len());
        for p in paths {
            let e = state.catalog.extract(&p)?;
            out.push(SessionSummary {
                id: e.id.clone(),
                cwd: e.cwd,
                parent_session: e.parent_session,
                first_message_at: e.first_message_at,
                last_message_at: e.last_message_at,
                prompts: e.prompts.len(),
                replies: e.replies.len(),
                llm: e.llm,
            });
        }
        out.sort_by_key(|s| std::cmp::Reverse(s.last_message_at.unwrap_or(0)));
        Ok(out)
    })
    .await??;
    Ok(Json(out))
}

/// 按 id 找文件：id 是文件名的一部分。
fn path_of_id(catalog: &Catalog, id: &str) -> Option<PathBuf> {
    let _ = catalog.refresh();
    catalog.find_by_id(id)
}

async fn one(State(state): State<AppState>, PathParam(id): PathParam<String>, Query(q): Query<OneQuery>) -> Result<Json<review_core::SessionExtract>, AppError> {
    let tz = tz_of(&q.tz);
    let (start, end) = day_bounds(&q.day, tz).ok_or_else(|| AppError::bad("day 要是 YYYY-MM-DD"))?;
    let path = path_of_id(&state.catalog, &id).ok_or_else(|| AppError::not_found("session_not_found"))?;
    let out = tokio::task::spawn_blocking(move || -> std::io::Result<review_core::SessionExtract> {
        let e = state.catalog.extract(&path)?;
        let in_day = match (e.first_message_at, e.last_message_at) {
            (Some(f), Some(l)) => f < end && l >= start,
            _ => false,
        };
        if !in_day {
            return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "not in day"));
        }
        Ok(e)
    })
    .await??;
    Ok(Json(out))
}

struct AppError(std::io::Error);

impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        AppError(e)
    }
}

impl From<tokio::task::JoinError> for AppError {
    fn from(e: tokio::task::JoinError) -> Self {
        AppError(std::io::Error::other(e.to_string()))
    }
}

impl AppError {
    fn bad(msg: &str) -> Self {
        AppError(std::io::Error::new(std::io::ErrorKind::InvalidInput, msg.to_string()))
    }
    fn not_found(code: &str) -> Self {
        AppError(std::io::Error::new(std::io::ErrorKind::NotFound, code.to_string()))
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> axum::response::Response {
        let (status, code) = match self.0.kind() {
            std::io::ErrorKind::NotFound => (axum::http::StatusCode::NOT_FOUND, "not_found"),
            std::io::ErrorKind::InvalidInput => (axum::http::StatusCode::BAD_REQUEST, "bad_request"),
            _ => (axum::http::StatusCode::INTERNAL_SERVER_ERROR, "internal"),
        };
        let body = serde_json::json!({ "error": self.0.to_string(), "code": code });
        (status, Json(body)).into_response()
    }
}

use axum::response::IntoResponse;
use chrono::TimeZone;

fn static_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("REVIEW_WEB_STATIC_DIR") {
        return PathBuf::from(dir);
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("web").join("dist")
}

fn sessions_root() -> PathBuf {
    if let Ok(dir) = std::env::var("REVIEW_SESSIONS") {
        return PathBuf::from(dir);
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/root".to_string());
    PathBuf::from(home).join(".pi").join("agent").join("sessions")
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let catalog = Arc::new(Catalog::new(sessions_root()));
    let state = AppState { catalog: catalog.clone(), static_dir: static_dir() };
    let index = state.static_dir.join("index.html");
    let app = Router::new()
        .route("/api/health", get(|| async { "ok" }))
        .route("/api/days", get(days))
        .route("/api/sessions", get(sessions))
        .route("/api/sessions/{id}", get(one))
        .fallback_service(ServeDir::new(&state.static_dir).fallback(ServeFile::new(index)))
        .with_state(state);
    let port = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(8097);
    let host = std::env::var("HOST").unwrap_or_else(|_| "0.0.0.0".to_string());
    let listener = tokio::net::TcpListener::bind((host.as_str(), port)).await?;
    eprintln!("review-web listening on {host}:{port}, sessions at {}", catalog.root().display());
    axum::serve(listener, app).await?;
    Ok(())
}
