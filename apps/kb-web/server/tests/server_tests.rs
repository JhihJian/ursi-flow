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

#[tokio::test]
async fn test_hook_memory_loop_and_robustness() {
    use kb_engine::{CommitInput, CommitOp, KbEngine, NewCardDraft};
    use kb_server::hooks::{HookExtractor, TurnTranscriptSlice};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::time::{sleep, Duration};

    struct MockExtractor {
        calls: AtomicUsize,
    }

    impl HookExtractor for MockExtractor {
        fn extract(&self, engine: &KbEngine, slice: &TurnTranscriptSlice) -> Result<String, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let input = CommitInput {
                base_sha: None,
                author: "agent:hook".to_string(),
                rationale: format!("沉淀回合 {}", slice.turn_id),
                idempotency_key: Some(format!("hook-{}-{}", slice.conversation_id, slice.turn_id)),
                ops: vec![CommitOp::CreateCard {
                    temp_id: Some("$c1".to_string()),
                    relation: None,
                    card: NewCardDraft {
                        title: "Hook 异步沉淀的排障结论".to_string(),
                        cues: vec!["Hook".to_string(), "Transcript".to_string()],
                        refs: vec![],
                        body: "通过 turn-start 锚定 stepIndex 并在 Stop 异步入队，可在不阻塞前台交互的前提下完成知识卡片的查重、校验与入盒。".to_string(),
                        created: None,
                        aliases: vec![],
                    },
                }],
            };
            let res = engine
                .commit(input, false)
                .map_err(|e| format!("{}: {}", e.code, e.message))?;
            Ok(format!("committed:{}", res.assigned_ids.get("$c1").cloned().unwrap_or_default()))
        }
    }

    let dir = TempDir::new().unwrap();
    let uri = path_to_file_uri(dir.path()).unwrap();
    let engine = create_kb_engine(KbEngineOptions::new(uri)).unwrap();
    engine.init_repo().unwrap();

    let extractor = Arc::new(MockExtractor {
        calls: AtomicUsize::new(0),
    });
    let state = AppState::from_engine_with_extractor(engine, false, extractor.clone());
    let app = build_router(state, None);

    let transcript_path = dir.path().join("transcript.jsonl");
    std::fs::write(
        &transcript_path,
        concat!(
            "{\"step_index\":1,\"type\":\"USER_INPUT\",\"source\":\"USER_EXPLICIT\",\"status\":\"DONE\",\"content\":\"你好\"}\n",
            "{\"step_index\":2,\"type\":\"PLANNER_RESPONSE\",\"source\":\"MODEL\",\"status\":\"DONE\",\"content\":\"你好！\"}\n",
            "{\"step_index\":3,\"type\":\"USER_INPUT\",\"source\":\"USER_EXPLICIT\",\"status\":\"DONE\",\"content\":\"排查端口冲突\"}\n",
            "{\"step_index\":4,\"type\":\"RUN_COMMAND\",\"source\":\"TOOL\",\"status\":\"DONE\",\"content\":\"lsof -i :8098\"}\n",
            "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\",\"source\":\"MODEL\",\"status\":\"DONE\",\"content\":\"已定位端口占用原因\"}\n"
        ),
    )
    .unwrap();
    let t_str = transcript_path.to_str().unwrap();

    // 1. 首次有效回合（噪音回合 step 1）：注入提醒 injectReminder: true
    let start1 = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/hooks/turn-start")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({
                        "conversationId": "conv-1",
                        "transcriptPath": t_str,
                        "stepIndex": 1,
                        "promptDigest": "digest-1",
                        "cwd": "/tmp/ws"
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(start1.status(), StatusCode::OK);
    let start1_json = body_json(start1).await;
    assert_eq!(start1_json["recorded"], true);
    assert_eq!(start1_json["injectReminder"], true);

    // 同一 stepIndex 重复 PreInvocation 去重
    let start1_dup = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/hooks/turn-start")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({
                        "conversationId": "conv-1",
                        "transcriptPath": t_str,
                        "stepIndex": 1,
                        "promptDigest": "digest-1",
                        "cwd": "/tmp/ws"
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    let start1_dup_json = body_json(start1_dup).await;
    assert_eq!(start1_dup_json["recorded"], false);
    assert_eq!(start1_dup_json["injectReminder"], false);

    // promptDigest 不匹配时 Stop 拒绝入队
    let stop_mismatch = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/hooks/turn-stop")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({
                        "conversationId": "conv-1",
                        "transcriptPath": t_str,
                        "cwd": "/tmp/ws",
                        "lastUserInputDigest": "wrong-digest"
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stop_mismatch.status(), StatusCode::ACCEPTED);
    let stop_mismatch_json = body_json(stop_mismatch).await;
    assert_eq!(stop_mismatch_json["queued"], false);
    assert_eq!(stop_mismatch_json["reason"], "prompt_digest_mismatch");

    // 2. /compact 重置后，下一次有效回合重新注入提醒
    let compact_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/hooks/turn-start")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({
                        "conversationId": "conv-1",
                        "transcriptPath": t_str,
                        "stepIndex": 2,
                        "promptDigest": "compact",
                        "isCompact": true,
                        "cwd": "/tmp/ws"
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(compact_res.status(), StatusCode::OK);

    // 3. 实质回合 step 3：注入提醒并触发异步提炼落卡
    let start3 = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/hooks/turn-start")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({
                        "conversationId": "conv-1",
                        "transcriptPath": t_str,
                        "stepIndex": 3,
                        "promptDigest": "digest-3",
                        "cwd": "/tmp/ws"
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    let start3_json = body_json(start3).await;
    assert_eq!(start3_json["recorded"], true);
    assert_eq!(start3_json["injectReminder"], true);

    let stop3 = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/hooks/turn-stop")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({
                        "conversationId": "conv-1",
                        "transcriptPath": t_str,
                        "cwd": "/tmp/ws",
                        "lastUserInputDigest": "digest-3"
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stop3.status(), StatusCode::ACCEPTED);
    let stop3_json = body_json(stop3).await;
    assert_eq!(stop3_json["queued"], true);

    // 等待后台串行 Worker 执行完成
    for _ in 0..40 {
        if extractor.calls.load(Ordering::SeqCst) >= 1 {
            break;
        }
        sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(extractor.calls.load(Ordering::SeqCst), 1);

    let cards_res = app
        .clone()
        .oneshot(Request::builder().uri("/api/cards").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let cards_json = body_json(cards_res).await;
    assert_eq!(cards_json["cards"].as_array().unwrap().len(), 1);
    assert_eq!(cards_json["cards"][0]["title"], "Hook 异步沉淀的排障结论");
}

#[tokio::test]
async fn test_hook_extractor_timeout_and_repo_uri_routing() {
    use kb_engine::{create_kb_engine, CommitInput, CommitOp, KbEngine, KbEngineOptions, NewCardDraft};
    use kb_server::hooks::{run_command_with_timeout, HookExtractor, TurnTranscriptSlice};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::time::{sleep, Duration};

    // 1. 验证超时的外部提炼命令会被强杀并报错，不会永久阻塞队列
    let err = run_command_with_timeout(
        "sleep 5",
        &[("KB_HOOK_WORKER", "1")],
        b"{}",
        std::time::Duration::from_millis(80),
    )
    .expect_err("sleeping command must time out");
    assert!(err.contains("超时"), "unexpected error: {err}");

    // 2. 验证请求显式传入 repoUri 时，后台提炼写入目标仓库而非默认仓库
    struct TargetRepoExtractor {
        calls: AtomicUsize,
    }
    impl HookExtractor for TargetRepoExtractor {
        fn extract(&self, engine: &KbEngine, slice: &TurnTranscriptSlice) -> Result<String, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let res = engine
                .commit(
                    CommitInput {
                        base_sha: None,
                        author: "agent:hook".to_string(),
                        rationale: "写入指定 repoUri".to_string(),
                        idempotency_key: Some(format!("route-{}", slice.turn_id)),
                        ops: vec![CommitOp::CreateCard {
                            temp_id: Some("$c1".to_string()),
                            relation: None,
                            card: NewCardDraft {
                                title: "指定 repoUri 路由落卡".to_string(),
                                cues: vec!["Hook".to_string(), "RepoUri".to_string()],
                                refs: vec![],
                                body: "多工作区场景下通过 repoUri 显式指定目标仓库，避免写入默认仓库。".to_string(),
                                created: None,
                                aliases: vec![],
                            },
                        }],
                    },
                    false,
                )
                .map_err(|e| format!("{}: {}", e.code, e.message))?;
            Ok(format!("committed:{}", res.assigned_ids.get("$c1").cloned().unwrap_or_default()))
        }
    }

    let default_dir = TempDir::new().unwrap();
    let default_uri = path_to_file_uri(default_dir.path()).unwrap();
    let default_engine = create_kb_engine(KbEngineOptions::new(default_uri)).unwrap();
    default_engine.init_repo().unwrap();

    let target_dir = TempDir::new().unwrap();
    let target_uri = path_to_file_uri(target_dir.path()).unwrap();
    let target_engine = create_kb_engine(KbEngineOptions::new(target_uri.clone())).unwrap();
    target_engine.init_repo().unwrap();

    let extractor = Arc::new(TargetRepoExtractor {
        calls: AtomicUsize::new(0),
    });
    let state = AppState::from_engine_with_extractor(default_engine, false, extractor.clone());
    let app = build_router(state, None);

    let transcript_path = target_dir.path().join("transcript.jsonl");
    std::fs::write(
        &transcript_path,
        concat!(
            "{\"step_index\":1,\"type\":\"USER_INPUT\",\"source\":\"USER_EXPLICIT\",\"status\":\"DONE\",\"content\":\"记录\"}\n",
            "{\"step_index\":2,\"type\":\"RUN_COMMAND\",\"source\":\"TOOL\",\"status\":\"DONE\",\"content\":\"echo ok\"}\n"
        ),
    )
    .unwrap();
    let t_str = transcript_path.to_str().unwrap();

    let start_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/hooks/turn-start")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({
                        "conversationId": "conv-route",
                        "transcriptPath": t_str,
                        "stepIndex": 1,
                        "promptDigest": "d1",
                        "cwd": target_dir.path().to_str().unwrap(),
                        "repoUri": target_uri
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(start_res.status(), StatusCode::OK);

    let stop_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/hooks/turn-stop")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({
                        "conversationId": "conv-route",
                        "transcriptPath": t_str,
                        "cwd": target_dir.path().to_str().unwrap(),
                        "lastUserInputDigest": "d1",
                        "repoUri": target_uri
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stop_res.status(), StatusCode::ACCEPTED);

    for _ in 0..40 {
        if extractor.calls.load(Ordering::SeqCst) >= 1 {
            break;
        }
        sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(extractor.calls.load(Ordering::SeqCst), 1);

    // 默认仓库应保持 0 张卡，目标仓库应有 1 张卡
    let default_cards = body_json(
        app.oneshot(Request::builder().uri("/api/cards").body(Body::empty()).unwrap())
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(default_cards["cards"].as_array().unwrap().len(), 0);
    assert_eq!(target_engine.list_cards().unwrap().cards.len(), 1);
}
