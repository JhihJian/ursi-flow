use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use kb_engine::{create_kb_engine, parse_file_uri, KbEngine, KbEngineOptions};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::mpsc;

const DEFAULT_EXTRACT_TIMEOUT_MS: u64 = 90_000;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStartRequest {
    pub conversation_id: String,
    pub transcript_path: String,
    pub step_index: i64,
    pub prompt_digest: String,
    #[serde(default)]
    pub is_compact: bool,
    pub cwd: String,
    #[serde(default)]
    pub repo_uri: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStartResponse {
    pub recorded: bool,
    pub inject_reminder: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStopRequest {
    pub conversation_id: String,
    pub transcript_path: String,
    pub cwd: String,
    #[serde(default)]
    pub last_user_input_digest: Option<String>,
    #[serde(default)]
    pub repo_uri: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStopResponse {
    pub ok: bool,
    pub queued: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone)]
struct ActiveTurn {
    turn_id: String,
    step_index: i64,
    transcript_path: String,
    prompt_digest: String,
    cwd: String,
    repo_uri: Option<String>,
}

#[derive(Debug)]
struct SessionState {
    last_handled_step_index: i64,
    needs_reminder: bool,
    active_turn: Option<ActiveTurn>,
    queued_turns: HashSet<String>,
}

impl Default for SessionState {
    fn default() -> Self {
        Self {
            last_handled_step_index: -1,
            needs_reminder: true,
            active_turn: None,
            queued_turns: HashSet::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractJob {
    pub conversation_id: String,
    pub turn_id: String,
    pub start_step: i64,
    pub transcript_path: String,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo_uri: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnTranscriptSlice {
    pub conversation_id: String,
    pub turn_id: String,
    pub start_step: i64,
    pub cwd: String,
    pub steps: Vec<Value>,
}

pub trait HookExtractor: Send + Sync {
    fn extract(&self, engine: &KbEngine, slice: &TurnTranscriptSlice) -> Result<String, String>;
}

/// 通过 `KB_HOOK_EXTRACT_CMD` 环境变量调用外部提炼命令（自动注入 `KB_HOOK_WORKER=1` 防递归，并强制超时退出）。
pub struct EnvCommandExtractor;

fn resolve_extract_timeout() -> Duration {
    let ms = std::env::var("KB_HOOK_EXTRACT_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_EXTRACT_TIMEOUT_MS);
    Duration::from_millis(ms)
}

pub fn run_command_with_timeout(
    cmd: &str,
    envs: &[(&str, &str)],
    stdin_payload: &[u8],
    timeout: Duration,
) -> Result<String, String> {
    let mut command = Command::new("sh");
    command
        .arg("-c")
        .arg(cmd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in envs {
        command.env(k, v);
    }

    let mut child = command
        .spawn()
        .map_err(|e| format!("启动提炼进程失败: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(stdin_payload)
            .map_err(|e| format!("写入提炼输入失败: {e}"))?;
    }

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    std::thread::scope(|scope| {
        let out_handle = scope.spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut r) = stdout_pipe {
                let _ = r.read_to_end(&mut buf);
            }
            buf
        });
        let err_handle = scope.spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut r) = stderr_pipe {
                let _ = r.read_to_end(&mut buf);
            }
            buf
        });

        let deadline = Instant::now() + timeout;
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break st,
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        let _ = out_handle.join();
                        let _ = err_handle.join();
                        return Err(format!("提炼命令超时 (>{}ms)", timeout.as_millis()));
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("等待提炼进程失败: {e}"));
                }
            }
        };

        let out_bytes = out_handle.join().unwrap_or_default();
        let err_bytes = err_handle.join().unwrap_or_default();

        if !status.success() {
            let err_txt = String::from_utf8_lossy(&err_bytes);
            return Err(format!("提炼命令退出非零 ({status}): {}", err_txt.trim()));
        }
        let ok_txt = String::from_utf8_lossy(&out_bytes).trim().to_string();
        Ok(if ok_txt.is_empty() {
            "committed".to_string()
        } else {
            ok_txt
        })
    })
}

impl HookExtractor for EnvCommandExtractor {
    fn extract(&self, engine: &KbEngine, slice: &TurnTranscriptSlice) -> Result<String, String> {
        let cmd = match std::env::var("KB_HOOK_EXTRACT_CMD") {
            Ok(v) if !v.trim().is_empty() => v,
            _ => return Ok("skipped_no_extractor".to_string()),
        };

        let payload = serde_json::to_vec(slice)
            .map_err(|e| format!("序列化增量切片失败: {e}"))?;
        let timeout = resolve_extract_timeout();

        run_command_with_timeout(
            &cmd,
            &[
                ("KB_HOOK_WORKER", "1"),
                ("KB_HOOK_CONVERSATION_ID", &slice.conversation_id),
                ("KB_HOOK_TURN_ID", &slice.turn_id),
                ("KB_HOOK_CWD", &slice.cwd),
                ("KB_REPO_URI", engine.location_uri()),
            ],
            &payload,
            timeout,
        )
    }
}

pub struct HookManager {
    sessions: Mutex<HashMap<String, SessionState>>,
    tx: mpsc::UnboundedSender<ExtractJob>,
}

impl HookManager {
    pub fn new(
        engine_provider: Arc<tokio::sync::RwLock<Arc<KbEngine>>>,
        extractor: Arc<dyn HookExtractor>,
    ) -> Arc<Self> {
        let (tx, mut rx) = mpsc::unbounded_channel::<ExtractJob>();
        let manager = Arc::new(Self {
            sessions: Mutex::new(HashMap::new()),
            tx,
        });

        if tokio::runtime::Handle::try_current().is_ok() {
            tokio::spawn(async move {
                while let Some(job) = rx.recv().await {
                    let eng = engine_provider.read().await.clone();
                    let ext = extractor.clone();
                    let turn_id = job.turn_id.clone();
                    let conv_id = job.conversation_id.clone();
                    let res = tokio::task::spawn_blocking(move || {
                        let target_engine = resolve_target_engine(&eng, job.repo_uri.as_deref())?;
                        process_extract_job(&target_engine, ext.as_ref(), &job)
                    })
                    .await;
                    match res {
                        Ok(Ok(status)) => {
                            eprintln!("[kb-hook] conv={conv_id} turn={turn_id} result={status}");
                        }
                        Ok(Err(err)) => {
                            eprintln!("[kb-hook] conv={conv_id} turn={turn_id} failed={err}");
                        }
                        Err(join_err) => {
                            eprintln!("[kb-hook] conv={conv_id} turn={turn_id} panic={join_err}");
                        }
                    }
                }
            });
        }

        manager
    }

    pub fn handle_turn_start(&self, req: TurnStartRequest) -> TurnStartResponse {
        let mut sessions = self.sessions.lock().expect("hook sessions lock");
        let state = sessions.entry(req.conversation_id.clone()).or_default();

        if req.is_compact {
            state.needs_reminder = true;
            if req.step_index > state.last_handled_step_index {
                state.last_handled_step_index = req.step_index;
            }
            state.active_turn = None;
            return TurnStartResponse {
                recorded: false,
                inject_reminder: false,
                turn_id: None,
            };
        }

        if req.step_index <= state.last_handled_step_index {
            return TurnStartResponse {
                recorded: false,
                inject_reminder: false,
                turn_id: None,
            };
        }

        let short_digest: String = req.prompt_digest.chars().take(12).collect();
        let turn_id = format!("{}:{short_digest}", req.step_index);
        state.last_handled_step_index = req.step_index;
        state.active_turn = Some(ActiveTurn {
            turn_id: turn_id.clone(),
            step_index: req.step_index,
            transcript_path: req.transcript_path,
            prompt_digest: req.prompt_digest,
            cwd: req.cwd,
            repo_uri: req.repo_uri.filter(|s| !s.trim().is_empty()),
        });

        let inject_reminder = state.needs_reminder;
        state.needs_reminder = false;

        TurnStartResponse {
            recorded: true,
            inject_reminder,
            turn_id: Some(turn_id),
        }
    }

    pub fn handle_turn_stop(&self, req: TurnStopRequest) -> TurnStopResponse {
        let job = {
            let mut sessions = self.sessions.lock().expect("hook sessions lock");
            let Some(state) = sessions.get_mut(&req.conversation_id) else {
                return TurnStopResponse {
                    ok: true,
                    queued: false,
                    turn_id: None,
                    reason: Some("no_active_turn".to_string()),
                };
            };

            let Some(active) = state.active_turn.take() else {
                return TurnStopResponse {
                    ok: true,
                    queued: false,
                    turn_id: None,
                    reason: Some("no_active_turn".to_string()),
                };
            };

            let req_repo_uri = req.repo_uri.filter(|s| !s.trim().is_empty());
            if active.transcript_path != req.transcript_path
                || active.cwd != req.cwd
                || active.repo_uri != req_repo_uri
            {
                return TurnStopResponse {
                    ok: true,
                    queued: false,
                    turn_id: Some(active.turn_id),
                    reason: Some("turn_context_mismatch".to_string()),
                };
            }

            if let Some(ref stop_digest) = req.last_user_input_digest {
                if !stop_digest.is_empty() && stop_digest != &active.prompt_digest {
                    return TurnStopResponse {
                        ok: true,
                        queued: false,
                        turn_id: Some(active.turn_id),
                        reason: Some("prompt_digest_mismatch".to_string()),
                    };
                }
            }

            if !state.queued_turns.insert(active.turn_id.clone()) {
                return TurnStopResponse {
                    ok: true,
                    queued: false,
                    turn_id: Some(active.turn_id),
                    reason: Some("already_queued".to_string()),
                };
            }

            ExtractJob {
                conversation_id: req.conversation_id,
                turn_id: active.turn_id,
                start_step: active.step_index,
                transcript_path: active.transcript_path,
                cwd: active.cwd,
                repo_uri: active.repo_uri,
            }
        };

        let turn_id = job.turn_id.clone();
        if self.tx.send(job).is_err() {
            return TurnStopResponse {
                ok: false,
                queued: false,
                turn_id: Some(turn_id),
                reason: Some("queue_closed".to_string()),
            };
        }

        TurnStopResponse {
            ok: true,
            queued: true,
            turn_id: Some(turn_id),
            reason: None,
        }
    }
}

fn read_transcript_slice(transcript_path: &Path, start_step: i64) -> Result<Vec<Value>, String> {
    let file = File::open(transcript_path).map_err(|e| format!("打开 transcript 失败: {e}"))?;
    let reader = BufReader::new(file);
    let mut steps = Vec::new();
    for line_res in reader.lines() {
        let line = line_res.map_err(|e| format!("读取 transcript 行失败: {e}"))?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let val: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let step_idx = val.get("step_index").and_then(|v| v.as_i64()).unwrap_or(-1);
        if step_idx >= start_step {
            steps.push(val);
        }
    }
    Ok(steps)
}

/// 前置噪音过滤：必须包含工具调用或足够实质内容（如较长的助手响应），避免纯寒暄触发提炼。
pub fn has_substantive_signal(steps: &[Value]) -> bool {
    let mut has_tool_activity = false;
    let mut assistant_chars = 0usize;

    for step in steps {
        let step_type = step.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match step_type {
            "USER_INPUT" | "CHECKPOINT" => {}
            "PLANNER_RESPONSE" | "ASSISTANT" | "MODEL_RESPONSE" => {
                if let Some(content) = step.get("content").and_then(|v| v.as_str()) {
                    assistant_chars += content.chars().count();
                }
                if step
                    .get("tool_calls")
                    .and_then(|v| v.as_array())
                    .is_some_and(|arr| !arr.is_empty())
                {
                    has_tool_activity = true;
                }
            }
            _ => {
                // 其他步骤（如 TOOL_CALL / RUN_COMMAND / EDIT_FILE 等）均视为工具活动
                if !step_type.is_empty() {
                    has_tool_activity = true;
                }
            }
        }
    }

    has_tool_activity || assistant_chars >= 120
}

fn resolve_target_engine(
    default_engine: &Arc<KbEngine>,
    repo_uri: Option<&str>,
) -> Result<Arc<KbEngine>, String> {
    let Some(uri) = repo_uri.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(default_engine.clone());
    };
    if uri == default_engine.location_uri() {
        return Ok(default_engine.clone());
    }
    let eng = create_kb_engine(KbEngineOptions::new(uri.to_string()))
        .map_err(|e| format!("打开指定仓库失败 ({uri}): {}: {}", e.code, e.message))?;
    Ok(Arc::new(eng))
}

fn cwd_matches_engine(cwd: &str, engine: &KbEngine) -> bool {
    let Ok(repo_path) = parse_file_uri(engine.location_uri()) else {
        return true;
    };
    let cwd_path = Path::new(cwd);
    cwd_path.starts_with(&repo_path) || repo_path.starts_with(cwd_path)
}

fn process_extract_job(
    engine: &KbEngine,
    extractor: &dyn HookExtractor,
    job: &ExtractJob,
) -> Result<String, String> {
    if job.repo_uri.is_none()
        && std::env::var("KB_HOOK_STRICT_CWD").as_deref() == Ok("1")
        && !cwd_matches_engine(&job.cwd, engine)
    {
        return Ok("skipped_cwd_mismatch".to_string());
    }
    let steps = read_transcript_slice(Path::new(&job.transcript_path), job.start_step)?;
    if !has_substantive_signal(&steps) {
        return Ok("skipped_noise".to_string());
    }
    let slice = TurnTranscriptSlice {
        conversation_id: job.conversation_id.clone(),
        turn_id: job.turn_id.clone(),
        start_step: job.start_step,
        cwd: job.cwd.clone(),
        steps,
    };
    extractor.extract(engine, &slice)
}

pub fn default_hook_reminder_text() -> Value {
    json!({
        "systemMessage": {
            "systemMessage": "提示：当前工作区已接入 kb 卡片盒知识库。面对项目约定、排障线索或架构取舍时，请先使用 kb_search / kb search 检索既有卡片，避免重复踩坑。"
        }
    })
}
