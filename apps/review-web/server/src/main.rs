//! review-web 服务端入口：axum 路由与进程启动。业务逻辑在 `lib.rs`。

use axum::extract::{Path as PathParam, Query, State};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use review_web_server::{tz_of, AppState};
use std::path::PathBuf;
use std::sync::Arc;
use tower_http::services::{ServeDir, ServeFile};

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
    /// `only=user` 只返回提问正文；不传或 `only=all` 返回全部。
    #[serde(default)]
    only: Option<String>,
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

async fn days(State(state): State<AppState>, Query(q): Query<DayQuery>) -> Result<Json<Vec<review_web_server::DaySummary>>, AppError> {
    let tz = tz_of(&q.tz);
    let list = tokio::task::spawn_blocking(move || review_web_server::list_days(&state.catalog, tz)).await??;
    Ok(Json(list))
}

async fn sessions(State(state): State<AppState>, Query(q): Query<SessionsQuery>) -> Result<Json<Vec<review_web_server::SessionSummary>>, AppError> {
    let tz = tz_of(&q.tz);
    let list = tokio::task::spawn_blocking(move || review_web_server::list_sessions(&state.catalog, &q.day, tz)).await??;
    Ok(Json(list))
}

async fn one(
    State(state): State<AppState>,
    PathParam(id): PathParam<String>,
    Query(q): Query<OneQuery>,
) -> Result<Json<review_web_server::SessionDetail>, AppError> {
    let tz = tz_of(&q.tz);
    let only_user = match q.only.as_deref() {
        None | Some("all") => false,
        Some("user") => true,
        Some(other) => {
            return Err(AppError(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("only 只支持 all 或 user，收到 {other}"),
            )))
        }
    };
    let out = tokio::task::spawn_blocking(move || {
        review_web_server::get_session(&state.catalog, &id, &q.day, tz, only_user)
    })
    .await??;
    Ok(Json(out))
}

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
    let catalog = Arc::new(review_web_server::Catalog::new(sessions_root()));
    let root = catalog.root().to_path_buf();
    let state = AppState { catalog, static_dir: static_dir() };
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
    eprintln!("review-web listening on {host}:{port}, sessions at {}", root.display());
    axum::serve(listener, app).await?;
    Ok(())
}
