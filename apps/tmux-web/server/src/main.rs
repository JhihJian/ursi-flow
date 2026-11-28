mod app;
mod devices;
mod fs_client;
mod metrics;
mod models;
mod session;

use axum::routing::{delete, get, post};
use axum::Router;
use std::path::PathBuf;
use tower_http::services::{ServeDir, ServeFile};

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
    app::init_app(fs_client::FsClient::from_env());
    match std::env::var("FS_WEB_API") {
        Ok(base) if !base.trim().is_empty() => println!("fs-web: {base}"),
        // 不是致命错误：设备相关接口会回 503，前端能读到明确原因。
        _ => println!("FS_WEB_API 未配置，设备相关接口将返回 503"),
    }

    let index = static_dir().join("index.html");
    let app = Router::new()
        .route("/api/health", get(|| async { "ok" }))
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
        .fallback_service(ServeDir::new(static_dir()).fallback(ServeFile::new(index)));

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
