mod app;
mod devices;
mod fs_client;
mod metrics;
mod models;
mod session;

use axum::extract::Request;
use axum::http::{header, StatusCode};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{delete, get, post};
use axum::Router;
use std::path::PathBuf;
use tower_http::services::{ServeDir, ServeFile};

/// 带 hash 的构建产物内容不变，可永久缓存；入口 HTML 不缓存，
/// 否则浏览器留旧 index.html 后引用已被新构建删掉的资产，页面静默空白。
async fn cache_headers(req: Request, next: Next) -> Response {
    let is_assets = req.uri().path().starts_with("/assets/");
    let is_api = req.uri().path().starts_with("/api/");
    let mut res = next.run(req).await;
    // 资产名带内容 hash，新构建会换名删旧。旧页面引用已删除的资产时，
    // SPA 回退会送上 HTML（200），脚本因 MIME 拒载、页面静默空白；这里改成 404 让故障可见。
    if is_assets && res.status() == StatusCode::OK {
        let looks_html = res
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.contains("text/html"));
        if looks_html {
            *res.status_mut() = StatusCode::NOT_FOUND;
        }
    }
    if is_assets {
        res.headers_mut().insert(
            header::CACHE_CONTROL,
            header::HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
    } else if res.status() == StatusCode::OK && !is_api {
        res.headers_mut().insert(
            header::CACHE_CONTROL,
            header::HeaderValue::from_static("no-cache"),
        );
    }
    res
}

fn static_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("TMUX_WEB_STATIC_DIR") {
        return PathBuf::from(dir);
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("web")
        .join("dist")
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let fs = fs_client::FsClient::from_env();
    println!("fs-web: {}", fs.base_url());
    app::init_app(fs);

    let index = static_dir().join("index.html");
    let app = Router::new()
        .route("/api/health", get(|| async { "ok" }))
        // API 未匹配时直接 404，不能落进 SPA 回退把 HTML 当应答。
        .route(
            "/api/{*rest}",
            get(|| async { (StatusCode::NOT_FOUND, "api_not_found") }),
        )
        .route("/api/devices", get(app::get_devices))
        .route(
            "/api/devices/{device}/tmux-sessions",
            get(app::get_tmux_sessions),
        )
        .route(
            "/api/devices/{device}/tmux-sessions/{name}",
            delete(app::delete_tmux_session),
        )
        .route(
            "/api/devices/{device}/tmux-sessions/{name}/windows",
            get(app::get_tmux_windows).post(app::post_tmux_window),
        )
        .route(
            "/api/devices/{device}/tmux-sessions/{name}/windows/{index}/select",
            post(app::select_tmux_window),
        )
        .route(
            "/api/devices/{device}/tmux-sessions/{name}/windows/{index}",
            delete(app::delete_tmux_window),
        )
        .route("/api/devices/{device}/metrics", get(app::get_metrics))
        .route("/api/devices/{device}/terminal", get(app::get_terminal_ws))
        .fallback_service(ServeDir::new(static_dir()).fallback(ServeFile::new(index)))
        .layer(middleware::from_fn(cache_headers));

    let port = std::env::var("PORT")
        .ok()
        .and_then(|port| port.parse::<u16>().ok())
        .unwrap_or(8091);
    let host = std::env::var("HOST").unwrap_or_else(|_| "0.0.0.0".to_string());
    let address = format!("{host}:{port}");
    let listener = tokio::net::TcpListener::bind(&address).await?;

    println!("Server running on http://{host}:{port}");
    axum::serve(listener, app).await?;
    Ok(())
}
