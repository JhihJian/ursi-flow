use axum::{
    extract::{Path, Query},
    routing::{get, put},
    Json, Router,
};
use rusqlite::Connection;
use std::io::Cursor;
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use todo_cli::config::{CliConfig, TargetMode};
use todo_cli::queue::load_queue;
use todo_cli::run_cli_with_config;
use todo_web_server::handlers::{self, ProjectsQuery, SearchTasksQuery, TasksQuery, UNKNOWN_PROJECT_ID};
use todo_web_server::models::{
    CreateProjectRequest, CreateTaskRequest, UpdateProjectRequest, UpdateTaskRequest,
};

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
            })
            .post({
                let db = db.clone();
                move |Json(req): Json<CreateProjectRequest>| {
                    let db = db.clone();
                    async move {
                        let conn = db.lock().unwrap();
                        let id = handlers::create_project(&conn, &req).unwrap();
                        Json(serde_json::json!({ "id": id }))
                    }
                }
            }),
        )
        .route(
            "/api/tasks",
            get({
                let db = db.clone();
                move |Query(q): Query<TasksQuery>| {
                    let db = db.clone();
                    async move {
                        let conn = db.lock().unwrap();
                        let tasks = handlers::fetch_tasks(
                            &conn,
                            q.project.as_deref(),
                            q.status.as_deref(),
                            q.period.as_deref(),
                            q.dates.as_deref(),
                        )
                        .unwrap();
                        Json(serde_json::json!({ "tasks": tasks }))
                    }
                }
            })
            .post({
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
            "/api/tasks/search",
            get({
                let db = db.clone();
                move |Query(q): Query<SearchTasksQuery>| {
                    let db = db.clone();
                    async move {
                        let conn = db.lock().unwrap();
                        let hits = handlers::search_tasks_with_conn(
                            &conn,
                            &q.q,
                            q.project.as_deref(),
                            q.status.as_deref(),
                            q.limit.unwrap_or(5),
                        )
                        .unwrap();
                        Json(serde_json::json!({ "hits": hits }))
                    }
                }
            }),
        )
        .route(
            "/api/projects/{id}",
            put({
                let db = db.clone();
                move |Path(id): Path<String>, Json(req): Json<UpdateProjectRequest>| {
                    let db = db.clone();
                    async move {
                        let conn = db.lock().unwrap();
                        handlers::update_project(&conn, &id, &req).unwrap();
                        Json(serde_json::json!({ "success": true }))
                    }
                }
            })
            .delete({
                let db = db.clone();
                move |Path(id): Path<String>| {
                    let db = db.clone();
                    async move {
                        let conn = db.lock().unwrap();
                        handlers::delete_project(&conn, &id).unwrap();
                        Json(serde_json::json!({ "success": true }))
                    }
                }
            }),
        )
        .route(
            "/api/tasks/{id}",
            put({
                let db = db.clone();
                move |Path(id): Path<String>, Json(req): Json<UpdateTaskRequest>| {
                    let db = db.clone();
                    async move {
                        let conn = db.lock().unwrap();
                        handlers::update_task(&conn, &id, &req).unwrap();
                        Json(serde_json::json!({ "success": true }))
                    }
                }
            })
            .delete({
                let db = db.clone();
                move |Path(id): Path<String>| {
                    let db = db.clone();
                    async move {
                        let conn = db.lock().unwrap();
                        handlers::delete_task(&conn, &id).unwrap();
                        Json(serde_json::json!({ "success": true }))
                    }
                }
            }),
        )
        .route(
            "/api/tasks/{id}/neighbors",
            get({
                let db = db.clone();
                move |Path(id): Path<String>| {
                    let db = db.clone();
                    async move {
                        let conn = db.lock().unwrap();
                        let nb = todo_core::task_neighbors(&conn, &id).unwrap();
                        Json(nb)
                    }
                }
            }),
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
async fn local_mode_query_update_relations_merge_and_delete() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("todo.db");
    let queue_path = dir.path().join("cli-queue.json");
    let _conn = setup_db(&db_path);

    let cfg = CliConfig {
        mode: TargetMode::LocalDb {
            db_path: db_path.clone(),
        },
        queue_path,
        home_dir: None,
    };

    // 1. project create / ls / update
    let (code, out, err) = run_cmd(
        &[
            "project",
            "create",
            "--name",
            "alpha",
            "--path",
            "file:///tmp/alpha",
            "--json-out",
        ],
        "",
        &cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    let created_proj: serde_json::Value = serde_json::from_str(&out).unwrap();
    let proj_id = created_proj["id"].as_str().unwrap().to_string();

    let (code, out, err) = run_cmd(&["project", "ls", "--json"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("alpha"));

    let (code, out, err) = run_cmd(
        &["project", "update", &proj_id, "--description", "Main proj", "--json-out"],
        "",
        &cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("Main proj"));

    // 2. Create granular tasks (two in unknown, two in alpha)
    for (path, title, rec, res) in [
        ("/tmp/unknown-a", "实现按钮点击", "加了 onClick", "按钮可点"),
        ("/tmp/unknown-b", "补齐按钮样式", "加了 CSS", "样式对齐"),
        ("/tmp/alpha", "联调保存接口", "调用 POST", "联调通过"),
        ("/tmp/alpha", "子验证步骤", "跑了一遍用例", "验证完成"),
    ] {
        let (code, _, err) = run_cmd(
            &[
                "done",
                "--project-path",
                path,
                "--title",
                title,
                "--record",
                rec,
                "--result",
                res,
            ],
            "",
            &cfg,
        )
        .await;
        assert_eq!(code, 0, "stderr: {err}");
    }

    // 3. ls --json & show
    let (code, out, err) = run_cmd(&["ls", "--json"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let tasks: Vec<serde_json::Value> = serde_json::from_str(&out).unwrap();
    assert_eq!(tasks.len(), 4);
    let id_of = |title: &str| -> String {
        tasks
            .iter()
            .find(|t| t["title"] == title)
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string()
    };
    let t1 = id_of("实现按钮点击");
    let t2 = id_of("补齐按钮样式");
    let t3 = id_of("联调保存接口");
    let t4 = id_of("子验证步骤");

    let (code, out, err) = run_cmd(&["show", &t1, "--json"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("加了 onClick"));

    // 4. update: move t1/t2 from unknown to alpha, set pre_id / parent_id relations
    let (code, _, err) = run_cmd(
        &["update", &t1, "--project", "alpha", "--priority", "high"],
        "",
        &cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    let (code, _, err) = run_cmd(
        &["update", &t2, "--project", &proj_id, "--pre", &t1],
        "",
        &cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    let (code, _, err) = run_cmd(&["update", &t3, "--pre", &t2], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let (code, _, err) = run_cmd(&["update", &t4, "--parent", &t2], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");

    // Filter by project name & status
    let (code, out, err) = run_cmd(
        &["ls", "--project", "alpha", "--status", "done", "--json"],
        "",
        &cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    let alpha_tasks: Vec<serde_json::Value> = serde_json::from_str(&out).unwrap();
    assert_eq!(alpha_tasks.len(), 4);

    // 5. merge --dry-run then actual merge t2 into t1 with intent-level title
    let (code, out, err) = run_cmd(
        &[
            "merge",
            "--into",
            &t1,
            &t2,
            "--title",
            "完成表单交互与样式",
            "--dry-run",
            "--json-out",
        ],
        "",
        &cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    let dry_out: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(dry_out["dry_run"], true);
    assert_eq!(dry_out["plan"]["redirects"].as_array().unwrap().len(), 2);

    let (code, _, err) = run_cmd(
        &[
            "merge",
            "--into",
            &t1,
            &t2,
            "--title",
            "完成表单交互与样式",
        ],
        "",
        &cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");

    // t2 should be deleted; t1 updated; t3.pre_id == t1; t4.parent_id == t1
    let (code, out, err) = run_cmd(&["show", &t1, "--json"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let t1_after: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(t1_after["title"], "完成表单交互与样式");
    assert!(t1_after["log"].as_str().unwrap().contains("补齐按钮样式"));

    let (code, out, err) = run_cmd(&["show", &t3, "--json"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let t3_after: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(t3_after["pre_id"], t1);

    let (code, out, err) = run_cmd(&["show", &t4, "--json"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let t4_after: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(t4_after["parent_id"], t1);

    // 6. Clear relation with `--parent none` and delete t1 via `rm` (clears t3.pre_id)
    let (code, _, err) = run_cmd(&["update", &t4, "--parent", "none"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let (code, out, err) = run_cmd(&["show", &t4, "--json"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let t4_cleared: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert!(t4_cleared.get("parent_id").is_none() || t4_cleared["parent_id"].is_null());

    let (code, _, err) = run_cmd(&["rm", &t1], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let (code, out, err) = run_cmd(&["show", &t3, "--json"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let t3_cleared: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert!(t3_cleared.get("pre_id").is_none() || t3_cleared["pre_id"].is_null());
}

#[tokio::test]
async fn remote_mode_query_update_relations_merge_and_delete() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("todo.db");
    let queue_path = dir.path().join("cli-queue.json");
    let conn = setup_db(&db_path);
    let db = Arc::new(Mutex::new(conn));
    let api_url = start_test_server(db.clone()).await;

    let cfg = CliConfig {
        mode: TargetMode::RemoteApi {
            api_url,
            device: "nm105".to_string(),
        },
        queue_path,
        home_dir: None,
    };

    // Create project & 3 tasks via CLI
    let (code, out, err) = run_cmd(
        &[
            "project",
            "create",
            "--name",
            "beta",
            "--path",
            "ssh://nm105/srv/beta",
            "--json-out",
        ],
        "",
        &cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    let proj_json: serde_json::Value = serde_json::from_str(&out).unwrap();
    let proj_id = proj_json["id"].as_str().unwrap().to_string();

    for (title, rec, res) in [
        ("细节一", "log 1", "res 1"),
        ("细节二", "log 2", "res 2"),
        ("后续任务", "log 3", "res 3"),
    ] {
        let (code, _, err) = run_cmd(
            &[
                "done",
                "--project-path",
                "/srv/beta",
                "--title",
                title,
                "--record",
                rec,
                "--result",
                res,
            ],
            "",
            &cfg,
        )
        .await;
        assert_eq!(code, 0, "stderr: {err}");
    }

    let (code, out, err) = run_cmd(&["ls", "--project", &proj_id, "--json"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let tasks: Vec<serde_json::Value> = serde_json::from_str(&out).unwrap();
    assert_eq!(tasks.len(), 3);
    let id_of = |title: &str| -> String {
        tasks
            .iter()
            .find(|t| t["title"] == title)
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string()
    };
    let t1 = id_of("细节一");
    let t2 = id_of("细节二");
    let t3 = id_of("后续任务");

    // Set t3.parent_id = t2, then merge t2 into t1
    let (code, _, err) = run_cmd(&["update", &t3, "--parent", &t2], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");

    let (code, _, err) = run_cmd(
        &["merge", "--into", &t1, &t2, "--title", "意图级主任务"],
        "",
        &cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");

    let (code, out, err) = run_cmd(&["show", &t3, "--json"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let t3_after: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(t3_after["parent_id"], t1);

    // Clear parent_id and rm t1
    let (code, _, err) = run_cmd(&["update", &t3, "--parent", "none"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let (code, _, err) = run_cmd(&["rm", &t1], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");

    let (code, out, err) = run_cmd(&["ls", "--json"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let remaining: Vec<serde_json::Value> = serde_json::from_str(&out).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0]["id"], t3);
}

#[tokio::test]
async fn ursi_id_allocation_and_neighbors_in_local_and_remote_modes() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("todo.db");
    let queue_path = dir.path().join("cli-queue.json");
    let conn = setup_db(&db_path);
    let db = Arc::new(Mutex::new(conn));

    let local_cfg = CliConfig {
        mode: TargetMode::LocalDb {
            db_path: db_path.clone(),
        },
        queue_path: queue_path.clone(),
        home_dir: None,
    };

    // Create root task -> "1"
    let (code, out, err) = run_cmd(
        &[
            "done",
            "--project-path",
            "/tmp/p",
            "--title",
            "Root intent",
            "--record",
            "r1",
            "--result",
            "ok1",
        ],
        "",
        &local_cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("Created done task 1 "));

    // Create child task with --parent 1 -> "1a"
    let (code, out, err) = run_cmd(
        &[
            "done",
            "--project-path",
            "/tmp/p",
            "--parent",
            "1",
            "--title",
            "Sub step",
            "--record",
            "r1a",
            "--result",
            "ok1a",
        ],
        "",
        &local_cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("Created done task 1a "));

    // Create adjacent task with --pre 1 -> "1A"
    let (code, out, err) = run_cmd(
        &[
            "done",
            "--project-path",
            "/tmp/p",
            "--pre",
            "1",
            "--title",
            "Next intent",
            "--record",
            "r2",
            "--result",
            "ok2",
        ],
        "",
        &local_cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("Created done task 1A "));

    // Check `todo neighbors 1 --json` in local mode
    let (code, out, err) = run_cmd(&["neighbors", "1", "--json"], "", &local_cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let nb_local: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(nb_local["congeners"], serde_json::json!(["1a"]));
    assert_eq!(nb_local["adjacents"], serde_json::json!(["1A"]));

    // Verify remote mode `todo done --parent 1` -> "1b" and `todo neighbors 1`
    let api_url = start_test_server(db).await;
    let remote_cfg = CliConfig {
        mode: TargetMode::RemoteApi {
            api_url,
            device: "nm105".to_string(),
        },
        queue_path,
        home_dir: None,
    };

    let (code, out, err) = run_cmd(
        &[
            "done",
            "--project-path",
            "/tmp/p",
            "--parent",
            "1",
            "--title",
            "Sub step 2",
            "--record",
            "r1b",
            "--result",
            "ok1b",
        ],
        "",
        &remote_cfg,
    )
    .await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("Created done task 1b "));

    let (code, out, err) = run_cmd(&["neighbors", "1", "--json"], "", &remote_cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let nb_remote: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(nb_remote["congeners"], serde_json::json!(["1a", "1b"]));
    assert_eq!(nb_remote["adjacents"], serde_json::json!(["1A"]));
}

#[tokio::test]
async fn search_and_submit_in_local_and_remote_modes() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("todo.db");
    let queue_path = dir.path().join("cli-queue.json");
    let conn = setup_db(&db_path);
    let db = Arc::new(Mutex::new(conn));

    let local_cfg = CliConfig {
        mode: TargetMode::LocalDb {
            db_path: db_path.clone(),
        },
        queue_path: queue_path.clone(),
        home_dir: None,
    };

    // 1. Batch submit with --dry-run (should not persist)
    let ops_json = serde_json::json!({
        "ops": [
            {
                "op": "create",
                "tempId": "$root",
                "title": "重构登录认证流程",
                "status": "done",
                "record": "梳理 OAuth 回调",
                "result": "完成登录认证重构"
            },
            {
                "op": "create",
                "tempId": "$sub1",
                "title": "修复 Token 刷新边界",
                "status": "done",
                "parentId": "$root",
                "record": "补充过期时间判断",
                "result": "边界测试通过"
            },
            {
                "op": "create",
                "tempId": "$sub2",
                "title": "补充认证单测",
                "status": "done",
                "parentId": "$root",
                "record": "新增 3 个测试",
                "result": "覆盖率提升"
            }
        ]
    })
    .to_string();

    let (code, out, err) =
        run_cmd(&["submit", "--dry-run", "--json-out", "-"], &ops_json, &local_cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let dry: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(dry["dryRun"], true);
    assert_eq!(dry["assignedIds"]["$root"], "1");
    assert_eq!(dry["assignedIds"]["$sub1"], "1a");
    assert_eq!(dry["assignedIds"]["$sub2"], "1b");

    // Verify DB still empty after dry-run
    let (code, out, err) = run_cmd(&["ls", "--json"], "", &local_cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    assert_eq!(serde_json::from_str::<Vec<serde_json::Value>>(&out).unwrap().len(), 0);

    // 2. Real submit in local mode
    let (code, out, err) =
        run_cmd(&["submit", "--json-out", "-"], &ops_json, &local_cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let committed: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(committed["dryRun"], false);
    assert_eq!(committed["operationsApplied"], 3);

    // 3. Local BM25 search with ursi-id neighbors
    let (code, out, err) = run_cmd(&["search", "登录认证", "--json"], "", &local_cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let hits: Vec<serde_json::Value> = serde_json::from_str(&out).unwrap();
    assert!(!hits.is_empty());
    assert_eq!(hits[0]["id"], "1");
    assert_eq!(hits[0]["neighbors"]["congeners"], serde_json::json!(["1a", "1b"]));

    // 4. Remote mode: search & submit merge + cycle detection
    let api_url = start_test_server(db).await;
    let remote_cfg = CliConfig {
        mode: TargetMode::RemoteApi {
            api_url,
            device: "nm105".to_string(),
        },
        queue_path,
        home_dir: None,
    };

    let (code, out, err) = run_cmd(&["search", "Token", "--json"], "", &remote_cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let remote_hits: Vec<serde_json::Value> = serde_json::from_str(&out).unwrap();
    assert_eq!(remote_hits[0]["id"], "1a");

    // Cycle should be rejected on dry-run
    let cycle_json = serde_json::json!({
        "ops": [
            { "op": "update", "id": "1", "parentId": "1a" }
        ]
    })
    .to_string();
    let (code, _, err) =
        run_cmd(&["submit", "--dry-run", "-"], &cycle_json, &remote_cfg).await;
    assert_ne!(code, 0);
    assert!(err.contains("Cycle detected"));

    // Remote submit: merge 1a and 1b into 1
    let merge_json = serde_json::json!({
        "ops": [
            { "op": "merge", "into": "1", "sources": ["1a", "1b"], "title": "完成登录认证重构与测试" }
        ]
    })
    .to_string();
    let (code, _, err) = run_cmd(&["submit", "-"], &merge_json, &remote_cfg).await;
    assert_eq!(code, 0, "stderr: {err}");

    let (code, out, err) = run_cmd(&["ls", "--json"], "", &remote_cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let final_tasks: Vec<serde_json::Value> = serde_json::from_str(&out).unwrap();
    assert_eq!(final_tasks.len(), 1);
    assert_eq!(final_tasks[0]["title"], "完成登录认证重构与测试");
}

#[tokio::test]
async fn tree_roots_and_reindex_legacy_ids() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("todo.db");
    let queue_path = dir.path().join("cli-queue.json");
    let conn = setup_db(&db_path);

    // Seed legacy 8-char hex IDs with foreign keys enabled (like real todo.db)
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;
         INSERT INTO tasks (id, title, created_at, status, priority) VALUES
            ('61394678', 'Root Intent', '2026-12-01T00:00:00Z', 'done', 'medium'),
            ('abcd1234', 'Sub Step', '2026-12-01T01:00:00Z', 'done', 'medium'),
            ('ef567890', 'Second Root', '2026-12-01T02:00:00Z', 'pending', 'high');
         UPDATE tasks SET parent_id = '61394678' WHERE id = 'abcd1234';
         UPDATE tasks SET pre_id = '61394678' WHERE id = 'ef567890';",
    )
    .unwrap();

    let cfg = CliConfig {
        mode: TargetMode::LocalDb { db_path },
        queue_path,
        home_dir: None,
    };

    // 1. `todo ls --roots` only returns top-level tasks
    let (code, out, err) = run_cmd(&["ls", "--roots", "--json"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let roots: Vec<serde_json::Value> = serde_json::from_str(&out).unwrap();
    assert_eq!(roots.len(), 2);

    // 2. `todo tree` renders hierarchy
    let (code, out, err) = run_cmd(&["tree"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.contains("[61394678] (done) Root Intent"));
    assert!(out.contains("└─ [abcd1234] (done) Sub Step"));

    // 3. `todo reindex --dry-run` previews without modifying DB
    let (code, out, err) = run_cmd(&["reindex", "--dry-run", "--json-out"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let dry: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(dry["dryRun"], true);
    assert_eq!(dry["total"], 3);

    // 4. Real `todo reindex` converts all legacy IDs to clean ursi-id and preserves parent_id / pre_id
    let (code, out, err) = run_cmd(&["reindex", "--json-out"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let outcome: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(outcome["dryRun"], false);
    assert_eq!(outcome["total"], 3);

    let (code, out, err) = run_cmd(&["tree", "--json"], "", &cfg).await;
    assert_eq!(code, 0, "stderr: {err}");
    let tree: Vec<serde_json::Value> = serde_json::from_str(&out).unwrap();
    assert_eq!(tree.len(), 2);
    assert!(tree.iter().any(|n| n["id"] == "1" && n["children"][0]["id"] == "1a"));
    assert!(tree.iter().any(|n| n["id"] == "2" && n["preId"] == "1"));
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
    assert!(out.contains("OPTIONS FOR `done`:"));
    assert!(!out.contains("ENV:"));
}
