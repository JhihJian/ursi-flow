use anyhow::Result;
use axum::routing::{delete, get, post, put};
use axum::Router;
use std::path::PathBuf;
use todo_web_server::{db, handlers};

fn static_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("TODO_WEB_STATIC_DIR") {
        return PathBuf::from(dir);
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("web")
        .join("dist")
}

#[tokio::main]
async fn main() -> Result<()> {
    let db_path = db::get_db_path();
    let conn = db::connect()?;
    db::ensure_database(&conn)?;
    drop(conn);
    println!("Database connected: {}", db_path.display());

    let app = Router::new()
        .route("/api/health", get(|| async { "ok" }))
        .route("/api/projects", get(handlers::get_projects))
        .route("/api/projects", post(handlers::post_project))
        .route("/api/projects/{id}", put(handlers::put_project))
        .route("/api/projects/{id}", delete(handlers::remove_project))
        .route("/api/tasks", get(handlers::get_tasks))
        .route("/api/tasks", post(handlers::post_task))
        .route("/api/tasks/search", get(handlers::get_tasks_search))
        .route("/api/tasks/{id}", put(handlers::put_task))
        .route("/api/tasks/{id}", delete(handlers::remove_task))
        .route(
            "/api/tasks/{id}/neighbors",
            get(handlers::get_task_neighbors),
        )
        .route(
            "/api/tasks/{id}/result/append",
            post(handlers::post_task_result),
        )
        .route("/api/stats", get(handlers::get_stats))
        .route("/api/stats/daily", get(handlers::get_daily_stats))
        .route("/api/entity/meta", get(handlers::get_entity_meta))
        .route("/api/entity/objects", get(handlers::get_entity_objects))
        .route("/api/entity/resolve", post(handlers::post_entity_resolve))
        .route("/api/entity/relations", post(handlers::post_entity_relation))
        .fallback_service(spa_static::spa_router(&static_dir()));

    let port = std::env::var("PORT")
        .ok()
        .and_then(|port| port.parse::<u16>().ok())
        .unwrap_or(8090);
    let host = std::env::var("HOST").unwrap_or_else(|_| "0.0.0.0".to_string());
    let address = format!("{host}:{port}");
    let listener = tokio::net::TcpListener::bind(&address).await?;

    println!("Server running on http://{host}:{port}");
    axum::serve(listener, app).await?;
    Ok(())
}
