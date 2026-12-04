mod app;
mod devices;
mod fs_client;
mod metrics;
mod models;
mod session;

use axum::routing::{delete, get, post};
use axum::Router;
use std::path::PathBuf;
use std::sync::Arc;

use ursi_resource_core::ResourceEngine;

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
    let resources = Arc::new(ResourceEngine::new(None));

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
        .fallback_service(spa_static::spa_router(&static_dir()))
        .with_state(Arc::new(app::AppState {
            fs,
            resources,
            terminal_leases: Arc::new(tokio::sync::Mutex::new(std::collections::HashSet::new())),
        }));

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
