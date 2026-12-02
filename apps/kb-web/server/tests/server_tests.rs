use std::fs;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use kb_engine::{create_kb_engine, path_to_file_uri, KbEngineOptions};
use kb_server::{build_router, AppState};
use tempfile::TempDir;
use tower::ServiceExt;

async fn body_json(resp: axum::response::Response) -> serde_json::Value {
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn test_http_contract_routes_and_static_spa_fallback() {
    let repo_a = TempDir::new().unwrap();
    let repo_b = TempDir::new().unwrap();
    let static_dir = TempDir::new().unwrap();
    fs::write(static_dir.path().join("index.html"), "<html>kb-spa</html>").unwrap();
    fs::write(static_dir.path().join("asset.js"), "console.log('kb')").unwrap();

    let uri_a = path_to_file_uri(repo_a.path()).unwrap();
    let uri_b = path_to_file_uri(repo_b.path()).unwrap();

    let engine = create_kb_engine(KbEngineOptions::new(uri_a.clone())).unwrap();
    let state = AppState::from_engine(engine, false);
    let app = build_router(state, Some(static_dir.path()));

    // 1. GET /api/health & GET /api/config
    let res = app
        .clone()
        .oneshot(Request::builder().uri("/api/health").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let json = body_json(res).await;
    assert_eq!(json["ok"], true);
    assert_eq!(json["initialized"], false);
    assert_eq!(json["locationUri"], uri_a);

    // 2. PUT /api/config invalid ssh:// -> 400 E_INVALID_LOCATION
    let bad_cfg = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri("/api/config")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"locationUri":"ssh://host/data/kb"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad_cfg.status(), StatusCode::BAD_REQUEST);
    let bad_cfg_json = body_json(bad_cfg).await;
    assert_eq!(bad_cfg_json["error"]["code"], "E_INVALID_LOCATION");

    // 3. PUT /api/config valid repo_b -> 200
    let ok_cfg = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri("/api/config")
                .header("content-type", "application/json")
                .body(Body::from(format!(r#"{{"locationUri":"{uri_b}"}}"#)))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ok_cfg.status(), StatusCode::OK);
    let ok_cfg_json = body_json(ok_cfg).await;
    assert_eq!(ok_cfg_json["locationUri"], uri_b);

    // 4. POST /api/init -> 200
    let init_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/init")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(init_res.status(), StatusCode::OK);
    let init_json = body_json(init_res).await;
    assert_eq!(init_json["initialized"], true);
    let head_sha = init_json["headSha"].as_str().unwrap().to_string();

    // 5. POST /api/commit dryRun: true -> 200 status=dry_run
    let dry_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/commit")
                .header("content-type", "application/json")
                .body(Body::from(format!(
                    r#"{{
                        "baseSha": "{head_sha}",
                        "author": "agent:http",
                        "rationale": "dry run",
                        "dryRun": true,
                        "ops": [{{
                            "op": "create_card",
                            "tempId": "$c1",
                            "card": {{
                                "title": "HTTP卡片",
                                "cues": ["HttpCue"],
                                "refs": [],
                                "body": "短正文"
                            }}
                        }}]
                    }}"#
                )))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(dry_res.status(), StatusCode::OK);
    let dry_json = body_json(dry_res).await;
    assert_eq!(dry_json["status"], "dry_run");
    assert_eq!(dry_json["dryRun"], true);
    assert_eq!(dry_json["assignedIds"]["$c1"], "1");
    assert!(!dry_json["issues"].as_array().unwrap().is_empty());

    // 6. POST /api/commit real -> 200 committed (with aliases for alias lookup test)
    let commit_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/commit")
                .header("content-type", "application/json")
                .body(Body::from(
                    r#"{
                        "author": "agent:http",
                        "rationale": "commit card 1",
                        "dryRun": false,
                        "ops": [{
                            "op": "create_card",
                            "tempId": "$c1",
                            "card": {
                                "title": "HTTP正式卡",
                                "cues": ["HttpCue", "FakeIP"],
                                "refs": [],
                                "aliases": ["legacy-1"],
                                "body": "这是一段完整的原子知识论述正文，用于验证 HTTP 接口提交与多维查询、引文脉络、校验提示与静态托管的正确性。"
                            }
                        }]
                    }"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(commit_res.status(), StatusCode::OK);
    let commit_json = body_json(commit_res).await;
    assert_eq!(commit_json["status"], "committed");
    assert_eq!(commit_json["assignedIds"]["$c1"], "1");

    // 7. GET /api/cards & GET /api/cards/1 & alias GET /api/cards/legacy-1 & 404
    let cards_res = app
        .clone()
        .oneshot(Request::builder().uri("/api/cards").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(cards_res.status(), StatusCode::OK);
    let cards_json = body_json(cards_res).await;
    assert_eq!(cards_json["cards"].as_array().unwrap().len(), 1);
    assert_eq!(cards_json["cards"][0]["id"], "1");
    assert!(cards_json["cards"][0]["supersededBy"].is_null());

    let detail_res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/cards/legacy-1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(detail_res.status(), StatusCode::OK);
    let detail_json = body_json(detail_res).await;
    assert_eq!(detail_json["card"]["id"], "1");

    let not_found_res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/cards/999")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(not_found_res.status(), StatusCode::NOT_FOUND);
    let nf_json = body_json(not_found_res).await;
    assert_eq!(nf_json["error"]["code"], "E_CARD_NOT_FOUND");

    // 8. GET /api/search & GET /api/check
    let search_res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/search?q=FakeIP&limit=10")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(search_res.status(), StatusCode::OK);
    let search_json = body_json(search_res).await;
    assert_eq!(search_json["hits"].as_array().unwrap().len(), 1);
    assert_eq!(search_json["hits"][0]["card"]["id"], "1");

    let check_res = app
        .clone()
        .oneshot(Request::builder().uri("/api/check").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(check_res.status(), StatusCode::OK);

    // 9. POST /api/commit validation failure -> 409 E_VALIDATION_FAILED
    let err_commit = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/commit")
                .header("content-type", "application/json")
                .body(Body::from(
                    r#"{
                        "author": "agent:http",
                        "rationale": "broken ref",
                        "ops": [{
                            "op": "create_card",
                            "card": { "title": "断链", "refs": ["404"], "body": "x" }
                        }]
                    }"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(err_commit.status(), StatusCode::CONFLICT);
    let err_json = body_json(err_commit).await;
    assert_eq!(err_json["error"]["code"], "E_VALIDATION_FAILED");
    assert!(!err_json["error"]["issues"].as_array().unwrap().is_empty());

    // 10. Static file & SPA fallback
    let asset_res = app
        .clone()
        .oneshot(Request::builder().uri("/asset.js").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(asset_res.status(), StatusCode::OK);
    let spa_res = app
        .clone()
        .oneshot(Request::builder().uri("/cards/1").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(spa_res.status(), StatusCode::OK);
    let spa_bytes = axum::body::to_bytes(spa_res.into_body(), usize::MAX)
        .await
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&spa_bytes), "<html>kb-spa</html>");

    // 11. HTTP MCP endpoint (/api/mcp & /mcp)
    let mcp_init = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/mcp")
                .header("content-type", "application/json")
                .body(Body::from(
                    r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(mcp_init.status(), StatusCode::OK);
    let mcp_init_json = body_json(mcp_init).await;
    assert_eq!(mcp_init_json["result"]["serverInfo"]["name"], "kb-mcp");

    let mcp_notif = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/mcp")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(mcp_notif.status(), StatusCode::ACCEPTED);

    let mcp_search = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/mcp")
                .header("content-type", "application/json")
                .body(Body::from(
                    r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"kb_search","arguments":{"query":"FakeIP"}}}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(mcp_search.status(), StatusCode::OK);
    let mcp_search_json = body_json(mcp_search).await;
    assert_eq!(mcp_search_json["result"]["isError"], false);
    assert_eq!(
        mcp_search_json["result"]["structuredContent"]["hits"][0]["card"]["id"],
        "1"
    );

    let mcp_get = app
        .clone()
        .oneshot(Request::builder().uri("/api/mcp").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(mcp_get.status(), StatusCode::METHOD_NOT_ALLOWED);
}
