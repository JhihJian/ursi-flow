pub mod backend;

use std::fs;
use std::io::{Read, Write};
use std::path::Path;

use backend::KbBackend;
use kb_engine::{
    load_persisted_location_uri, path_to_file_uri, ursi_home_dir, CommitInput, CommitOp,
    EngineError, Issue, IssueLevel,
};
use serde::Deserialize;

pub const EXIT_OK: i32 = 0;
pub const EXIT_VALIDATION_ERROR: i32 = 1;
pub const EXIT_USAGE_OR_NOT_FOUND: i32 = 2;
pub const EXIT_INTERNAL_OR_LOCK: i32 = 3;

pub fn resolve_backend(repo_flag: Option<&str>) -> Result<KbBackend, EngineError> {
    if let Some(raw) = repo_flag {
        return KbBackend::local(normalize_repo_arg(raw)?);
    }
    if let Ok(env_uri) = std::env::var("KB_REPO_URI") {
        let trimmed = env_uri.trim();
        if !trimmed.is_empty() {
            return KbBackend::local(normalize_repo_arg(trimmed)?);
        }
    }
    if let Ok(api_url) = std::env::var("KB_API_URL") {
        let trimmed = api_url.trim();
        if !trimmed.is_empty() {
            return KbBackend::remote(trimmed.to_string());
        }
    }
    let location_uri = if let Some(saved) = load_persisted_location_uri() {
        saved
    } else {
        let default_dir = ursi_home_dir().join("kb");
        path_to_file_uri(&default_dir)?
    };
    KbBackend::local(location_uri)
}

pub fn resolve_location_uri(repo_flag: Option<&str>) -> Result<String, EngineError> {
    if let Some(raw) = repo_flag {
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
    let default_dir = ursi_home_dir().join("kb");
    path_to_file_uri(&default_dir)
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
            format!("--repo 仅接受 file:///abs/path 或绝对路径，拒绝: {raw}"),
        ))
    }
}

pub fn map_engine_error_exit_code(err: &EngineError) -> i32 {
    match err.code.as_str() {
        "E_VALIDATION_FAILED"
        | "E_STALE_BASE"
        | "E_PLUGIN_NAMESPACE_VIOLATION"
        | "E_CASE_COLLISION" => EXIT_VALIDATION_ERROR,
        "E_INVALID_LOCATION"
        | "E_INVALID_ARGUMENT"
        | "E_CARD_NOT_FOUND"
        | "E_INVALID_ID"
        | "E_INVALID_FILENAME"
        | "E_UNKNOWN_OP"
        | "E_UNRESOLVED_TEMP_ID"
        | "E_DUPLICATE_TEMP_ID"
        | "E_CONGENER_EXHAUSTED"
        | "E_ADJACENT_EXHAUSTED"
        | "E_PARSE_CARD" => EXIT_USAGE_OR_NOT_FOUND,
        _ => EXIT_INTERNAL_OR_LOCK,
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpsEnvelope {
    #[serde(default)]
    base_sha: Option<String>,
    #[serde(default)]
    idempotency_key: Option<String>,
    ops: Vec<CommitOp>,
}

fn parse_ops_payload(raw_json: &str) -> Result<(Vec<CommitOp>, Option<String>, Option<String>), String> {
    let val: serde_json::Value =
        serde_json::from_str(raw_json).map_err(|e| format!("解析 ops JSON 失败: {e}"))?;
    if val.is_array() {
        let ops: Vec<CommitOp> =
            serde_json::from_value(val).map_err(|e| format!("反序列化 ops 数组失败: {e}"))?;
        Ok((ops, None, None))
    } else if val.is_object() {
        let env: OpsEnvelope =
            serde_json::from_value(val).map_err(|e| format!("反序列化 ops 对象失败: {e}"))?;
        Ok((env.ops, env.base_sha, env.idempotency_key))
    } else {
        Err("ops JSON 必须为数组或包含 ops 字段的对象".to_string())
    }
}

pub fn run_cli<R: Read, W1: Write, W2: Write>(
    args: &[String],
    stdin: R,
    stdout: &mut W1,
    stderr: &mut W2,
) -> i32 {
    let mut repo_flag: Option<String> = None;
    let mut rest: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--repo" {
            if i + 1 >= args.len() {
                let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: --repo 缺少参数");
                return EXIT_USAGE_OR_NOT_FOUND;
            }
            repo_flag = Some(args[i + 1].clone());
            i += 2;
        } else if let Some(val) = args[i].strip_prefix("--repo=") {
            repo_flag = Some(val.to_string());
            i += 1;
        } else {
            rest.push(args[i].clone());
            i += 1;
        }
    }

    if rest.is_empty() || matches!(rest[0].as_str(), "-h" | "--help" | "help") {
        print_usage(stdout);
        return if rest.is_empty() {
            EXIT_USAGE_OR_NOT_FOUND
        } else {
            EXIT_OK
        };
    }

    let backend = match resolve_backend(repo_flag.as_deref()) {
        Ok(b) => b,
        Err(e) => {
            let _ = writeln!(stderr, "error[{}]: {}", e.code, e.message);
            return map_engine_error_exit_code(&e);
        }
    };

    run_cli_with_backend(&rest, stdin, stdout, stderr, &backend)
}

pub fn run_cli_with_backend<R: Read, W1: Write, W2: Write>(
    rest: &[String],
    mut stdin: R,
    stdout: &mut W1,
    stderr: &mut W2,
    backend: &KbBackend,
) -> i32 {
    let subcmd = rest[0].as_str();
    let sub_args = &rest[1..];

    match subcmd {
        "--health" | "health" => cmd_health(backend, sub_args, stdout, stderr),
        "init" => {
            let as_json = sub_args.iter().any(|a| a == "--json");
            if sub_args.iter().any(|a| a != "--json") {
                let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: kb init 仅支持 --json");
                return EXIT_USAGE_OR_NOT_FOUND;
            }
            match backend.init_repo() {
                Ok(st) => {
                    if as_json {
                        let _ = writeln!(
                            stdout,
                            "{}",
                            serde_json::to_string_pretty(&st).unwrap_or_default()
                        );
                    } else {
                        let _ = writeln!(stdout, "locationUri: {}", st.location_uri);
                        let _ = writeln!(stdout, "initialized: {}", st.initialized);
                        let _ = writeln!(
                            stdout,
                            "headSha: {}",
                            st.head_sha.as_deref().unwrap_or("none")
                        );
                    }
                    EXIT_OK
                }
                Err(e) => write_engine_error(stderr, &e),
            }
        }
        "search" => cmd_search(backend, sub_args, stdout, stderr),
        "show" => cmd_show(backend, sub_args, stdout, stderr),
        "check" => cmd_check(backend, sub_args, stdout, stderr),
        "submit" => cmd_submit(backend, sub_args, &mut stdin, stdout, stderr),
        other => {
            let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: 未知子命令: {other}");
            EXIT_USAGE_OR_NOT_FOUND
        }
    }
}

fn cmd_health<W1: Write, W2: Write>(
    backend: &KbBackend,
    args: &[String],
    stdout: &mut W1,
    stderr: &mut W2,
) -> i32 {
    let as_json = args.iter().any(|a| a == "--json");
    if args.iter().any(|a| a != "--json") {
        let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: kb --health 仅支持 --json");
        return EXIT_USAGE_OR_NOT_FOUND;
    }
    match backend.status() {
        Ok(st) => {
            if as_json {
                let payload = serde_json::json!({
                    "mode": backend.mode_name(),
                    "target": backend.target_label(),
                    "locationUri": st.location_uri,
                    "initialized": st.initialized,
                    "headSha": st.head_sha,
                    "status": "ok"
                });
                let _ = writeln!(
                    stdout,
                    "{}",
                    serde_json::to_string_pretty(&payload).unwrap_or_default()
                );
            } else {
                let _ = writeln!(stdout, "mode: {}", backend.mode_name());
                let _ = writeln!(stdout, "target: {}", backend.target_label());
                let _ = writeln!(stdout, "locationUri: {}", st.location_uri);
                let _ = writeln!(stdout, "initialized: {}", st.initialized);
                let _ = writeln!(
                    stdout,
                    "headSha: {}",
                    st.head_sha.as_deref().unwrap_or("none")
                );
                let _ = writeln!(stdout, "status: ok");
            }
            EXIT_OK
        }
        Err(e) => write_engine_error(stderr, &e),
    }
}

fn cmd_search<W1: Write, W2: Write>(
    backend: &KbBackend,
    args: &[String],
    stdout: &mut W1,
    stderr: &mut W2,
) -> i32 {
    let mut query_parts: Vec<String> = Vec::new();
    let mut limit: usize = 10;
    let mut as_json = false;
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--json" {
            as_json = true;
            i += 1;
        } else if args[i] == "--limit" {
            if i + 1 >= args.len() {
                let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: --limit 缺少参数");
                return EXIT_USAGE_OR_NOT_FOUND;
            }
            match args[i + 1].parse::<usize>() {
                Ok(n) if n > 0 => limit = n,
                _ => {
                    let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: --limit 必须为正整数");
                    return EXIT_USAGE_OR_NOT_FOUND;
                }
            }
            i += 2;
        } else if let Some(val) = args[i].strip_prefix("--limit=") {
            match val.parse::<usize>() {
                Ok(n) if n > 0 => limit = n,
                _ => {
                    let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: --limit 必须为正整数");
                    return EXIT_USAGE_OR_NOT_FOUND;
                }
            }
            i += 1;
        } else if args[i].starts_with("--") {
            let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: 未知参数 {}", args[i]);
            return EXIT_USAGE_OR_NOT_FOUND;
        } else {
            query_parts.push(args[i].clone());
            i += 1;
        }
    }
    if query_parts.is_empty() {
        let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: kb search 需要 <query> 参数");
        return EXIT_USAGE_OR_NOT_FOUND;
    }
    let query = query_parts.join(" ");
    match backend.search(&query, limit) {
        Ok(res) => {
            if as_json {
                let _ = writeln!(
                    stdout,
                    "{}",
                    serde_json::to_string_pretty(&res).unwrap_or_default()
                );
                return EXIT_OK;
            }
            let _ = writeln!(
                stdout,
                "headSha: {}",
                res.head_sha.as_deref().unwrap_or("none")
            );
            let _ = writeln!(stdout, "query: {}", res.query);
            let _ = writeln!(stdout, "hits: {}", res.hits.len());
            for hit in &res.hits {
                let _ = writeln!(stdout, "---");
                let _ = writeln!(
                    stdout,
                    "id: {} | score: {:.2} | title: {}",
                    hit.card.id, hit.score, hit.card.title
                );
                if let Some(sup) = &hit.card.superseded_by {
                    let _ = writeln!(stdout, "supersededBy: {sup}");
                }
                if !hit.card.cues.is_empty() {
                    let _ = writeln!(stdout, "cues: {}", hit.card.cues.join(", "));
                }
                if !hit.congeners.is_empty() {
                    let list: Vec<String> = hit
                        .congeners
                        .iter()
                        .map(|c| format!("{}({})", c.id, c.title))
                        .collect();
                    let _ = writeln!(stdout, "congeners: {}", list.join(", "));
                }
                if !hit.adjacents.is_empty() {
                    let list: Vec<String> = hit
                        .adjacents
                        .iter()
                        .map(|a| format!("{}({})", a.id, a.title))
                        .collect();
                    let _ = writeln!(stdout, "adjacents: {}", list.join(", "));
                }
                if !hit.links.refs.is_empty() {
                    let list: Vec<String> = hit
                        .links
                        .refs
                        .iter()
                        .map(|r| format!("{}({})", r.id, r.title))
                        .collect();
                    let _ = writeln!(stdout, "refs: {}", list.join(", "));
                }
                if !hit.links.cited_by.is_empty() {
                    let list: Vec<String> = hit
                        .links
                        .cited_by
                        .iter()
                        .map(|c| format!("{}({})", c.id, c.title))
                        .collect();
                    let _ = writeln!(stdout, "citedBy: {}", list.join(", "));
                }
                let _ = writeln!(stdout, "body:\n{}", hit.card.body);
            }
            EXIT_OK
        }
        Err(e) => write_engine_error(stderr, &e),
    }
}

fn cmd_show<W1: Write, W2: Write>(
    backend: &KbBackend,
    args: &[String],
    stdout: &mut W1,
    stderr: &mut W2,
) -> i32 {
    let mut id: Option<String> = None;
    let mut as_json = false;
    for arg in args {
        if arg == "--json" {
            as_json = true;
        } else if arg.starts_with("--") {
            let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: 未知参数 {arg}");
            return EXIT_USAGE_OR_NOT_FOUND;
        } else if id.is_none() {
            id = Some(arg.clone());
        } else {
            let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: 用法: kb show <id> [--json]");
            return EXIT_USAGE_OR_NOT_FOUND;
        }
    }
    let Some(id) = id else {
        let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: 用法: kb show <id> [--json]");
        return EXIT_USAGE_OR_NOT_FOUND;
    };
    match backend.get_card(&id) {
        Ok(detail) => {
            if as_json {
                let _ = writeln!(
                    stdout,
                    "{}",
                    serde_json::to_string_pretty(&detail).unwrap_or_default()
                );
                return EXIT_OK;
            }
            let _ = writeln!(
                stdout,
                "headSha: {}",
                detail.head_sha.as_deref().unwrap_or("none")
            );
            let _ = writeln!(stdout, "id: {}", detail.card.id);
            let _ = writeln!(stdout, "title: {}", detail.card.title);
            let _ = writeln!(stdout, "created: {}", detail.card.created);
            let _ = writeln!(stdout, "cues: {}", detail.card.cues.join(", "));
            let _ = writeln!(
                stdout,
                "supersededBy: {}",
                detail.card.superseded_by.as_deref().unwrap_or("none")
            );
            let _ = writeln!(
                stdout,
                "congeners: {}",
                format_ref_list(&detail.congeners)
            );
            let _ = writeln!(
                stdout,
                "adjacents: {}",
                format_ref_list(&detail.adjacents)
            );
            let _ = writeln!(stdout, "refs: {}", format_ref_list(&detail.links.refs));
            let _ = writeln!(
                stdout,
                "mentions: {}",
                format_ref_list(&detail.links.mentions)
            );
            let _ = writeln!(
                stdout,
                "citedBy: {}",
                format_ref_list(&detail.links.cited_by)
            );
            let _ = writeln!(
                stdout,
                "supersedes: {}",
                format_ref_list(&detail.links.supersedes)
            );
            if !detail.facets.is_empty() {
                for (k, v) in &detail.facets {
                    let _ = writeln!(stdout, "facet[{k}]: {v}");
                }
            }
            if !detail.issues.is_empty() {
                let _ = writeln!(stdout, "issues:");
                for issue in &detail.issues {
                    write_issue(stdout, issue);
                }
            }
            let _ = writeln!(stdout, "body:\n{}", detail.card.body);
            EXIT_OK
        }
        Err(e) => write_engine_error(stderr, &e),
    }
}

fn cmd_check<W1: Write, W2: Write>(
    backend: &KbBackend,
    args: &[String],
    stdout: &mut W1,
    stderr: &mut W2,
) -> i32 {
    let as_json = args.iter().any(|a| a == "--json");
    if args.iter().any(|a| a != "--json") {
        let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: kb check 仅支持 --json");
        return EXIT_USAGE_OR_NOT_FOUND;
    }
    match backend.check() {
        Ok(res) => {
            let err_count = res
                .issues
                .iter()
                .filter(|i| i.level == IssueLevel::Error)
                .count();
            if as_json {
                let _ = writeln!(
                    stdout,
                    "{}",
                    serde_json::to_string_pretty(&res).unwrap_or_default()
                );
            } else {
                let _ = writeln!(
                    stdout,
                    "headSha: {}",
                    res.head_sha.as_deref().unwrap_or("none")
                );
                let warn_count = res
                    .issues
                    .iter()
                    .filter(|i| i.level == IssueLevel::Warn)
                    .count();
                let _ = writeln!(stdout, "errors: {err_count}, warnings: {warn_count}");
                for issue in &res.issues {
                    write_issue(stdout, issue);
                }
            }
            if err_count > 0 {
                EXIT_VALIDATION_ERROR
            } else {
                EXIT_OK
            }
        }
        Err(e) => write_engine_error(stderr, &e),
    }
}

fn cmd_submit<R: Read, W1: Write, W2: Write>(
    backend: &KbBackend,
    args: &[String],
    stdin: &mut R,
    stdout: &mut W1,
    stderr: &mut W2,
) -> i32 {
    let mut author: Option<String> = None;
    let mut rationale: Option<String> = None;
    let mut base_sha: Option<String> = None;
    let mut idempotency_key: Option<String> = None;
    let mut dry_run = false;
    let mut as_json = false;
    let mut ops_source: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--author" => {
                if i + 1 >= args.len() {
                    let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: --author 缺少参数");
                    return EXIT_USAGE_OR_NOT_FOUND;
                }
                author = Some(args[i + 1].clone());
                i += 2;
            }
            "--rationale" => {
                if i + 1 >= args.len() {
                    let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: --rationale 缺少参数");
                    return EXIT_USAGE_OR_NOT_FOUND;
                }
                rationale = Some(args[i + 1].clone());
                i += 2;
            }
            "--base-sha" => {
                if i + 1 >= args.len() {
                    let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: --base-sha 缺少参数");
                    return EXIT_USAGE_OR_NOT_FOUND;
                }
                base_sha = Some(args[i + 1].clone());
                i += 2;
            }
            "--idempotency-key" => {
                if i + 1 >= args.len() {
                    let _ = writeln!(
                        stderr,
                        "error[E_INVALID_ARGUMENT]: --idempotency-key 缺少参数"
                    );
                    return EXIT_USAGE_OR_NOT_FOUND;
                }
                idempotency_key = Some(args[i + 1].clone());
                i += 2;
            }
            "--dry-run" => {
                dry_run = true;
                i += 1;
            }
            "--json" => {
                as_json = true;
                i += 1;
            }
            "--ops-json" => {
                if i + 1 >= args.len() {
                    let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: --ops-json 缺少参数");
                    return EXIT_USAGE_OR_NOT_FOUND;
                }
                ops_source = Some(args[i + 1].clone());
                i += 2;
            }
            "-" => {
                ops_source = Some("-".to_string());
                i += 1;
            }
            other => {
                let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: 未知参数 {other}");
                return EXIT_USAGE_OR_NOT_FOUND;
            }
        }
    }

    let Some(author) = author else {
        let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: 缺少 --author 参数");
        return EXIT_USAGE_OR_NOT_FOUND;
    };
    let Some(rationale) = rationale else {
        let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: 缺少 --rationale 参数");
        return EXIT_USAGE_OR_NOT_FOUND;
    };
    let Some(source) = ops_source else {
        let _ = writeln!(
            stderr,
            "error[E_INVALID_ARGUMENT]: 必须指定 --ops-json <file> 或 -"
        );
        return EXIT_USAGE_OR_NOT_FOUND;
    };

    let raw_json = if source == "-" {
        let mut buf = String::new();
        if let Err(e) = stdin.read_to_string(&mut buf) {
            let _ = writeln!(stderr, "error[E_INTERNAL]: 读取标准输入失败: {e}");
            return EXIT_INTERNAL_OR_LOCK;
        }
        buf
    } else {
        match fs::read_to_string(&source) {
            Ok(s) => s,
            Err(e) => {
                let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: 读取文件 {source} 失败: {e}");
                return EXIT_USAGE_OR_NOT_FOUND;
            }
        }
    };

    let (ops, json_base_sha, json_idem_key) = match parse_ops_payload(&raw_json) {
        Ok(parsed) => parsed,
        Err(msg) => {
            let _ = writeln!(stderr, "error[E_INVALID_ARGUMENT]: {msg}");
            return EXIT_USAGE_OR_NOT_FOUND;
        }
    };

    let tx = CommitInput {
        base_sha: base_sha.or(json_base_sha),
        author,
        rationale,
        idempotency_key: idempotency_key.or(json_idem_key),
        ops,
    };

    match backend.commit(tx, dry_run) {
        Ok(res) => {
            if as_json {
                let _ = writeln!(
                    stdout,
                    "{}",
                    serde_json::to_string_pretty(&res).unwrap_or_default()
                );
                return EXIT_OK;
            }
            let _ = writeln!(stdout, "status: {}", res.status);
            let _ = writeln!(stdout, "dryRun: {}", res.dry_run);
            let _ = writeln!(
                stdout,
                "headSha: {}",
                res.head_sha.as_deref().unwrap_or("none")
            );
            if !res.assigned_ids.is_empty() {
                let pairs: Vec<String> = res
                    .assigned_ids
                    .iter()
                    .map(|(k, v)| format!("{k} -> {v}"))
                    .collect();
                let _ = writeln!(stdout, "assignedIds: {}", pairs.join(", "));
            }
            for issue in &res.issues {
                write_issue(stdout, issue);
            }
            EXIT_OK
        }
        Err(e) => write_engine_error(stderr, &e),
    }
}

fn format_ref_list(refs: &[kb_engine::CardRef]) -> String {
    if refs.is_empty() {
        return "none".to_string();
    }
    refs.iter()
        .map(|r| match &r.superseded_by {
            Some(sup) => format!("{}({} -> superseded by {})", r.id, r.title, sup),
            None => format!("{}({})", r.id, r.title),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn write_issue<W: Write>(out: &mut W, issue: &Issue) {
    let lvl = match issue.level {
        IssueLevel::Error => "ERROR",
        IssueLevel::Warn => "WARN",
    };
    let target = issue.target.as_deref().unwrap_or("-");
    let _ = writeln!(out, "[{lvl}] {} ({target}): {}", issue.code, issue.message);
    if let Some(hint) = &issue.hint {
        let _ = writeln!(out, "  hint: {hint}");
    }
}

fn write_engine_error<W: Write>(stderr: &mut W, err: &EngineError) -> i32 {
    let _ = writeln!(stderr, "error[{}]: {}", err.code, err.message);
    for issue in &err.issues {
        write_issue(stderr, issue);
    }
    map_engine_error_exit_code(err)
}

fn print_usage<W: Write>(out: &mut W) {
    let _ = writeln!(out, "用法: kb [--repo <file-uri|abs-path>] <command>");
    let _ = writeln!(out, "环境变量: KB_REPO_URI (本地目录) | KB_API_URL (远程 API 根路径)");
    let _ = writeln!(out, "命令:");
    let _ = writeln!(out, "  --health [--json]");
    let _ = writeln!(out, "  init [--json]");
    let _ = writeln!(out, "  search <query> [--limit <n>] [--json]");
    let _ = writeln!(out, "  show <id> [--json]");
    let _ = writeln!(out, "  check [--json]");
    let _ = writeln!(
        out,
        "  submit --author <a> --rationale <r> [--base-sha <s>] [--idempotency-key <k>] [--dry-run] [--json] (--ops-json <file> | -)"
    );
}
