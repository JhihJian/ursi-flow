use std::io::Cursor;

use kb_mcp::{handle_rpc_line, run_stdio};
use serde_json::{json, Value};
use tempfile::TempDir;

fn call_rpc(req: Value, repo: &str) -> Option<Value> {
    handle_rpc_line(&req.to_string(), Some(repo))
}

#[test]
fn initialize_ping_and_tools_list() {
    let dir = TempDir::new().unwrap();
    let repo = dir.path().to_str().unwrap();

    let init_resp = call_rpc(
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "test-client", "version": "1.0.0" }
            }
        }),
        repo,
    )
    .expect("initialize must respond");

    assert_eq!(init_resp["id"], 1);
    assert_eq!(init_resp["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(init_resp["result"]["serverInfo"]["name"], "kb-mcp");
    assert_eq!(init_resp["result"]["capabilities"]["tools"]["listChanged"], false);

    // Notification must not respond
    let notif = call_rpc(
        json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }),
        repo,
    );
    assert!(notif.is_none());

    let ping_resp = call_rpc(
        json!({ "jsonrpc": "2.0", "id": 2, "method": "ping" }),
        repo,
    )
    .unwrap();
    assert_eq!(ping_resp["result"], json!({}));

    let list_resp = call_rpc(
        json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" }),
        repo,
    )
    .unwrap();
    let tools = list_resp["result"]["tools"].as_array().unwrap();
    let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(
        names,
        vec![
            "kb_list_cards",
            "kb_search",
            "kb_get_card",
            "kb_check",
            "kb_submit",
            "kb_init"
        ]
    );
}

#[test]
fn full_lifecycle_init_submit_search_get_check() {
    let dir = TempDir::new().unwrap();
    let repo = dir.path().to_str().unwrap();

    // 1. kb_init
    let init_res = call_rpc(
        json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": { "name": "kb_init", "arguments": {} }
        }),
        repo,
    )
    .unwrap();
    assert_eq!(init_res["result"]["isError"], false);
    assert_eq!(init_res["result"]["structuredContent"]["initialized"], true);

    // 2. kb_submit dryRun
    let dry_res = call_rpc(
        json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": {
                "name": "kb_submit",
                "arguments": {
                    "rationale": "试运行新增根卡",
                    "dryRun": true,
                    "ops": [
                        {
                            "op": "create_card",
                            "tempId": "$c1",
                            "card": {
                                "title": "FakeIP 映射生命周期",
                                "cues": ["FakeIP", "TTL"],
                                "refs": [],
                                "body": "FakeIP 在客户端与网关之间通过地址池动态映射域名，需要注意本地 DNS TTL 与映射回收窗口的一致性，避免旧连接命中已回收地址。"
                            }
                        }
                    ]
                }
            }
        }),
        repo,
    )
    .unwrap();
    assert_eq!(dry_res["result"]["isError"], false);
    assert_eq!(dry_res["result"]["structuredContent"]["dryRun"], true);
    assert_eq!(
        dry_res["result"]["structuredContent"]["assignedIds"]["$c1"],
        "1"
    );

    // 3. kb_submit commit
    let commit_res = call_rpc(
        json!({
            "jsonrpc": "2.0",
            "id": 12,
            "method": "tools/call",
            "params": {
                "name": "kb_submit",
                "arguments": {
                    "author": "agent:test",
                    "rationale": "正式写入 FakeIP 卡片",
                    "ops": [
                        {
                            "op": "create_card",
                            "tempId": "$c1",
                            "card": {
                                "title": "FakeIP 映射生命周期",
                                "cues": ["FakeIP", "TTL"],
                                "refs": [],
                                "body": "FakeIP 在客户端与网关之间通过地址池动态映射域名，需要注意本地 DNS TTL 与映射回收窗口的一致性，避免旧连接命中已回收地址。"
                            }
                        }
                    ]
                }
            }
        }),
        repo,
    )
    .unwrap();
    assert_eq!(commit_res["result"]["isError"], false);
    assert_eq!(commit_res["result"]["structuredContent"]["status"], "committed");
    assert_eq!(
        commit_res["result"]["structuredContent"]["assignedIds"]["$c1"],
        "1"
    );

    // 4. kb_list_cards
    let list_res = call_rpc(
        json!({
            "jsonrpc": "2.0",
            "id": 13,
            "method": "tools/call",
            "params": { "name": "kb_list_cards", "arguments": {} }
        }),
        repo,
    )
    .unwrap();
    assert_eq!(list_res["result"]["isError"], false);
    assert_eq!(
        list_res["result"]["structuredContent"]["cards"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // 5. kb_search
    let search_res = call_rpc(
        json!({
            "jsonrpc": "2.0",
            "id": 14,
            "method": "tools/call",
            "params": {
                "name": "kb_search",
                "arguments": { "query": "FakeIP", "limit": 5 }
            }
        }),
        repo,
    )
    .unwrap();
    assert_eq!(search_res["result"]["isError"], false);
    assert_eq!(
        search_res["result"]["structuredContent"]["hits"][0]["card"]["id"],
        "1"
    );

    // 6. kb_get_card
    let get_res = call_rpc(
        json!({
            "jsonrpc": "2.0",
            "id": 15,
            "method": "tools/call",
            "params": { "name": "kb_get_card", "arguments": { "id": "1" } }
        }),
        repo,
    )
    .unwrap();
    assert_eq!(get_res["result"]["isError"], false);
    assert_eq!(
        get_res["result"]["structuredContent"]["card"]["title"],
        "FakeIP 映射生命周期"
    );

    // 7. kb_check
    let check_res = call_rpc(
        json!({
            "jsonrpc": "2.0",
            "id": 16,
            "method": "tools/call",
            "params": { "name": "kb_check", "arguments": {} }
        }),
        repo,
    )
    .unwrap();
    assert_eq!(check_res["result"]["isError"], false);
}

#[test]
fn error_handling_and_stdio_stream() {
    let dir = TempDir::new().unwrap();
    let repo = dir.path().to_str().unwrap();

    // Unknown RPC method
    let unknown_method = call_rpc(
        json!({ "jsonrpc": "2.0", "id": 1, "method": "resources/list" }),
        repo,
    )
    .unwrap();
    assert_eq!(unknown_method["error"]["code"], -32601);

    // Unknown tool
    let unknown_tool = call_rpc(
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "kb_unknown", "arguments": {} }
        }),
        repo,
    )
    .unwrap();
    assert_eq!(unknown_tool["error"]["code"], -32602);

    // Missing card returns isError: true
    let missing_card = call_rpc(
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "kb_get_card", "arguments": { "id": "999" } }
        }),
        repo,
    )
    .unwrap();
    assert_eq!(missing_card["result"]["isError"], true);

    // Reject ssh:// override
    let bad_repo = call_rpc(
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "kb_list_cards",
                "arguments": { "repo": "ssh://nm105/srv/kb" }
            }
        }),
        repo,
    )
    .unwrap();
    assert_eq!(bad_repo["result"]["isError"], true);

    // Multi-line stdio stream
    let input = concat!(
        "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n",
        "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}\n",
    );
    let mut output = Vec::new();
    run_stdio(Cursor::new(input), &mut output, Some(repo)).unwrap();
    let out_str = String::from_utf8(output).unwrap();
    let lines: Vec<&str> = out_str.lines().collect();
    assert_eq!(lines.len(), 2);
    let r1: Value = serde_json::from_str(lines[0]).unwrap();
    let r2: Value = serde_json::from_str(lines[1]).unwrap();
    assert_eq!(r1["id"], 1);
    assert_eq!(r2["id"], 2);
    assert!(r2["result"]["tools"].is_array());
}
