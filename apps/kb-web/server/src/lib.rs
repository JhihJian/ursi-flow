pub mod hooks;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use hooks::{
    EnvCommandExtractor, HookExtractor, HookManager, TurnStartRequest, TurnStartResponse,
    TurnStopRequest, TurnStopResponse,
};
use kb_engine::{
    create_kb_engine, load_persisted_location_uri, parse_file_uri, path_to_file_uri,
    save_persisted_location_uri, ursi_home_dir, CardDetail, CardListSnapshot, CheckResult,
    CommitInput, CommitResult, EngineError, Issue, KbEngine, KbEngineOptions, RepoStatus,
    SearchResult,
};
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;
use tower_http::services::{ServeDir, ServeFile};

#[derive(Clone)]
pub struct AppState {
    engine: Arc<RwLock<Arc<KbEngine>>>,
    persist_config: bool,
    hooks: Arc<HookManager>,
}

impl AppState {
    pub fn from_engine(engine: KbEngine, persist_config: bool) -> Self {
        Self::from_engine_with_extractor(engine, persist_config, Arc::new(EnvCommandExtractor))
    }

    pub fn from_engine_with_extractor(
        engine: KbEngine,
        persist_config: bool,
        extractor: Arc<dyn HookExtractor>,
    ) -> Self {
        let engine_lock = Arc::new(RwLock::new(Arc::new(engine)));
        let hooks = HookManager::new(engine_lock.clone(), extractor);
        Self {
            engine: engine_lock,
            persist_config,
            hooks,
        }
    }

    pub async fn engine(&self) -> Arc<KbEngine> {
        self.engine.read().await.clone()
    }
}

pub fn resolve_initial_location_uri() -> Result<String, EngineError> {
    if let Ok(env_uri) = std::env::var("KB_REPO_URI") {
        let trimmed = env_uri.trim();
        if !trimmed.is_empty() {
            parse_file_uri(trimmed)?;
            return Ok(trimmed.to_string());
        }
    }
    if let Some(saved) = load_persisted_location_uri() {
        if parse_file_uri(&saved).is_ok() {
            return Ok(saved);
        }
    }
    path_to_file_uri(&ursi_home_dir().join("kb"))
}

pub fn build_router(state: AppState, static_dir: Option<&Path>) -> Router {
    let api = Router::new()
        .route("/api/health", get(health_handler))
        .route("/api/config", get(get_config_handler).put(put_config_handler))
        .route("/api/init", post(init_handler))
        .route("/api/cards", get(list_cards_handler))
        .route("/api/cards/{id}", get(get_card_handler))
        .route("/api/search", get(search_handler))
        .route("/api/check", get(check_handler))
        .route("/api/commit", post(commit_handler))
        .route(
            "/api/mcp",
            post(mcp_post_handler)
                .get(mcp_method_not_allowed)
                .delete(mcp_method_not_allowed),
        )
        .route(
            "/mcp",
            post(mcp_post_handler)
                .get(mcp_method_not_allowed)
                .delete(mcp_method_not_allowed),
        )
        .route("/api/hooks/turn-start", post(hook_turn_start_handler))
        .route("/api/hooks/turn-stop", post(hook_turn_stop_handler))
        .with_state(state);

    if let Some(dir) = static_dir {
        let index_file = dir.join("index.html");
        let spa = ServeDir::new(dir).fallback(ServeFile::new(index_file));
        api.fallback_service(spa)
    } else {
        api
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorPayload {
    code: String,
    message: String,
    issues: Vec<Issue>,
}

#[derive(Debug, Serialize)]
struct ErrorEnvelope {
    error: ErrorPayload,
}

pub struct ApiError {
    status: StatusCode,
    payload: ErrorPayload,
}

impl ApiError {
    fn from_engine(err: EngineError) -> Self {
        let status = match err.code.as_str() {
            "E_CARD_NOT_FOUND" => StatusCode::NOT_FOUND,
            "E_VALIDATION_FAILED"
            | "E_STALE_BASE"
            | "E_PLUGIN_NAMESPACE_VIOLATION"
            | "E_CASE_COLLISION"
            | "E_NOT_INITIALIZED" => StatusCode::CONFLICT,
            "E_INVALID_LOCATION"
            | "E_INVALID_ARGUMENT"
            | "E_INVALID_ID"
            | "E_INVALID_FILENAME"
            | "E_UNKNOWN_OP"
            | "E_UNRESOLVED_TEMP_ID"
            | "E_DUPLICATE_TEMP_ID"
            | "E_CONGENER_EXHAUSTED"
            | "E_ADJACENT_EXHAUSTED"
            | "E_PARSE_CARD" => StatusCode::BAD_REQUEST,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        Self {
            status,
            payload: ErrorPayload {
                code: err.code,
                message: err.message,
                issues: err.issues,
            },
        }
    }

    fn bad_request(code: &str, msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            payload: ErrorPayload {
                code: code.to_string(),
                message: msg.into(),
                issues: Vec::new(),
            },
        }
    }
}

impl From<EngineError> for ApiError {
    fn from(value: EngineError) -> Self {
        Self::from_engine(value)
    }
}

impl From<JsonRejection> for ApiError {
    fn from(value: JsonRejection) -> Self {
        Self::bad_request("E_INVALID_ARGUMENT", format!("请求 JSON 格式非法: {value}"))
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(ErrorEnvelope {
                error: self.payload,
            }),
        )
            .into_response()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthResponse {
    ok: bool,
    location_uri: String,
    initialized: bool,
    head_sha: Option<String>,
}

async fn health_handler(State(state): State<AppState>) -> Json<HealthResponse> {
    let eng = state.engine().await;
    let st = eng.status();
    Json(HealthResponse {
        ok: true,
        location_uri: st.location_uri,
        initialized: st.initialized,
        head_sha: st.head_sha,
    })
}

async fn get_config_handler(State(state): State<AppState>) -> Json<RepoStatus> {
    let eng = state.engine().await;
    Json(eng.status())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutConfigRequest {
    location_uri: String,
}

async fn put_config_handler(
    State(state): State<AppState>,
    payload: Result<Json<PutConfigRequest>, JsonRejection>,
) -> Result<Json<RepoStatus>, ApiError> {
    let Json(req) = payload?;
    let path = parse_file_uri(&req.location_uri)?;
    if path.exists() && !path.is_dir() {
        return Err(ApiError::bad_request(
            "E_INVALID_LOCATION",
            format!("路径不是目录: {}", path.display()),
        ));
    }
    let new_engine = create_kb_engine(KbEngineOptions::new(req.location_uri.clone()))?;
    if state.persist_config {
        save_persisted_location_uri(&req.location_uri)?;
    }
    let status = new_engine.status();
    *state.engine.write().await = Arc::new(new_engine);
    Ok(Json(status))
}

async fn init_handler(State(state): State<AppState>) -> Result<Json<RepoStatus>, ApiError> {
    let eng = state.engine().await;
    let st = tokio::task::spawn_blocking(move || eng.init_repo())
        .await
        .map_err(|e| EngineError::new("E_INTERNAL", format!("任务执行失败: {e}")))??;
    Ok(Json(st))
}

async fn list_cards_handler(
    State(state): State<AppState>,
) -> Result<Json<CardListSnapshot>, ApiError> {
    let eng = state.engine().await;
    let snap = tokio::task::spawn_blocking(move || eng.list_cards())
        .await
        .map_err(|e| EngineError::new("E_INTERNAL", format!("任务执行失败: {e}")))??;
    Ok(Json(snap))
}

async fn get_card_handler(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<CardDetail>, ApiError> {
    let eng = state.engine().await;
    let detail = tokio::task::spawn_blocking(move || eng.get_card(&id))
        .await
        .map_err(|e| EngineError::new("E_INTERNAL", format!("任务执行失败: {e}")))??;
    Ok(Json(detail))
}

#[derive(Deserialize)]
struct SearchQuery {
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    limit: Option<String>,
}

async fn search_handler(
    State(state): State<AppState>,
    Query(params): Query<SearchQuery>,
) -> Result<Json<SearchResult>, ApiError> {
    let q = params.q.unwrap_or_default();
    let limit = match params.limit {
        None => 10usize,
        Some(raw) => raw.parse::<usize>().map_err(|_| {
            ApiError::bad_request("E_INVALID_ARGUMENT", "limit 参数必须为正整数")
        })?,
    };
    if limit == 0 {
        return Err(ApiError::bad_request(
            "E_INVALID_ARGUMENT",
            "limit 参数必须大于 0",
        ));
    }
    let eng = state.engine().await;
    let res = tokio::task::spawn_blocking(move || eng.search(&q, limit.min(50)))
        .await
        .map_err(|e| EngineError::new("E_INTERNAL", format!("任务执行失败: {e}")))??;
    Ok(Json(res))
}

async fn check_handler(State(state): State<AppState>) -> Result<Json<CheckResult>, ApiError> {
    let eng = state.engine().await;
    let res = tokio::task::spawn_blocking(move || eng.check())
        .await
        .map_err(|e| EngineError::new("E_INTERNAL", format!("任务执行失败: {e}")))??;
    Ok(Json(res))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HttpCommitRequest {
    #[serde(flatten)]
    input: CommitInput,
    #[serde(default)]
    dry_run: bool,
}

async fn commit_handler(
    State(state): State<AppState>,
    payload: Result<Json<HttpCommitRequest>, JsonRejection>,
) -> Result<Json<CommitResult>, ApiError> {
    let Json(req) = payload?;
    let eng = state.engine().await;
    let res = tokio::task::spawn_blocking(move || eng.commit(req.input, req.dry_run))
        .await
        .map_err(|e| EngineError::new("E_INTERNAL", format!("任务执行失败: {e}")))??;
    Ok(Json(res))
}

async fn mcp_method_not_allowed() -> StatusCode {
    StatusCode::METHOD_NOT_ALLOWED
}

async fn hook_turn_start_handler(
    State(state): State<AppState>,
    payload: Result<Json<TurnStartRequest>, JsonRejection>,
) -> Result<Json<TurnStartResponse>, ApiError> {
    let Json(req) = payload?;
    Ok(Json(state.hooks.handle_turn_start(req)))
}

async fn hook_turn_stop_handler(
    State(state): State<AppState>,
    payload: Result<Json<TurnStopRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<TurnStopResponse>), ApiError> {
    let Json(req) = payload?;
    let resp = state.hooks.handle_turn_stop(req);
    Ok((StatusCode::ACCEPTED, Json(resp)))
}

async fn mcp_post_handler(
    State(state): State<AppState>,
    payload: Result<Json<serde_json::Value>, JsonRejection>,
) -> Response {
    let Json(body) = match payload {
        Ok(v) => v,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": serde_json::Value::Null,
                    "error": {
                        "code": -32700,
                        "message": format!("Parse error: {}", err.body_text())
                    }
                })),
            )
                .into_response();
        }
    };

    let eng = state.engine().await;
    let result = tokio::task::spawn_blocking(move || match body {
        serde_json::Value::Array(items) => {
            if items.is_empty() {
                return Some(serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": serde_json::Value::Null,
                    "error": { "code": -32600, "message": "Invalid Request: empty batch" }
                }));
            }
            let responses: Vec<serde_json::Value> = items
                .into_iter()
                .filter_map(|item| kb_mcp::handle_rpc_value(item, &eng))
                .collect();
            if responses.is_empty() {
                None
            } else {
                Some(serde_json::Value::Array(responses))
            }
        }
        single => kb_mcp::handle_rpc_value(single, &eng),
    })
    .await;

    match result {
        Ok(Some(resp)) => (StatusCode::OK, Json(resp)).into_response(),
        Ok(None) => StatusCode::ACCEPTED.into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({
                "jsonrpc": "2.0",
                "id": serde_json::Value::Null,
                "error": {
                    "code": -32603,
                    "message": format!("Internal error: {err}")
                }
            })),
        )
            .into_response(),
    }
}

pub fn static_dir_from_env() -> Option<PathBuf> {
    std::env::var("KB_WEB_STATIC_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}
