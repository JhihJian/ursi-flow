use kb_engine::{create_kb_engine, KbEngineOptions};
use kb_server::{build_router, resolve_initial_location_uri, static_dir_from_env, AppState};

#[tokio::main]
async fn main() {
    let host = std::env::var("KB_WEB_HOST")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "127.0.0.1".to_string());
    let port = std::env::var("KB_WEB_PORT")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "8098".to_string());

    let location_uri = resolve_initial_location_uri().expect("invalid initial kb locationUri");
    let engine = create_kb_engine(KbEngineOptions::new(location_uri))
        .expect("failed to create kb-engine");
    let state = AppState::from_engine(engine, true);
    let static_dir = static_dir_from_env();
    let app = build_router(state, static_dir.as_deref());

    let addr = format!("{host}:{port}");
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .unwrap_or_else(|e| panic!("failed to bind {addr}: {e}"));
    eprintln!("kb-web-server listening on http://{addr}");
    axum::serve(listener, app)
        .await
        .expect("server exited unexpectedly");
}
