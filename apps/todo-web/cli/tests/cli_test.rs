use axum::{
    extract::{Path, Query},
    routing::{delete, get, post, put},
    Json, Router,
};
use rusqlite::Connection;
use std::io::Cursor;
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use todo_cli::config::{CliConfig, TargetMode};
use todo_cli::queue::load_queue;
use todo_cli::run_cli_with_config;
use todo_web_server::handlers::{self, ProjectsQuery, UNKNOWN_PROJECT_ID};
use todo_web_server::models::{CreateProjectRequest, CreateTaskRequest};

fn setup_db(path: &std::path::Path) -> Connection {
    let conn = Connection::open(path).unwrap();
    conn.execute_batch(
        "CREATE TABLE projects (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            description TEXT,
            path TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT
        );
        CREATE TABLE tasks (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            creator TEXT NOT NULL DEFAULT 'human',
            created_at TEXT NOT NULL,
            priority TEXT NOT NULL DEFAULT 'medium',
            tags TEXT DEFAULT '[]',
            parent_id TEXT,
            pre_id TEXT,
            due TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            assignee TEXT,
            blocked_reason TEXT,
            result TEXT,
            artifacts TEXT DEFAULT '[]',
            log TEXT,
            started_at TEXT,
            finished_at TEXT,
            content TEXT,
            project_id TEXT,
            updated_at TEXT
        );",
    )
    .unwrap();
    conn
}

async fn run_cmd(
    args: &[&str],
    stdin_data: &str,
    config: &CliConfig,
) -> (i32, String, String) {
    let args_vec: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let code = run_cli_with_config(
        &args_vec,
        Cursor::new(stdin_data.as_bytes()),
        &mut stdout,
        &mut stderr,
        config,
    )
    .await;
    (
        code,
        String::from_utf8_lossy(&stdout).to_string(),
        String::from_utf8_lossy(&stderr).to_string(),
    )
}

#[tokio::test]
async fn local_mode_resolves_project_name_then_uri_then_unknown() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("todo.db");
    let queue_path = dir.path().join("cli-queue.json");
    let conn = setup_db(&db_path);

    let p1 = handlers::create_project(
        &conn,
        &CreateProjectRequest {
            name: "Alpha".into(),
            description: None,
            path: Some("file:///data/alpha".into()),
        },
    )
    .unwrap();
    let p2 = handlers::create_project(
        &conn,
        &CreateProjectRequest {
            name: "Beta".into(),
            description: None,
            path: Some("file:///data/beta".into()),
        },
    )
    .unwrap();

    let cfg = CliConfig {
        mode: TargetMode::LocalDb {
            db_path: db_path.clone(),
        },
        queue_path,
        home_dir: Some("/Users/test".into()),
    };

    // 1. project_name matches Alpha even though path points to beta
    let (code, out, err) = run_cmd(
        &[
            "done",
            "--project-path",
            "/data/beta",
            "--project-name",
            "Alpha",
            "--title",
            "Task by name",
            "--record",
            "Did work A",
            "--result",
            "Done A",
        ],
        "",
        &cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("Alpha"));

    // 2. No project_name -> matches Beta by file:///data/beta URI (trailing slash normalized)
    let (code, out, err) = run_cmd(
        &[
            "done",
            "--project-path",
            "/data/beta/",
            "--title",
            "Task by URI",
            "--record",
            "Did work B",
            "--result",
            "Done B",
        ],
        "",
        &cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("Beta"));

    // 3. Neither matches -> goes to built-in Unknown project
    let (code, out, err) = run_cmd(
        &[
            "done",
            "--project-path",
            "/data/unmatched",
            "--project-name",
            "Missing",
            "--title",
            "Task unknown",
            "--record",
            "Did work U",
            "--result",
            "Done U",
        ],
        "",
        &cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("Unknown"));

    let tasks = handlers::fetch_tasks(&conn, None, None, None, None).unwrap();
    assert_eq!(tasks.len(), 3);
    assert_eq!(
        tasks.iter().find(|t| t.title == "Task by name").unwrap().project_id.as_deref(),
        Some(p1.as_str())
    );
    assert_eq!(
        tasks.iter().find(|t| t.title == "Task by URI").unwrap().project_id.as_deref(),
        Some(p2.as_str())
    );
    assert_eq!(
        tasks.iter().find(|t| t.title == "Task unknown").unwrap().project_id.as_deref(),
        Some(UNKNOWN_PROJECT_ID)
    );

    // Unknown project should be visible in fetch_projects because it has 1 task
    let projects = handlers::fetch_projects(&conn, false).unwrap();
    assert!(projects.iter().any(|p| p.project.id == UNKNOWN_PROJECT_ID));
}

#[tokio::test]
async fn local_mode_supports_long_special_char_texts_and_files_and_json() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("todo.db");
    let queue_path = dir.path().join("cli-queue.json");
    let conn = setup_db(&db_path);

    let cfg = CliConfig {
        mode: TargetMode::LocalDb {
            db_path: db_path.clone(),
        },
        queue_path,
        home_dir: None,
    };

    let long_title = "- [fix] `auth` & \"quotes\" 'single' $VAR #100\nline2";
    let long_record = "- step 1: `cargo test` failed with $ERR\n- step 2: fixed \"parser\" & 100% pass\n\n```rust\nfn main() {}\n```";
    let long_result = "All tests passed (100%) — see `src/lib.rs`";

    // Via CLI flags with leading hyphens and special chars
    let (code, _out, err) = run_cmd(
        &[
            "done",
            "--project-path",
            "/tmp/proj",
            "--title",
            long_title,
            "--record",
            long_record,
            "--result",
            long_result,
        ],
        "",
        &cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");

    // Via --record-file - (stdin) and --result-file <file>
    let result_file = dir.path().join("result.md");
    std::fs::write(&result_file, "Result from file:\n- item 1\n- item 2").unwrap();
    let (code, _out, err) = run_cmd(
        &[
            "done",
            "--project-path",
            "/tmp/proj",
            "--title",
            "From file & stdin",
            "--record-file",
            "-",
            "--result-file",
            result_file.to_str().unwrap(),
        ],
        "Stdin record:\n$ echo \"hello\" 'world' #tag",
        &cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");

    // Via --json -
    let json_payload = serde_json::json!({
        "project_path": "/tmp/proj",
        "title": "From JSON",
        "record": "JSON record with\nnewlines & \"quotes\"",
        "result": "JSON result"
    })
    .to_string();
    let (code, _out, err) = run_cmd(&["done", "--json", "-"], &json_payload, &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");

    let tasks = handlers::fetch_tasks(&conn, None, None, None, None).unwrap();
    assert_eq!(tasks.len(), 3);
    let t1 = tasks.iter().find(|t| t.title == long_title).unwrap();
    assert_eq!(t1.log.as_deref(), Some(long_record));
    assert_eq!(t1.result.as_deref(), Some(long_result));
}

async fn start_test_server(db: Arc<Mutex<Connection>>) -> String {
    let app = Router::new()
        .route("/api/health", get(|| async { "ok" }))
        .route(
            "/api/projects",
            get({
                let db = db.clone();
                move |Query(q): Query<ProjectsQuery>| {
                    let db = db.clone();
                    async move {
                        let conn = db.lock().unwrap();
                        let projects =
                            handlers::fetch_projects(&conn, q.active_only.unwrap_or(false))
                                .unwrap();
                        Json(serde_json::json!({ "projects": projects }))
                    }
                }
            }),
        )
        .route(
            "/api/tasks",
            post({
                let db = db.clone();
                move |Json(req): Json<CreateTaskRequest>| {
                    let db = db.clone();
                    async move {
                        let conn = db.lock().unwrap();
                        let id = handlers::create_task(&conn, &req).unwrap();
                        Json(serde_json::json!({ "id": id }))
                    }
                }
            }),
        )
        .route(
            "/api/projects/{id}",
            put({
                let _ = db.clone();
                move |Path(_id): Path<String>| async move { Json(serde_json::json!({})) }
            })
            .delete(move |Path(_id): Path<String>| async move { Json(serde_json::json!({})) }),
        )
        .route(
            "/api/tasks/{id}",
            delete(move |Path(_id): Path<String>| async move { Json(serde_json::json!({})) }),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

#[tokio::test]
async fn remote_mode_queues_when_unreachable_and_syncs_on_push_and_done() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("server.db");
    let queue_path = dir.path().join("cli-queue.json");
    let conn = setup_db(&db_path);
    let remote_proj_id = handlers::create_project(
        &conn,
        &CreateProjectRequest {
            name: "RemoteProj".into(),
            description: None,
            path: Some("ssh://nm105/srv/remote-proj".into()),
        },
    )
    .unwrap();
    let db = Arc::new(Mutex::new(conn));

    // 1. Unreachable port -> `done` still succeeds (exit 0) and queues locally
    let offline_cfg = CliConfig {
        mode: TargetMode::RemoteApi {
            api_url: "http://127.0.0.1:1".to_string(),
            device: "nm105".to_string(),
        },
        queue_path: queue_path.clone(),
        home_dir: None,
    };

    let (code, out, err) = run_cmd(
        &[
            "done",
            "--project-path",
            "/srv/remote-proj",
            "--title",
            "Queued task 1",
            "--record",
            "Offline work 1",
            "--result",
            "Offline result 1",
        ],
        "",
        &offline_cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("queued task"));

    let (code, out, err) = run_cmd(
        &[
            "done",
            "--project-path",
            "/srv/unmatched-proj",
            "--title",
            "Queued task 2",
            "--record",
            "Offline work 2",
            "--result",
            "Offline result 2",
        ],
        "",
        &offline_cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("queued task"));

    // Check `todo queue ls`
    let (code, out, err) = run_cmd(&["queue", "ls"], "", &offline_cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("Queued task 1"));
    assert!(out.contains("ssh://nm105/srv/remote-proj"));
    assert!(out.contains("Queued task 2"));
    assert_eq!(load_queue(&queue_path).unwrap().len(), 2);

    // 2. Start server and test `todo queue push`
    let api_url = start_test_server(db.clone()).await;
    let online_cfg = CliConfig {
        mode: TargetMode::RemoteApi {
            api_url: api_url.clone(),
            device: "nm105".to_string(),
        },
        queue_path: queue_path.clone(),
        home_dir: None,
    };

    let (code, out, err) = run_cmd(&["queue", "push"], "", &online_cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("Pushed 2 task(s), 0 remaining"));
    assert!(load_queue(&queue_path).unwrap().is_empty());

    // Verify tasks on server: task 1 matched RemoteProj via ssh://nm105/srv/remote-proj, task 2 went to Unknown
    {
        let conn = db.lock().unwrap();
        let tasks = handlers::fetch_tasks(&conn, None, None, None, None).unwrap();
        assert_eq!(tasks.len(), 2);
        assert_eq!(
            tasks.iter().find(|t| t.title == "Queued task 1").unwrap().project_id.as_deref(),
            Some(remote_proj_id.as_str())
        );
        assert_eq!(
            tasks.iter().find(|t| t.title == "Queued task 2").unwrap().project_id.as_deref(),
            Some(UNKNOWN_PROJECT_ID)
        );
    }

    // 3. Enqueue another task while offline, then call `done` while online -> auto-pushes queue!
    let (code, _, err) = run_cmd(
        &[
            "done",
            "--project-path",
            "/srv/remote-proj",
            "--title",
            "Queued task 3",
            "--record",
            "Offline work 3",
            "--result",
            "Offline result 3",
        ],
        "",
        &offline_cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    assert_eq!(load_queue(&queue_path).unwrap().len(), 1);

    let (code, out, err) = run_cmd(
        &[
            "done",
            "--project-path",
            "/srv/remote-proj",
            "--title",
            "Online task 4",
            "--record",
            "Online work 4",
            "--result",
            "Online result 4",
        ],
        "",
        &online_cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("Queue sync: pushed 1, remaining 0"));
    assert!(load_queue(&queue_path).unwrap().is_empty());

    let conn = db.lock().unwrap();
    let tasks = handlers::fetch_tasks(&conn, None, None, None, None).unwrap();
    assert_eq!(tasks.len(), 4);
}

#[tokio::test]
async fn health_check_works_in_local_and_remote_modes() {
    let dir = TempDir::new().unwrap();
    let missing_db = dir.path().join("missing.db");
    let queue_path = dir.path().join("cli-queue.json");

    // 1. Local missing DB -> exit 1
    let missing_cfg = CliConfig {
        mode: TargetMode::LocalDb {
            db_path: missing_db.clone(),
        },
        queue_path: queue_path.clone(),
        home_dir: None,
    };
    let (code, out, err) = run_cmd(&["--health"], "", &missing_cfg).await;
    assert_eq!(code, 1);
    assert!(out.contains("mode: local"));
    assert!(err.contains("status: error"));

    // 2. Local valid DB -> exit 0
    let db_path = dir.path().join("todo.db");
    let conn = setup_db(&db_path);
    let local_cfg = CliConfig {
        mode: TargetMode::LocalDb { db_path },
        queue_path: queue_path.clone(),
        home_dir: None,
    };
    let (code, out, err) = run_cmd(&["--health"], "", &local_cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("status: ok (projects=0, tasks=0)"));

    // 3. Remote unreachable -> exit 1
    let offline_cfg = CliConfig {
        mode: TargetMode::RemoteApi {
            api_url: "http://127.0.0.1:1".into(),
            device: "nm105".into(),
        },
        queue_path: queue_path.clone(),
        home_dir: None,
    };
    let (code, out, err) = run_cmd(&["--health"], "", &offline_cfg).await;
    assert_eq!(code, 1);
    assert!(out.contains("mode: remote"));
    assert!(err.contains("status: error"));

    // 4. Remote reachable -> exit 0
    let api_url = start_test_server(Arc::new(Mutex::new(conn))).await;
    let online_cfg = CliConfig {
        mode: TargetMode::RemoteApi {
            api_url,
            device: "nm105".into(),
        },
        queue_path,
        home_dir: None,
    };
    let (code, out, err) = run_cmd(&["--health"], "", &online_cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("status: ok"));
}

#[tokio::test]
async fn help_hides_env_when_configured() {
    let dir = TempDir::new().unwrap();
    let missing_db = dir.path().join("missing.db");
    let queue_path = dir.path().join("cli-queue.json");

    // 1. Unconfigured (missing local DB) -> includes ENV hints
    let unconfigured = CliConfig {
        mode: TargetMode::LocalDb {
            db_path: missing_db.clone(),
        },
        queue_path: queue_path.clone(),
        home_dir: None,
    };
    let (code, out, _err) = run_cmd(&["--help"], "", &unconfigured).await;
    assert_eq!(code, 0);
    assert!(out.contains("USAGE:"));
    assert!(out.contains("ENV:"));
    assert!(out.contains("TODO_API_URL"));

    // 2. Configured (existing local DB) -> omits ENV hints
    let db_path = dir.path().join("todo.db");
    setup_db(&db_path);
    let configured_local = CliConfig {
        mode: TargetMode::LocalDb { db_path },
        queue_path: queue_path.clone(),
        home_dir: None,
    };
    let (code, out, _err) = run_cmd(&["--help"], "", &configured_local).await;
    assert_eq!(code, 0);
    assert!(out.contains("USAGE:"));
    assert!(!out.contains("ENV:"));
    assert!(!out.contains("TODO_API_URL"));

    // 3. Configured (remote mode) -> omits ENV hints for subcommand help too
    let configured_remote = CliConfig {
        mode: TargetMode::RemoteApi {
            api_url: "http://127.0.0.1:8090".into(),
            device: "nm105".into(),
        },
        queue_path,
        home_dir: None,
    };
    let (code, out, _err) = run_cmd(&["done", "--help"], "", &configured_remote).await;
    assert_eq!(code, 0);
    assert!(out.contains("DONE OPTIONS:"));
    assert!(!out.contains("ENV:"));
}
