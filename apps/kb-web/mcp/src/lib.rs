use std::io::{BufRead, Write};
use std::path::Path;

use kb_engine::{
    create_kb_engine, load_persisted_location_uri, path_to_file_uri, ursi_home_dir, CommitInput,
    CommitOp, EngineError, KbEngine, KbEngineOptions,
};
use serde::Deserialize;
use serde_json::{json, Value};

const SUPPORTED_PROTOCOL_VERSION: &str = "2024-11-05";

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Option<Value>,
}

/// 解析知识库位置 URI：调用级 `repo` > 启动参数 `--repo` > 环境变量 `KB_REPO_URI` > 持久化配置 > `~/.ursi/kb`。
pub fn resolve_location_uri(
    call_repo: Option<&str>,
    cli_repo: Option<&str>,
) -> Result<String, EngineError> {
    if let Some(raw) = call_repo.map(str::trim).filter(|s| !s.is_empty()) {
        return normalize_repo_arg(raw);
    }
    if let Some(raw) = cli_repo.map(str::trim).filter(|s| !s.is_empty()) {
        return normalize_repo_arg(raw);
    }
    if let Ok(env_uri) = std::env::var("KB_REPO_URI") {
        let trimmed = env_uri.trim();
        if !trimmed.is_empty() {
            return normalize_repo_arg(trimmed);
        }
    }
    if let Some(saved) = load_persisted_location_uri() {
        return Ok(saved);
    }
    path_to_file_uri(&ursi_home_dir().join("kb"))
}

fn normalize_repo_arg(raw: &str) -> Result<String, EngineError> {
    if raw.starts_with("file://") {
        kb_engine::parse_file_uri(raw)?;
        Ok(raw.to_string())
    } else if raw.starts_with('/') {
        path_to_file_uri(Path::new(raw))
    } else {
        Err(EngineError::new(
            "E_INVALID_LOCATION",
            format!("repo 仅接受 file:///abs/path 或绝对路径，拒绝: {raw}"),
        ))
    }
}

fn open_engine(call_repo: Option<&str>, cli_repo: Option<&str>) -> Result<KbEngine, EngineError> {
    let uri = resolve_location_uri(call_repo, cli_repo)?;
    create_kb_engine(KbEngineOptions::new(uri))
}

/// 返回全部 MCP 工具描述与输入 JSON Schema。
pub fn tool_definitions() -> Value {
    let repo_prop = json!({
        "type": "string",
        "description": "可选：覆盖默认知识库位置，仅接受 file:///abs/path 或本机绝对路径"
    });

    json!([
        {
            "name": "kb_list_cards",
            "description": "列出知识库所有卡片摘要、当前 Git 基线 headSha 与校验问题计数。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "repo": repo_prop
                }
            }
        },
        {
            "name": "kb_search",
            "description": "按关键词检索知识卡（标题、线索 cues 与正文），返回命中卡片及其隐含邻域和引文脉络。",
            "inputSchema": {
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "检索关键词"
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 50,
                        "default": 10,
                        "description": "最多返回条数（1–50，默认 10）"
                    },
                    "repo": repo_prop
                }
            }
        },
        {
            "name": "kb_get_card",
            "description": "读取指定编号（或别名）知识卡的完整正文、congener/adjacent 邻域、双向引文链与校验问题。",
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "卡片编号或别名，例如 32、32A、32a"
                    },
                    "repo": repo_prop
                }
            }
        },
        {
            "name": "kb_check",
            "description": "对知识库执行全库规则与图一致性检查，返回所有 error/warn 问题清单。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "repo": repo_prop
                }
            }
        },
        {
            "name": "kb_submit",
            "description": "原子提交知识卡变更事务（create_card / supersede / delete_card 等），支持 dryRun 试运行与编号预览。",
            "inputSchema": {
                "type": "object",
                "required": ["rationale", "ops"],
                "properties": {
                    "author": {
                        "type": "string",
                        "default": "agent:mcp",
                        "description": "提交作者标识，默认 agent:mcp"
                    },
                    "rationale": {
                        "type": "string",
                        "description": "本次变更的简短理由"
                    },
                    "baseSha": {
                        "type": "string",
                        "description": "可选：期望的当前基线 headSha，用于乐观并发校验"
                    },
                    "idempotencyKey": {
                        "type": "string",
                        "description": "可选：幂等键，重复提交同键返回既有回执"
                    },
                    "dryRun": {
                        "type": "boolean",
                        "default": false,
                        "description": "为 true 时仅试运行并返回拟分配编号与问题清单，不写入磁盘"
                    },
                    "ops": {
                        "type": "array",
                        "description": "原子操作列表，每项含 op 字段（create_card / supersede / delete_card）",
                        "items": { "type": "object" }
                    },
                    "repo": repo_prop
                }
            }
        },
        {
            "name": "kb_init",
            "description": "在目标目录初始化卡片盒知识库版本仓（生成默认 kb.config.json 与 AGENTS.md，幂等）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "repo": repo_prop
                }
            }
        }
    ])
}

fn tool_ok(payload: Value) -> Value {
    let text = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string());
    json!({
        "content": [
            {
                "type": "text",
                "text": text
            }
        ],
        "structuredContent": payload,
        "isError": false
    })
}

fn tool_err(code: &str, message: &str, issues: Option<Value>) -> Value {
    let mut err_obj = json!({
        "code": code,
        "message": message
    });
    if let Some(list) = issues {
        err_obj["issues"] = list;
    }
    let text = serde_json::to_string_pretty(&json!({ "error": err_obj }))
        .unwrap_or_else(|_| format!("error[{code}]: {message}"));
    json!({
        "content": [
            {
                "type": "text",
                "text": text
            }
        ],
        "isError": true
    })
}

fn engine_err_to_tool_result(err: &EngineError) -> Value {
    let issues = if err.issues.is_empty() {
        None
    } else {
        serde_json::to_value(&err.issues).ok()
    };
    tool_err(&err.code, &err.message, issues)
}

fn optional_str_field<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(format!("参数 `{key}` 必须为字符串")),
    }
}

fn required_str_field<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    match args.get(key) {
        Some(Value::String(s)) if !s.trim().is_empty() => Ok(s.as_str()),
        Some(Value::String(_)) => Err(format!("参数 `{key}` 不能为空")),
        _ => Err(format!("缺少必填字符串参数 `{key}`")),
    }
}

/// 分派单个 MCP 工具调用（使用已打开的默认 `KbEngine`；若参数显式指定 `repo` 则按 `repo` 打开）。
pub fn dispatch_tool_with_engine(
    name: &str,
    args: Value,
    default_engine: Option<&KbEngine>,
    cli_repo: Option<&str>,
) -> Result<Value, (i64, String)> {
    let args = match args {
        Value::Null => json!({}),
        Value::Object(_) => args,
        _ => return Err((-32602, "arguments 必须为 JSON 对象".to_string())),
    };

    let call_repo = match optional_str_field(&args, "repo") {
        Ok(v) => v.map(str::trim).filter(|s| !s.is_empty()),
        Err(msg) => return Ok(tool_err("E_INVALID_ARGUMENT", &msg, None)),
    };

    let owned_engine: Option<KbEngine> = match (call_repo, default_engine) {
        (Some(repo), _) => match open_engine(Some(repo), cli_repo) {
            Ok(e) => Some(e),
            Err(e) => return Ok(engine_err_to_tool_result(&e)),
        },
        (None, Some(_)) => None,
        (None, None) => match open_engine(None, cli_repo) {
            Ok(e) => Some(e),
            Err(e) => return Ok(engine_err_to_tool_result(&e)),
        },
    };

    let engine: &KbEngine = owned_engine
        .as_ref()
        .or(default_engine)
        .expect("engine resolved");

    match name {
        "kb_list_cards" => match engine.list_cards() {
            Ok(snap) => Ok(tool_ok(
                serde_json::to_value(snap).unwrap_or(Value::Null),
            )),
            Err(e) => Ok(engine_err_to_tool_result(&e)),
        },
        "kb_search" => {
            let query = match required_str_field(&args, "query") {
                Ok(q) => q,
                Err(msg) => return Ok(tool_err("E_INVALID_ARGUMENT", &msg, None)),
            };
            let limit = match args.get("limit") {
                None | Some(Value::Null) => 10usize,
                Some(Value::Number(n)) => match n.as_u64() {
                    Some(v) if (1..=50).contains(&v) => v as usize,
                    _ => {
                        return Ok(tool_err(
                            "E_INVALID_ARGUMENT",
                            "参数 `limit` 必须为 1 到 50 之间的整数",
                            None,
                        ))
                    }
                },
                Some(_) => {
                    return Ok(tool_err(
                        "E_INVALID_ARGUMENT",
                        "参数 `limit` 必须为整数",
                        None,
                    ))
                }
            };
            match engine.search(query, limit) {
                Ok(res) => Ok(tool_ok(serde_json::to_value(res).unwrap_or(Value::Null))),
                Err(e) => Ok(engine_err_to_tool_result(&e)),
            }
        }
        "kb_get_card" => {
            let id = match required_str_field(&args, "id") {
                Ok(v) => v,
                Err(msg) => return Ok(tool_err("E_INVALID_ARGUMENT", &msg, None)),
            };
            match engine.get_card(id) {
                Ok(detail) => Ok(tool_ok(
                    serde_json::to_value(detail).unwrap_or(Value::Null),
                )),
                Err(e) => Ok(engine_err_to_tool_result(&e)),
            }
        }
        "kb_check" => match engine.check() {
            Ok(res) => Ok(tool_ok(serde_json::to_value(res).unwrap_or(Value::Null))),
            Err(e) => Ok(engine_err_to_tool_result(&e)),
        },
        "kb_submit" => {
            let rationale = match required_str_field(&args, "rationale") {
                Ok(v) => v.to_string(),
                Err(msg) => return Ok(tool_err("E_INVALID_ARGUMENT", &msg, None)),
            };
            let author = match optional_str_field(&args, "author") {
                Ok(Some(v)) if !v.trim().is_empty() => v.trim().to_string(),
                Ok(_) => "agent:mcp".to_string(),
                Err(msg) => return Ok(tool_err("E_INVALID_ARGUMENT", &msg, None)),
            };
            let base_sha = match optional_str_field(&args, "baseSha") {
                Ok(v) => v.map(str::to_string),
                Err(msg) => return Ok(tool_err("E_INVALID_ARGUMENT", &msg, None)),
            };
            let idempotency_key = match optional_str_field(&args, "idempotencyKey") {
                Ok(v) => v.map(str::to_string),
                Err(msg) => return Ok(tool_err("E_INVALID_ARGUMENT", &msg, None)),
            };
            let dry_run = match args.get("dryRun") {
                None | Some(Value::Null) => false,
                Some(Value::Bool(b)) => *b,
                Some(_) => {
                    return Ok(tool_err(
                        "E_INVALID_ARGUMENT",
                        "参数 `dryRun` 必须为布尔值",
                        None,
                    ))
                }
            };
            let ops_val = match args.get("ops") {
                Some(v) if v.is_array() => v.clone(),
                _ => {
                    return Ok(tool_err(
                        "E_INVALID_ARGUMENT",
                        "缺少必填数组参数 `ops`",
                        None,
                    ))
                }
            };
            let ops: Vec<CommitOp> = match serde_json::from_value(ops_val) {
                Ok(v) => v,
                Err(e) => {
                    return Ok(tool_err(
                        "E_INVALID_ARGUMENT",
                        &format!("解析 `ops` 失败: {e}"),
                        None,
                    ))
                }
            };
            let input = CommitInput {
                base_sha,
                author,
                rationale,
                idempotency_key,
                ops,
            };
            match engine.commit(input, dry_run) {
                Ok(res) => Ok(tool_ok(serde_json::to_value(res).unwrap_or(Value::Null))),
                Err(e) => Ok(engine_err_to_tool_result(&e)),
            }
        }
        "kb_init" => match engine.init_repo() {
            Ok(st) => Ok(tool_ok(serde_json::to_value(st).unwrap_or(Value::Null))),
            Err(e) => Ok(engine_err_to_tool_result(&e)),
        },
        other => Err((-32602, format!("未知工具: {other}"))),
    }
}

/// 分派单个 MCP 工具调用（按路径或环境变量解析知识库）。
pub fn dispatch_tool(
    name: &str,
    args: Value,
    cli_repo: Option<&str>,
) -> Result<Value, (i64, String)> {
    dispatch_tool_with_engine(name, args, None, cli_repo)
}

fn jsonrpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result
    })
}

fn jsonrpc_err(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into()
        }
    })
}

/// 处理单条 JSON-RPC 消息（基于外部传入的 `KbEngine`）；若为无需回复的 Notification 则返回 `None`。
pub fn handle_rpc_value(req_val: Value, engine: &KbEngine) -> Option<Value> {
    handle_rpc_value_inner(req_val, Some(engine), None)
}

/// 处理单条 JSON-RPC 消息；若为无需回复的 Notification 则返回 `None`。
pub fn handle_rpc_line(line: &str, cli_repo: Option<&str>) -> Option<Value> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }

    let req_val: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(e) => {
            return Some(jsonrpc_err(
                Value::Null,
                -32700,
                format!("Parse error: {e}"),
            ));
        }
    };

    handle_rpc_value_inner(req_val, None, cli_repo)
}

fn handle_rpc_value_inner(
    req_val: Value,
    default_engine: Option<&KbEngine>,
    cli_repo: Option<&str>,
) -> Option<Value> {
    let req: JsonRpcRequest = match serde_json::from_value(req_val) {
        Ok(r) => r,
        Err(e) => {
            return Some(jsonrpc_err(
                Value::Null,
                -32600,
                format!("Invalid Request: {e}"),
            ));
        }
    };

    // JSON-RPC Notification（无 id）不回包
    let Some(id) = req.id else {
        return None;
    };

    let params = req.params.unwrap_or_else(|| json!({}));

    match req.method.as_str() {
        "initialize" => {
            let client_version = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .filter(|v| !v.is_empty())
                .unwrap_or(SUPPORTED_PROTOCOL_VERSION);
            Some(jsonrpc_ok(
                id,
                json!({
                    "protocolVersion": client_version,
                    "capabilities": {
                        "tools": {
                            "listChanged": false
                        }
                    },
                    "serverInfo": {
                        "name": "kb-mcp",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }),
            ))
        }
        "ping" => Some(jsonrpc_ok(id, json!({}))),
        "tools/list" => Some(jsonrpc_ok(
            id,
            json!({
                "tools": tool_definitions()
            }),
        )),
        "tools/call" => {
            let Some(name) = params.get("name").and_then(|v| v.as_str()) else {
                return Some(jsonrpc_err(id, -32602, "tools/call 缺少 `name` 参数"));
            };
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            match dispatch_tool_with_engine(name, args, default_engine, cli_repo) {
                Ok(res) => Some(jsonrpc_ok(id, res)),
                Err((code, msg)) => Some(jsonrpc_err(id, code, msg)),
            }
        }
        other => Some(jsonrpc_err(id, -32601, format!("Method not found: {other}"))),
    }
}

/// 沿 stdio 逐行运行 MCP JSON-RPC 循环。
pub fn run_stdio<R: BufRead, W: Write>(
    reader: R,
    mut writer: W,
    cli_repo: Option<&str>,
) -> std::io::Result<()> {
    for line_res in reader.lines() {
        let line = line_res?;
        if let Some(resp) = handle_rpc_line(&line, cli_repo) {
            let encoded = serde_json::to_string(&resp)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            writeln!(writer, "{encoded}")?;
            writer.flush()?;
        }
    }
    Ok(())
}
