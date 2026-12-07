pub mod config;
pub mod local;
pub mod ops;
pub mod queue;
pub mod remote;
pub mod resolver;
pub mod uri;

use anyhow::{bail, Context, Result};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::str::FromStr;
use todo_core::{Priority, Status};

use crate::config::{CliConfig, TargetMode};
use crate::local::{
    check_local_health, create_done_task_local, create_project_local, delete_tasks_local,
    get_task_local, list_projects_local, list_tasks_local, merge_tasks_local,
    neighbors_task_local, reindex_tasks_local, search_tasks_local, submit_ops_local,
    update_project_local, update_task_local,
};
use crate::ops::{
    build_task_tree, parse_clearable, SubmitPayload, TaskFilter, TaskTreeNode, TaskUpdate,
};
use crate::queue::{enqueue, load_queue, push_queue, QueuedTask};
use crate::remote::{
    check_remote_health, create_done_task_remote, create_project_remote, delete_tasks_remote,
    get_task_remote, list_projects_remote, list_tasks_remote, merge_tasks_remote,
    neighbors_task_remote, search_tasks_remote, submit_ops_remote, update_project_remote,
    update_task_remote, RemoteError,
};
use crate::uri::resolve_project_uri;

const HELP_CORE: &str = "\
todo - SUMM-Todo CLI

USAGE:
  todo done --project-path <PATH> --title <TEXT> --record <TEXT> --result <TEXT> [--project-name <NAME>]
  todo ls [--project <ID_OR_NAME>] [--status <pending|in_progress|done>] [--period <today|week|month>] [--roots] [--json]
  todo tree [--project <ID_OR_NAME>] [--status <pending|in_progress|done>] [--depth <N>] [--json]
  todo search <QUERY> [--project <ID_OR_NAME>] [--status <pending|in_progress|done>] [--limit <N>] [--json]
  todo show <TASK_ID> [--json]
  todo neighbors <TASK_ID> [--json]
  todo update <TASK_ID> [OPTIONS]
  todo merge --into <TARGET_ID> <SOURCE_ID>... [OPTIONS]
  todo submit [--dry-run] [--json-out] [INPUT]
  todo reindex [--dry-run] [--json-out]
  todo rm <TASK_ID>... [--json-out]
  todo project ls [--json]
  todo project create --name <NAME> [--path <PATH>] [--description <TEXT>] [--json-out]
  todo project update <PROJECT_ID> [--name <NAME>] [--path <PATH|none>] [--description <TEXT|none>] [--json-out]
  todo queue ls [--json]
  todo queue push
  todo --health

COMMANDS:
  done         Create a completed task directly
  ls           List tasks with optional project, status, period, or --roots filters
  tree         Show lightweight task hierarchy skeleton (id, status, title)
  search       BM25 search tasks and attach O(1) ursi-id neighbors
  show         Show full details of a single task
  neighbors    Show O(1) ursi-id neighborhood (congeners & adjacents) for a task
  update       Update task fields and parent_id / pre_id relations
  merge        Merge multiple granular tasks into a target intent-level task
  submit       Execute batch ops JSON (create/update/merge/rm with $tempId & --dry-run)
  reindex      Re-allocate all existing task IDs into clean ursi-id sequences (local DB)
  rm           Delete one or more tasks (clears dangling parent_id/pre_id links)
  project      Manage projects (ls, create, update)
  queue ls     List locally queued tasks waiting to be pushed
  queue push   Push locally queued tasks to the remote API
  --health     Check configuration and connectivity to local DB or remote API

OPTIONS FOR `done`:
  --project-path <PATH>   Project directory path or location URI (alias: --path) [required]
  --title <TEXT>          Task title [required unless --title-file or --json]
  --title-file <FILE>     Read task title from file ('-' for stdin)
  --record <TEXT>         Work process record / log (alias: --log) [required unless --record-file or --json]
  --record-file <FILE>    Read record from file ('-' for stdin; alias: --log-file)
  --result <TEXT>         Task result [required unless --result-file or --json]
  --result-file <FILE>    Read result from file ('-' for stdin)
  --project-name <NAME>   Optional project name (matched before project path URI)
  --parent <ID>           Optional parent task ID (allocates congener ID e.g. 1a)
  --pre <ID>              Optional predecessor task ID (allocates adjacent ID e.g. 2 or 1A)
  --json <INPUT>          JSON payload (inline JSON, '@file', or '-' for stdin)

OPTIONS FOR `update`:
  --title <TEXT>          New task title
  --status <STATUS>       pending | in_progress | done
  --priority <PRIORITY>   high | medium | low
  --project <ID_OR_NAME>  Assign project ('none' to clear)
  --parent <ID>           Set parent_id ('none' to clear)
  --pre <ID>              Set pre_id ('none' to clear)
  --record <TEXT>         Set process record / log (alias: --log; 'none' to clear)
  --record-file <FILE>    Read log from file ('-' for stdin; alias: --log-file)
  --result <TEXT>         Set task result ('none' to clear)
  --result-file <FILE>    Read result from file ('-' for stdin)
  --json <INPUT>          JSON payload (inline JSON, '@file', or '-' for stdin)
  --json-out              Print updated task as JSON

OPTIONS FOR `merge`:
  --into <TARGET_ID>      Target task ID to keep and merge into [required]
  <SOURCE_ID>...          One or more source task IDs to merge and delete [required]
  --title <TEXT>          Override target task title (recommended: intent-level summary)
  --record <TEXT>         Override merged process record / log (alias: --log)
  --record-file <FILE>    Read log from file ('-' for stdin; alias: --log-file)
  --result <TEXT>         Override merged result
  --result-file <FILE>    Read result from file ('-' for stdin)
  --dry-run               Preview merge plan and relation redirects without writing
  --json <INPUT>          JSON payload (inline JSON, '@file', or '-' for stdin)
  --json-out              Print merge plan / outcome as JSON
";

const HELP_ENV: &str = "\nENV:
  URSI_DATA_DIR / TODO_DB_PATH    Local DB (default: ~/.ursi/todo/todo.db)
  TODO_API_URL + TODO_DEVICE      Remote mode & ssh://<device> name
  TODO_QUEUE_PATH                 Offline queue path
";

pub fn format_help(configured: bool) -> String {
    if configured {
        HELP_CORE.to_string()
    } else {
        format!("{HELP_CORE}{HELP_ENV}")
    }
}

#[derive(Debug, Default, Deserialize)]
struct DoneJsonInput {
    project_path: Option<String>,
    project_name: Option<String>,
    title: Option<String>,
    record: Option<String>,
    log: Option<String>,
    result: Option<String>,
    parent_id: Option<String>,
    pre_id: Option<String>,
}

#[derive(Debug, Default)]
struct DoneArgs {
    project_path: Option<String>,
    project_name: Option<String>,
    title: Option<String>,
    title_file: Option<String>,
    record: Option<String>,
    record_file: Option<String>,
    result: Option<String>,
    result_file: Option<String>,
    parent_id: Option<String>,
    pre_id: Option<String>,
    json: Option<String>,
}

fn take_value<'a>(
    flag: &str,
    inline: Option<&'a str>,
    iter: &mut std::slice::Iter<'a, String>,
) -> Result<String> {
    if let Some(val) = inline {
        return Ok(val.to_string());
    }
    iter.next()
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("Missing value for {flag}"))
}

fn read_json_payload<T: for<'de> Deserialize<'de>, R: Read>(
    json_arg: &str,
    stdin: &mut R,
    stdin_used: &mut bool,
) -> Result<T> {
    let raw_json = if json_arg == "-" {
        read_text_source("-", stdin, stdin_used)?
    } else if let Some(path) = json_arg.strip_prefix('@') {
        read_text_source(path, stdin, stdin_used)?
    } else {
        json_arg.to_string()
    };
    serde_json::from_str(&raw_json).context("Invalid JSON passed to --json")
}

fn read_text_source<R: Read>(
    source: &str,
    stdin: &mut R,
    stdin_used: &mut bool,
) -> Result<String> {
    if source == "-" {
        if *stdin_used {
            bail!("stdin ('-') can only be used for one input");
        }
        *stdin_used = true;
        let mut buf = String::new();
        stdin
            .read_to_string(&mut buf)
            .context("Failed to read from stdin")?;
        return Ok(buf);
    }
    std::fs::read_to_string(source).with_context(|| format!("Failed to read file: {source}"))
}

fn parse_done_args<R: Read>(args: &[String], stdin: &mut R) -> Result<DoneInput> {
    let mut parsed = DoneArgs::default();
    let mut iter = args.iter();

    while let Some(arg) = iter.next() {
        if arg == "-h" || arg == "--help" {
            bail!("__HELP__");
        }
        let (flag, inline) = match arg.split_once('=') {
            Some((k, v)) => (k, Some(v)),
            None => (arg.as_str(), None),
        };
        match flag {
            "--project-path" | "--path" => {
                parsed.project_path = Some(take_value(flag, inline, &mut iter)?);
            }
            "--project-name" => {
                parsed.project_name = Some(take_value(flag, inline, &mut iter)?);
            }
            "--title" => {
                parsed.title = Some(take_value(flag, inline, &mut iter)?);
            }
            "--title-file" => {
                parsed.title_file = Some(take_value(flag, inline, &mut iter)?);
            }
            "--record" | "--log" => {
                parsed.record = Some(take_value(flag, inline, &mut iter)?);
            }
            "--record-file" | "--log-file" => {
                parsed.record_file = Some(take_value(flag, inline, &mut iter)?);
            }
            "--result" => {
                parsed.result = Some(take_value(flag, inline, &mut iter)?);
            }
            "--result-file" => {
                parsed.result_file = Some(take_value(flag, inline, &mut iter)?);
            }
            "--parent" | "--parent-id" => {
                parsed.parent_id = Some(take_value(flag, inline, &mut iter)?);
            }
            "--pre" | "--pre-id" => {
                parsed.pre_id = Some(take_value(flag, inline, &mut iter)?);
            }
            "--json" => {
                parsed.json = Some(take_value(flag, inline, &mut iter)?);
            }
            other => bail!("Unknown option: {other}"),
        }
    }

    let mut stdin_used = false;
    let mut json_input = DoneJsonInput::default();
    if let Some(json_arg) = &parsed.json {
        let raw_json = if json_arg == "-" {
            read_text_source("-", stdin, &mut stdin_used)?
        } else if let Some(path) = json_arg.strip_prefix('@') {
            read_text_source(path, stdin, &mut stdin_used)?
        } else {
            json_arg.clone()
        };
        json_input =
            serde_json::from_str(&raw_json).context("Invalid JSON passed to --json")?;
    }

    let title_from_file = match &parsed.title_file {
        Some(src) => Some(read_text_source(src, stdin, &mut stdin_used)?),
        None => None,
    };
    let record_from_file = match &parsed.record_file {
        Some(src) => Some(read_text_source(src, stdin, &mut stdin_used)?),
        None => None,
    };
    let result_from_file = match &parsed.result_file {
        Some(src) => Some(read_text_source(src, stdin, &mut stdin_used)?),
        None => None,
    };

    let project_path = parsed
        .project_path
        .or(json_input.project_path)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow::anyhow!("--project-path is required"))?;

    let project_name = parsed
        .project_name
        .or(json_input.project_name)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let title = parsed
        .title
        .or(title_from_file)
        .or(json_input.title)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow::anyhow!("--title is required and cannot be empty"))?;

    let record = parsed
        .record
        .or(record_from_file)
        .or(json_input.record)
        .or(json_input.log)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow::anyhow!("--record is required and cannot be empty"))?;

    let result = parsed
        .result
        .or(result_from_file)
        .or(json_input.result)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow::anyhow!("--result is required and cannot be empty"))?;

    let parent_id = parsed
        .parent_id
        .or(json_input.parent_id)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let pre_id = parsed
        .pre_id
        .or(json_input.pre_id)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    Ok(DoneInput {
        project_path,
        project_name,
        title,
        record,
        result,
        parent_id,
        pre_id,
    })
}

struct DoneInput {
    project_path: String,
    project_name: Option<String>,
    title: String,
    record: String,
    result: String,
    parent_id: Option<String>,
    pre_id: Option<String>,
}

pub async fn run_cli<R: Read, W1: Write, W2: Write>(
    args: &[String],
    stdin: R,
    stdout: &mut W1,
    stderr: &mut W2,
) -> i32 {
    if args.is_empty()
        || matches!(
            args[0].as_str(),
            "-h" | "--help" | "help"
        )
    {
        let configured = CliConfig::from_env().is_ok_and(|cfg| cfg.is_configured());
        let _ = write!(stdout, "{}", format_help(configured));
        return 0;
    }
    if matches!(args[0].as_str(), "-V" | "--version") {
        let _ = writeln!(stdout, "todo-cli {}", env!("CARGO_PKG_VERSION"));
        return 0;
    }

    let config = match CliConfig::from_env() {
        Ok(cfg) => cfg,
        Err(err) => {
            let _ = writeln!(stderr, "Error: {err}");
            return 1;
        }
    };

    run_cli_with_config(args, stdin, stdout, stderr, &config).await
}

pub async fn run_cli_with_config<R: Read, W1: Write, W2: Write>(
    args: &[String],
    mut stdin: R,
    stdout: &mut W1,
    stderr: &mut W2,
    config: &CliConfig,
) -> i32 {
    if args.is_empty()
        || matches!(args[0].as_str(), "-h" | "--help" | "help")
    {
        let _ = write!(stdout, "{}", format_help(config.is_configured()));
        return 0;
    }

    match args[0].as_str() {
        "done" => match parse_done_args(&args[1..], &mut stdin) {
            Ok(input) => match handle_done(config, input, stdout, stderr).await {
                Ok(()) => 0,
                Err(err) => {
                    let _ = writeln!(stderr, "Error: {err}");
                    1
                }
            },
            Err(err) if err.to_string() == "__HELP__" => {
                let _ = write!(stdout, "{}", format_help(config.is_configured()));
                0
            }
            Err(err) => {
                let _ = writeln!(stderr, "Error: {err}");
                2
            }
        },
        "ls" => match handle_ls(config, &args[1..], stdout).await {
            Ok(()) => 0,
            Err(err) if err.to_string() == "__HELP__" => {
                let _ = write!(stdout, "{}", format_help(config.is_configured()));
                0
            }
            Err(err) => {
                let _ = writeln!(stderr, "Error: {err}");
                1
            }
        },
        "tree" => match handle_tree(config, &args[1..], stdout).await {
            Ok(()) => 0,
            Err(err) if err.to_string() == "__HELP__" => {
                let _ = write!(stdout, "{}", format_help(config.is_configured()));
                0
            }
            Err(err) => {
                let _ = writeln!(stderr, "Error: {err}");
                1
            }
        },
        "search" => match handle_search(config, &args[1..], stdout).await {
            Ok(()) => 0,
            Err(err) if err.to_string() == "__HELP__" => {
                let _ = write!(stdout, "{}", format_help(config.is_configured()));
                0
            }
            Err(err) => {
                let _ = writeln!(stderr, "Error: {err}");
                1
            }
        },
        "show" => match handle_show(config, &args[1..], stdout).await {
            Ok(()) => 0,
            Err(err) if err.to_string() == "__HELP__" => {
                let _ = write!(stdout, "{}", format_help(config.is_configured()));
                0
            }
            Err(err) => {
                let _ = writeln!(stderr, "Error: {err}");
                1
            }
        },
        "neighbors" => match handle_neighbors(config, &args[1..], stdout).await {
            Ok(()) => 0,
            Err(err) if err.to_string() == "__HELP__" => {
                let _ = write!(stdout, "{}", format_help(config.is_configured()));
                0
            }
            Err(err) => {
                let _ = writeln!(stderr, "Error: {err}");
                1
            }
        },
        "update" => match handle_update(config, &args[1..], &mut stdin, stdout).await {
            Ok(()) => 0,
            Err(err) if err.to_string() == "__HELP__" => {
                let _ = write!(stdout, "{}", format_help(config.is_configured()));
                0
            }
            Err(err) => {
                let _ = writeln!(stderr, "Error: {err}");
                1
            }
        },
        "merge" => match handle_merge(config, &args[1..], &mut stdin, stdout).await {
            Ok(()) => 0,
            Err(err) if err.to_string() == "__HELP__" => {
                let _ = write!(stdout, "{}", format_help(config.is_configured()));
                0
            }
            Err(err) => {
                let _ = writeln!(stderr, "Error: {err}");
                1
            }
        },
        "submit" => match handle_submit(config, &args[1..], &mut stdin, stdout).await {
            Ok(()) => 0,
            Err(err) if err.to_string() == "__HELP__" => {
                let _ = write!(stdout, "{}", format_help(config.is_configured()));
                0
            }
            Err(err) => {
                let _ = writeln!(stderr, "Error: {err}");
                1
            }
        },
        "reindex" => match handle_reindex(config, &args[1..], stdout) {
            Ok(()) => 0,
            Err(err) if err.to_string() == "__HELP__" => {
                let _ = write!(stdout, "{}", format_help(config.is_configured()));
                0
            }
            Err(err) => {
                let _ = writeln!(stderr, "Error: {err}");
                1
            }
        },
        "rm" => match handle_rm(config, &args[1..], stdout).await {
            Ok(()) => 0,
            Err(err) if err.to_string() == "__HELP__" => {
                let _ = write!(stdout, "{}", format_help(config.is_configured()));
                0
            }
            Err(err) => {
                let _ = writeln!(stderr, "Error: {err}");
                1
            }
        },
        "project" => match handle_project(config, &args[1..], &mut stdin, stdout).await {
            Ok(()) => 0,
            Err(err) if err.to_string() == "__HELP__" => {
                let _ = write!(stdout, "{}", format_help(config.is_configured()));
                0
            }
            Err(err) => {
                let _ = writeln!(stderr, "Error: {err}");
                1
            }
        },
        "queue" => match handle_queue(config, &args[1..], stdout).await {
            Ok(()) => 0,
            Err(err) => {
                let _ = writeln!(stderr, "Error: {err}");
                1
            }
        },
        "--health" | "health" => match handle_health(config, stdout).await {
            Ok(()) => 0,
            Err(err) => {
                let _ = writeln!(stderr, "status: error ({err})");
                1
            }
        },
        other => {
            let _ = writeln!(stderr, "Unknown command: {other}\nRun 'todo --help' for usage.");
            2
        }
    }
}

async fn handle_done<W1: Write, W2: Write>(
    config: &CliConfig,
    input: DoneInput,
    stdout: &mut W1,
    stderr: &mut W2,
) -> Result<()> {
    let device = match &config.mode {
        TargetMode::LocalDb { .. } => None,
        TargetMode::RemoteApi { device, .. } => Some(device.as_str()),
    };
    let project_uri =
        resolve_project_uri(&input.project_path, device, config.home_dir.as_deref())?;

    match &config.mode {
        TargetMode::LocalDb { db_path } => {
            let outcome = create_done_task_local(
                db_path,
                input.project_name.as_deref(),
                &project_uri,
                &input.title,
                &input.record,
                &input.result,
                config.home_dir.as_deref(),
                input.parent_id.as_deref(),
                input.pre_id.as_deref(),
            )?;
            writeln!(
                stdout,
                "Created done task {} in project {} ({})",
                outcome.task_id, outcome.project_name, outcome.project_id
            )?;
        }
        TargetMode::RemoteApi { api_url, device } => {
            match create_done_task_remote(
                api_url,
                input.project_name.as_deref(),
                &project_uri,
                &input.title,
                &input.record,
                &input.result,
                config.home_dir.as_deref(),
                input.parent_id.as_deref(),
                input.pre_id.as_deref(),
            )
            .await
            {
                Ok(outcome) => {
                    writeln!(
                        stdout,
                        "Created done task {} in project {} ({})",
                        outcome.task_id, outcome.project_name, outcome.project_id
                    )?;
                    // Auto-push queued items if queue is non-empty.
                    let existing = load_queue(&config.queue_path).unwrap_or_default();
                    if !existing.is_empty() {
                        match push_queue(&config.queue_path, api_url, config.home_dir.as_deref())
                            .await
                        {
                            Ok(summary) => {
                                if summary.pushed > 0 || summary.remaining > 0 {
                                    writeln!(
                                        stdout,
                                        "Queue sync: pushed {}, remaining {}",
                                        summary.pushed, summary.remaining
                                    )?;
                                }
                            }
                            Err(err) => {
                                let _ = writeln!(stderr, "Warning: queue sync failed: {err}");
                            }
                        }
                    }
                }
                Err(RemoteError::Unreachable(reason)) => {
                    let queued = QueuedTask::new(
                        device.clone(),
                        input.project_path,
                        project_uri,
                        input.project_name,
                        input.title,
                        input.record,
                        input.result,
                        Some(reason.clone()),
                    );
                    let id = queued.id.clone();
                    let count = enqueue(&config.queue_path, queued)?;
                    writeln!(
                        stdout,
                        "Remote unreachable; queued task {} locally (queue size: {})",
                        id, count
                    )?;
                }
                Err(RemoteError::ClientError(msg)) => {
                    bail!("{msg}");
                }
            }
        }
    }

    Ok(())
}

async fn handle_queue<W: Write>(
    config: &CliConfig,
    args: &[String],
    stdout: &mut W,
) -> Result<()> {
    let sub = args.first().map(String::as_str).unwrap_or("");
    match sub {
        "ls" => {
            let as_json = args.iter().any(|a| a == "--json");
            let items = load_queue(&config.queue_path)?;
            if as_json {
                writeln!(stdout, "{}", serde_json::to_string_pretty(&items)?)?;
                return Ok(());
            }
            if items.is_empty() {
                writeln!(stdout, "Queue is empty.")?;
                return Ok(());
            }
            for (idx, item) in items.iter().enumerate() {
                let pname = item.project_name.as_deref().unwrap_or("-");
                writeln!(
                    stdout,
                    "{}. [{}] {} | project={} ({}) | title={} | attempts={}",
                    idx + 1,
                    item.id,
                    item.created_at.to_rfc3339(),
                    pname,
                    item.project_uri,
                    item.title,
                    item.attempts
                )?;
                if let Some(err) = &item.last_error {
                    writeln!(stdout, "   last_error: {err}")?;
                }
            }
            Ok(())
        }
        "push" => {
            let TargetMode::RemoteApi { api_url, .. } = &config.mode else {
                bail!("TODO_API_URL must be configured to push queued tasks");
            };
            let summary =
                push_queue(&config.queue_path, api_url, config.home_dir.as_deref()).await?;
            if summary.pushed == 0 && summary.remaining == 0 {
                writeln!(stdout, "Queue is empty.")?;
                return Ok(());
            }
            writeln!(
                stdout,
                "Pushed {} task(s), {} remaining.",
                summary.pushed, summary.remaining
            )?;
            if summary.remaining > 0 {
                let err = summary
                    .last_error
                    .unwrap_or_else(|| "Remote API unavailable".to_string());
                bail!("Failed to push remaining {} task(s): {err}", summary.remaining);
            }
            Ok(())
        }
        other => bail!("Unknown queue subcommand '{other}'. Expected 'ls' or 'push'."),
    }
}

async fn handle_health<W: Write>(config: &CliConfig, stdout: &mut W) -> Result<()> {
    let queue_len = load_queue(&config.queue_path).map(|q| q.len()).unwrap_or(0);
    match &config.mode {
        TargetMode::LocalDb { db_path } => {
            writeln!(stdout, "mode: local")?;
            writeln!(stdout, "db_path: {}", db_path.display())?;
            writeln!(stdout, "queue_path: {} ({queue_len} queued)", config.queue_path.display())?;
            let (projects, tasks) = check_local_health(db_path)?;
            writeln!(stdout, "status: ok (projects={projects}, tasks={tasks})")?;
        }
        TargetMode::RemoteApi { api_url, device } => {
            writeln!(stdout, "mode: remote")?;
            writeln!(stdout, "api_url: {api_url}")?;
            writeln!(stdout, "device: {device}")?;
            writeln!(stdout, "queue_path: {} ({queue_len} queued)", config.queue_path.display())?;
            check_remote_health(api_url).await?;
            writeln!(stdout, "status: ok")?;
        }
    }
    Ok(())
}

async fn handle_ls<W: Write>(config: &CliConfig, args: &[String], stdout: &mut W) -> Result<()> {
    let mut filter = TaskFilter::default();
    let mut as_json = false;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == "-h" || arg == "--help" {
            bail!("__HELP__");
        }
        if arg == "--json" {
            as_json = true;
            continue;
        }
        if arg == "--roots" {
            filter.roots_only = true;
            continue;
        }
        let (flag, inline) = match arg.split_once('=') {
            Some((k, v)) => (k, Some(v)),
            None => (arg.as_str(), None),
        };
        match flag {
            "--project" => filter.project = Some(take_value(flag, inline, &mut iter)?),
            "--status" => {
                let raw = take_value(flag, inline, &mut iter)?;
                filter.status = Some(Status::from_str(&raw).map_err(|e| anyhow::anyhow!("{e}"))?);
            }
            "--period" => filter.period = Some(take_value(flag, inline, &mut iter)?),
            other => bail!("Unknown option for ls: {other}"),
        }
    }

    let all_tasks = match &config.mode {
        TargetMode::LocalDb { db_path } => list_tasks_local(db_path, &filter)?,
        TargetMode::RemoteApi { api_url, .. } => {
            list_tasks_remote(api_url, &filter).await.map_err(anyhow::Error::from)?
        }
    };

    let mut child_counts: HashMap<String, usize> = HashMap::new();
    for t in &all_tasks {
        if let Some(pid) = &t.parent_id {
            *child_counts.entry(pid.clone()).or_insert(0) += 1;
        }
    }

    let tasks: Vec<_> = if filter.roots_only {
        let ids: HashSet<&str> = all_tasks.iter().map(|t| t.id.as_str()).collect();
        all_tasks
            .iter()
            .filter(|t| {
                t.parent_id
                    .as_deref()
                    .map_or(true, |pid| !ids.contains(pid) || pid == t.id)
            })
            .cloned()
            .collect()
    } else {
        all_tasks
    };

    if as_json {
        writeln!(stdout, "{}", serde_json::to_string_pretty(&tasks)?)?;
        return Ok(());
    }
    if tasks.is_empty() {
        writeln!(stdout, "No tasks found.")?;
        return Ok(());
    }
    for task in &tasks {
        let proj = task.project_id.as_deref().unwrap_or("-");
        let parent = task.parent_id.as_deref().unwrap_or("-");
        let pre = task.pre_id.as_deref().unwrap_or("-");
        let kids = child_counts.get(&task.id).copied().unwrap_or(0);
        writeln!(
            stdout,
            "[{}] ({}, {}) {} | project={} parent={} pre={} children={}",
            task.id, task.status, task.priority, task.title, proj, parent, pre, kids
        )?;
    }
    Ok(())
}

fn print_tree_nodes<W: Write>(
    nodes: &[TaskTreeNode],
    prefix: &str,
    stdout: &mut W,
) -> Result<()> {
    let len = nodes.len();
    for (idx, node) in nodes.iter().enumerate() {
        let is_last = idx + 1 == len;
        let branch = if prefix.is_empty() {
            ""
        } else if is_last {
            "└─ "
        } else {
            "├─ "
        };
        let pre_str = node
            .pre_id
            .as_deref()
            .map(|p| format!(" pre={p}"))
            .unwrap_or_default();
        writeln!(
            stdout,
            "{prefix}{branch}[{}] ({}) {}{pre_str}",
            node.id, node.status, node.title
        )?;
        let next_prefix = if prefix.is_empty() {
            "  ".to_string()
        } else if is_last {
            format!("{prefix}   ")
        } else {
            format!("{prefix}│  ")
        };
        print_tree_nodes(&node.children, &next_prefix, stdout)?;
    }
    Ok(())
}

async fn handle_tree<W: Write>(
    config: &CliConfig,
    args: &[String],
    stdout: &mut W,
) -> Result<()> {
    let mut filter = TaskFilter::default();
    let mut max_depth: Option<usize> = None;
    let mut as_json = false;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == "-h" || arg == "--help" {
            bail!("__HELP__");
        }
        if arg == "--json" {
            as_json = true;
            continue;
        }
        let (flag, inline) = match arg.split_once('=') {
            Some((k, v)) => (k, Some(v)),
            None => (arg.as_str(), None),
        };
        match flag {
            "--project" => filter.project = Some(take_value(flag, inline, &mut iter)?),
            "--status" => {
                let raw = take_value(flag, inline, &mut iter)?;
                filter.status = Some(Status::from_str(&raw).map_err(|e| anyhow::anyhow!("{e}"))?);
            }
            "--depth" => {
                let raw = take_value(flag, inline, &mut iter)?;
                max_depth = Some(raw.parse::<usize>().context("Invalid --depth value")?);
            }
            other => bail!("Unknown option for tree: {other}"),
        }
    }

    let tasks = match &config.mode {
        TargetMode::LocalDb { db_path } => list_tasks_local(db_path, &filter)?,
        TargetMode::RemoteApi { api_url, .. } => {
            list_tasks_remote(api_url, &filter).await.map_err(anyhow::Error::from)?
        }
    };

    let tree = build_task_tree(&tasks, max_depth);
    if as_json {
        writeln!(stdout, "{}", serde_json::to_string_pretty(&tree)?)?;
        return Ok(());
    }
    if tree.is_empty() {
        writeln!(stdout, "No tasks found.")?;
        return Ok(());
    }
    print_tree_nodes(&tree, "", stdout)?;
    Ok(())
}

fn handle_reindex<W: Write>(config: &CliConfig, args: &[String], stdout: &mut W) -> Result<()> {
    let mut dry_run = false;
    let mut json_out = false;
    for arg in args {
        if arg == "-h" || arg == "--help" {
            bail!("__HELP__");
        } else if arg == "--dry-run" {
            dry_run = true;
        } else if arg == "--json-out" {
            json_out = true;
        } else {
            bail!("Unknown option for reindex: {arg}");
        }
    }

    let TargetMode::LocalDb { db_path } = &config.mode else {
        bail!("reindex is only supported in local DB mode to guarantee atomic primary-key migration");
    };

    let outcome = reindex_tasks_local(db_path, dry_run)?;
    if json_out {
        writeln!(stdout, "{}", serde_json::to_string_pretty(&outcome)?)?;
    } else {
        let prefix = if outcome.dry_run {
            "[dry-run] Would reindex"
        } else {
            "Reindexed"
        };
        writeln!(stdout, "{prefix} {} task(s) to ursi-id.", outcome.total)?;
        for m in &outcome.mappings {
            writeln!(stdout, "  {} -> {} | {}", m.old_id, m.new_id, m.title)?;
        }
    }
    Ok(())
}

async fn handle_search<W: Write>(
    config: &CliConfig,
    args: &[String],
    stdout: &mut W,
) -> Result<()> {
    let mut query: Option<String> = None;
    let mut filter = TaskFilter::default();
    let mut limit: usize = 5;
    let mut as_json = false;

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == "-h" || arg == "--help" {
            bail!("__HELP__");
        }
        if arg == "--json" {
            as_json = true;
            continue;
        }
        if !arg.starts_with('-') && query.is_none() {
            query = Some(arg.clone());
            continue;
        }
        let (flag, inline) = match arg.split_once('=') {
            Some((k, v)) => (k, Some(v)),
            None => (arg.as_str(), None),
        };
        match flag {
            "--project" => filter.project = Some(take_value(flag, inline, &mut iter)?),
            "--status" => {
                let raw = take_value(flag, inline, &mut iter)?;
                filter.status = Some(Status::from_str(&raw).map_err(|e| anyhow::anyhow!("{e}"))?);
            }
            "--limit" => {
                let raw = take_value(flag, inline, &mut iter)?;
                limit = raw.parse::<usize>().context("Invalid --limit value")?;
            }
            other => bail!("Unknown option or unexpected argument for search: {other}"),
        }
    }

    let query = query
        .filter(|q| !q.trim().is_empty())
        .ok_or_else(|| anyhow::anyhow!("Query is required: todo search <QUERY>"))?;

    let hits = match &config.mode {
        TargetMode::LocalDb { db_path } => search_tasks_local(db_path, &query, &filter, limit)?,
        TargetMode::RemoteApi { api_url, .. } => {
            search_tasks_remote(api_url, &query, &filter, limit)
                .await
                .map_err(anyhow::Error::from)?
        }
    };

    if as_json {
        writeln!(stdout, "{}", serde_json::to_string_pretty(&hits)?)?;
        return Ok(());
    }
    if hits.is_empty() {
        writeln!(stdout, "No matching tasks found.")?;
        return Ok(());
    }
    for hit in &hits {
        let proj = hit.project_id.as_deref().unwrap_or("-");
        let parent = hit.parent_id.as_deref().unwrap_or("-");
        let pre = hit.pre_id.as_deref().unwrap_or("-");
        writeln!(
            stdout,
            "[{}] (score={:.2}, {}) {} | project={} parent={} pre={}",
            hit.id, hit.score, hit.status, hit.title, proj, parent, pre
        )?;
        if !hit.snippet.is_empty() {
            writeln!(stdout, "   snippet: {}", hit.snippet)?;
        }
        if !hit.neighbors.congeners.is_empty() || !hit.neighbors.adjacents.is_empty() {
            writeln!(
                stdout,
                "   neighbors: congeners=[{}] adjacents=[{}]",
                hit.neighbors.congeners.join(", "),
                hit.neighbors.adjacents.join(", ")
            )?;
        }
    }
    Ok(())
}

async fn handle_submit<R: Read, W: Write>(
    config: &CliConfig,
    args: &[String],
    stdin: &mut R,
    stdout: &mut W,
) -> Result<()> {
    let mut dry_run = false;
    let mut json_out = false;
    let mut input_arg: Option<String> = None;

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == "-h" || arg == "--help" {
            bail!("__HELP__");
        }
        if arg == "--dry-run" {
            dry_run = true;
            continue;
        }
        if arg == "--json-out" {
            json_out = true;
            continue;
        }
        if arg == "--json" {
            input_arg = Some(take_value("--json", None, &mut iter)?);
            continue;
        }
        if arg == "-" || !arg.starts_with('-') {
            if input_arg.is_none() {
                input_arg = Some(arg.clone());
                continue;
            }
            bail!("Unexpected argument for submit: {arg}");
        }
        bail!("Unknown option for submit: {arg}");
    }

    let source = input_arg.unwrap_or_else(|| "-".to_string());
    let mut stdin_used = false;
    let payload: SubmitPayload = read_json_payload(&source, stdin, &mut stdin_used)?;

    let outcome = match &config.mode {
        TargetMode::LocalDb { db_path } => submit_ops_local(db_path, &payload, dry_run)?,
        TargetMode::RemoteApi { api_url, .. } => submit_ops_remote(api_url, &payload, dry_run)
            .await
            .map_err(anyhow::Error::from)?,
    };

    if json_out {
        writeln!(stdout, "{}", serde_json::to_string_pretty(&outcome)?)?;
    } else {
        let prefix = if outcome.dry_run {
            "[dry-run] Validated"
        } else {
            "Committed"
        };
        writeln!(
            stdout,
            "{prefix} {} operation(s), assignedIds={}",
            outcome.operations_applied,
            serde_json::to_string(&outcome.assigned_ids)?
        )?;
    }
    Ok(())
}

async fn handle_show<W: Write>(config: &CliConfig, args: &[String], stdout: &mut W) -> Result<()> {
    let mut id: Option<String> = None;
    let mut as_json = false;
    for arg in args {
        if arg == "-h" || arg == "--help" {
            bail!("__HELP__");
        } else if arg == "--json" {
            as_json = true;
        } else if arg.starts_with('-') {
            bail!("Unknown option for show: {arg}");
        } else if id.is_none() {
            id = Some(arg.clone());
        } else {
            bail!("Unexpected argument for show: {arg}");
        }
    }
    let id = id.ok_or_else(|| anyhow::anyhow!("Task ID is required: todo show <TASK_ID>"))?;

    let task = match &config.mode {
        TargetMode::LocalDb { db_path } => get_task_local(db_path, &id)?,
        TargetMode::RemoteApi { api_url, .. } => {
            get_task_remote(api_url, &id).await.map_err(anyhow::Error::from)?
        }
    };

    if as_json {
        writeln!(stdout, "{}", serde_json::to_string_pretty(&task)?)?;
        return Ok(());
    }
    writeln!(stdout, "id: {}", task.id)?;
    writeln!(stdout, "title: {}", task.title)?;
    writeln!(stdout, "status: {}", task.status)?;
    writeln!(stdout, "priority: {}", task.priority)?;
    writeln!(stdout, "project_id: {}", task.project_id.as_deref().unwrap_or("-"))?;
    writeln!(stdout, "parent_id: {}", task.parent_id.as_deref().unwrap_or("-"))?;
    writeln!(stdout, "pre_id: {}", task.pre_id.as_deref().unwrap_or("-"))?;
    if let Some(log) = &task.log {
        writeln!(stdout, "log:\n{log}")?;
    }
    if let Some(result) = &task.result {
        writeln!(stdout, "result:\n{result}")?;
    }
    Ok(())
}

async fn handle_neighbors<W: Write>(
    config: &CliConfig,
    args: &[String],
    stdout: &mut W,
) -> Result<()> {
    let mut id: Option<String> = None;
    let mut as_json = false;
    for arg in args {
        if arg == "-h" || arg == "--help" {
            bail!("__HELP__");
        } else if arg == "--json" {
            as_json = true;
        } else if arg.starts_with('-') {
            bail!("Unknown option for neighbors: {arg}");
        } else if id.is_none() {
            id = Some(arg.clone());
        } else {
            bail!("Unexpected argument for neighbors: {arg}");
        }
    }
    let id =
        id.ok_or_else(|| anyhow::anyhow!("Task ID is required: todo neighbors <TASK_ID>"))?;

    let nb = match &config.mode {
        TargetMode::LocalDb { db_path } => neighbors_task_local(db_path, &id)?,
        TargetMode::RemoteApi { api_url, .. } => neighbors_task_remote(api_url, &id)
            .await
            .map_err(anyhow::Error::from)?,
    };

    if as_json {
        writeln!(stdout, "{}", serde_json::to_string_pretty(&nb)?)?;
        return Ok(());
    }
    writeln!(
        stdout,
        "congeners: {}",
        if nb.congeners.is_empty() {
            "-".to_string()
        } else {
            nb.congeners.join(", ")
        }
    )?;
    writeln!(
        stdout,
        "adjacents: {}",
        if nb.adjacents.is_empty() {
            "-".to_string()
        } else {
            nb.adjacents.join(", ")
        }
    )?;
    Ok(())
}

#[derive(Debug, Default, Deserialize)]
struct UpdateJsonInput {
    title: Option<String>,
    status: Option<String>,
    priority: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    project_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    parent_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pre_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    record: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    log: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    result: Option<Option<String>>,
}

fn deserialize_double_option<'de, D, T>(deserializer: D) -> std::result::Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

async fn handle_update<R: Read, W: Write>(
    config: &CliConfig,
    args: &[String],
    stdin: &mut R,
    stdout: &mut W,
) -> Result<()> {
    let mut id: Option<String> = None;
    let mut update = TaskUpdate::default();
    let mut record_file: Option<String> = None;
    let mut result_file: Option<String> = None;
    let mut json_arg: Option<String> = None;
    let mut json_out = false;

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == "-h" || arg == "--help" {
            bail!("__HELP__");
        }
        if arg == "--json-out" {
            json_out = true;
            continue;
        }
        if !arg.starts_with('-') && id.is_none() {
            id = Some(arg.clone());
            continue;
        }
        let (flag, inline) = match arg.split_once('=') {
            Some((k, v)) => (k, Some(v)),
            None => (arg.as_str(), None),
        };
        match flag {
            "--title" => update.title = Some(take_value(flag, inline, &mut iter)?),
            "--status" => {
                let raw = take_value(flag, inline, &mut iter)?;
                update.status = Some(Status::from_str(&raw).map_err(|e| anyhow::anyhow!("{e}"))?);
            }
            "--priority" => {
                let raw = take_value(flag, inline, &mut iter)?;
                update.priority =
                    Some(Priority::from_str(&raw).map_err(|e| anyhow::anyhow!("{e}"))?);
            }
            "--project" | "--project-id" => {
                let raw = take_value(flag, inline, &mut iter)?;
                update.project_id = Some(parse_clearable(&raw));
            }
            "--parent" | "--parent-id" => {
                let raw = take_value(flag, inline, &mut iter)?;
                update.parent_id = Some(parse_clearable(&raw));
            }
            "--pre" | "--pre-id" => {
                let raw = take_value(flag, inline, &mut iter)?;
                update.pre_id = Some(parse_clearable(&raw));
            }
            "--record" | "--log" => {
                let raw = take_value(flag, inline, &mut iter)?;
                update.log = Some(parse_clearable(&raw));
            }
            "--record-file" | "--log-file" => {
                record_file = Some(take_value(flag, inline, &mut iter)?);
            }
            "--result" => {
                let raw = take_value(flag, inline, &mut iter)?;
                update.result = Some(parse_clearable(&raw));
            }
            "--result-file" => {
                result_file = Some(take_value(flag, inline, &mut iter)?);
            }
            "--json" => json_arg = Some(take_value(flag, inline, &mut iter)?),
            other => bail!("Unknown option or unexpected argument for update: {other}"),
        }
    }

    let id = id.ok_or_else(|| anyhow::anyhow!("Task ID is required: todo update <TASK_ID>"))?;
    let mut stdin_used = false;
    if let Some(j) = json_arg {
        let ji: UpdateJsonInput = read_json_payload(&j, stdin, &mut stdin_used)?;
        if update.title.is_none() {
            update.title = ji.title;
        }
        if update.status.is_none() {
            if let Some(s) = ji.status {
                update.status = Some(Status::from_str(&s).map_err(|e| anyhow::anyhow!("{e}"))?);
            }
        }
        if update.priority.is_none() {
            if let Some(p) = ji.priority {
                update.priority = Some(Priority::from_str(&p).map_err(|e| anyhow::anyhow!("{e}"))?);
            }
        }
        if update.project_id.is_none() {
            update.project_id = ji.project_id;
        }
        if update.parent_id.is_none() {
            update.parent_id = ji.parent_id;
        }
        if update.pre_id.is_none() {
            update.pre_id = ji.pre_id;
        }
        if update.log.is_none() {
            update.log = ji.record.or(ji.log);
        }
        if update.result.is_none() {
            update.result = ji.result;
        }
    }
    if let Some(rf) = record_file {
        let text = read_text_source(&rf, stdin, &mut stdin_used)?;
        update.log = Some(if text.trim().is_empty() { None } else { Some(text) });
    }
    if let Some(rf) = result_file {
        let text = read_text_source(&rf, stdin, &mut stdin_used)?;
        update.result = Some(if text.trim().is_empty() { None } else { Some(text) });
    }

    let task = match &config.mode {
        TargetMode::LocalDb { db_path } => update_task_local(db_path, &id, &update)?,
        TargetMode::RemoteApi { api_url, .. } => update_task_remote(api_url, &id, &update)
            .await
            .map_err(anyhow::Error::from)?,
    };

    if json_out {
        writeln!(stdout, "{}", serde_json::to_string_pretty(&task)?)?;
    } else {
        writeln!(
            stdout,
            "Updated task {} ({}) | project={} parent={} pre={}",
            task.id,
            task.status,
            task.project_id.as_deref().unwrap_or("-"),
            task.parent_id.as_deref().unwrap_or("-"),
            task.pre_id.as_deref().unwrap_or("-")
        )?;
    }
    Ok(())
}

#[derive(Debug, Default, Deserialize)]
struct MergeJsonInput {
    into: Option<String>,
    sources: Option<Vec<String>>,
    title: Option<String>,
    record: Option<String>,
    log: Option<String>,
    result: Option<String>,
    dry_run: Option<bool>,
}

async fn handle_merge<R: Read, W: Write>(
    config: &CliConfig,
    args: &[String],
    stdin: &mut R,
    stdout: &mut W,
) -> Result<()> {
    let mut into: Option<String> = None;
    let mut sources: Vec<String> = Vec::new();
    let mut title: Option<String> = None;
    let mut record: Option<String> = None;
    let mut record_file: Option<String> = None;
    let mut result: Option<String> = None;
    let mut result_file: Option<String> = None;
    let mut dry_run = false;
    let mut json_arg: Option<String> = None;
    let mut json_out = false;

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == "-h" || arg == "--help" {
            bail!("__HELP__");
        }
        if arg == "--dry-run" {
            dry_run = true;
            continue;
        }
        if arg == "--json-out" {
            json_out = true;
            continue;
        }
        if !arg.starts_with('-') {
            sources.push(arg.clone());
            continue;
        }
        let (flag, inline) = match arg.split_once('=') {
            Some((k, v)) => (k, Some(v)),
            None => (arg.as_str(), None),
        };
        match flag {
            "--into" => into = Some(take_value(flag, inline, &mut iter)?),
            "--title" => title = Some(take_value(flag, inline, &mut iter)?),
            "--record" | "--log" => record = Some(take_value(flag, inline, &mut iter)?),
            "--record-file" | "--log-file" => {
                record_file = Some(take_value(flag, inline, &mut iter)?);
            }
            "--result" => result = Some(take_value(flag, inline, &mut iter)?),
            "--result-file" => result_file = Some(take_value(flag, inline, &mut iter)?),
            "--json" => json_arg = Some(take_value(flag, inline, &mut iter)?),
            other => bail!("Unknown option for merge: {other}"),
        }
    }

    let mut stdin_used = false;
    if let Some(j) = json_arg {
        let ji: MergeJsonInput = read_json_payload(&j, stdin, &mut stdin_used)?;
        if into.is_none() {
            into = ji.into;
        }
        if sources.is_empty() {
            if let Some(srcs) = ji.sources {
                sources = srcs;
            }
        }
        if title.is_none() {
            title = ji.title;
        }
        if record.is_none() {
            record = ji.record.or(ji.log);
        }
        if result.is_none() {
            result = ji.result;
        }
        if !dry_run {
            dry_run = ji.dry_run.unwrap_or(false);
        }
    }
    if record.is_none() {
        if let Some(rf) = record_file {
            record = Some(read_text_source(&rf, stdin, &mut stdin_used)?);
        }
    }
    if result.is_none() {
        if let Some(rf) = result_file {
            result = Some(read_text_source(&rf, stdin, &mut stdin_used)?);
        }
    }

    let target_id = into.ok_or_else(|| anyhow::anyhow!("--into <TARGET_ID> is required"))?;
    let outcome = match &config.mode {
        TargetMode::LocalDb { db_path } => {
            merge_tasks_local(db_path, &target_id, &sources, title, record, result, dry_run)?
        }
        TargetMode::RemoteApi { api_url, .. } => {
            merge_tasks_remote(api_url, &target_id, &sources, title, record, result, dry_run)
                .await
                .map_err(anyhow::Error::from)?
        }
    };

    if json_out {
        writeln!(stdout, "{}", serde_json::to_string_pretty(&outcome)?)?;
    } else {
        let verb = if outcome.dry_run {
            "[dry-run] Would merge"
        } else {
            "Merged"
        };
        writeln!(
            stdout,
            "{verb} [{}] into {} (title: '{}', redirects: {})",
            outcome.plan.source_ids.join(", "),
            outcome.plan.target_id,
            outcome.plan.title,
            outcome.plan.redirects.len()
        )?;
    }
    Ok(())
}

async fn handle_rm<W: Write>(config: &CliConfig, args: &[String], stdout: &mut W) -> Result<()> {
    let mut ids = Vec::new();
    let mut json_out = false;
    for arg in args {
        if arg == "-h" || arg == "--help" {
            bail!("__HELP__");
        } else if arg == "--json-out" {
            json_out = true;
        } else if arg.starts_with('-') {
            bail!("Unknown option for rm: {arg}");
        } else {
            ids.push(arg.clone());
        }
    }

    let deleted = match &config.mode {
        TargetMode::LocalDb { db_path } => delete_tasks_local(db_path, &ids)?,
        TargetMode::RemoteApi { api_url, .. } => delete_tasks_remote(api_url, &ids)
            .await
            .map_err(anyhow::Error::from)?,
    };

    if json_out {
        writeln!(stdout, "{}", serde_json::to_string_pretty(&deleted)?)?;
    } else {
        writeln!(stdout, "Deleted task(s): {}", deleted.join(", "))?;
    }
    Ok(())
}

#[derive(Debug, Default, Deserialize)]
struct ProjectJsonInput {
    name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    path: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    description: Option<Option<String>>,
}

async fn handle_project<R: Read, W: Write>(
    config: &CliConfig,
    args: &[String],
    stdin: &mut R,
    stdout: &mut W,
) -> Result<()> {
    let sub = args.first().map(String::as_str).unwrap_or("");
    if sub == "-h" || sub == "--help" || sub.is_empty() {
        bail!("__HELP__");
    }
    match sub {
        "ls" => {
            let as_json = args[1..].iter().any(|a| a == "--json");
            let projects = match &config.mode {
                TargetMode::LocalDb { db_path } => list_projects_local(db_path)?,
                TargetMode::RemoteApi { api_url, .. } => list_projects_remote(api_url)
                    .await
                    .map_err(anyhow::Error::from)?,
            };
            if as_json {
                writeln!(stdout, "{}", serde_json::to_string_pretty(&projects)?)?;
                return Ok(());
            }
            if projects.is_empty() {
                writeln!(stdout, "No projects found.")?;
                return Ok(());
            }
            for p in &projects {
                writeln!(
                    stdout,
                    "[{}] {} | path={}",
                    p.id,
                    p.name,
                    p.path.as_deref().unwrap_or("-")
                )?;
            }
            Ok(())
        }
        "create" => {
            let mut name: Option<String> = None;
            let mut path: Option<String> = None;
            let mut description: Option<String> = None;
            let mut json_arg: Option<String> = None;
            let mut json_out = false;
            let mut iter = args[1..].iter();
            while let Some(arg) = iter.next() {
                if arg == "--json-out" {
                    json_out = true;
                    continue;
                }
                let (flag, inline) = match arg.split_once('=') {
                    Some((k, v)) => (k, Some(v)),
                    None => (arg.as_str(), None),
                };
                match flag {
                    "--name" => name = Some(take_value(flag, inline, &mut iter)?),
                    "--path" => path = Some(take_value(flag, inline, &mut iter)?),
                    "--description" => description = Some(take_value(flag, inline, &mut iter)?),
                    "--json" => json_arg = Some(take_value(flag, inline, &mut iter)?),
                    other => bail!("Unknown option for project create: {other}"),
                }
            }
            let mut stdin_used = false;
            if let Some(j) = json_arg {
                let ji: ProjectJsonInput = read_json_payload(&j, stdin, &mut stdin_used)?;
                if name.is_none() {
                    name = ji.name;
                }
                if path.is_none() {
                    path = ji.path.flatten();
                }
                if description.is_none() {
                    description = ji.description.flatten();
                }
            }
            let name = name.ok_or_else(|| anyhow::anyhow!("--name is required"))?;
            match &config.mode {
                TargetMode::LocalDb { db_path } => {
                    let proj = create_project_local(db_path, &name, path, description)?;
                    if json_out {
                        writeln!(stdout, "{}", serde_json::to_string_pretty(&proj)?)?;
                    } else {
                        writeln!(stdout, "Created project {} ({})", proj.name, proj.id)?;
                    }
                }
                TargetMode::RemoteApi { api_url, .. } => {
                    let id = create_project_remote(
                        api_url,
                        &name,
                        path.as_deref(),
                        description.as_deref(),
                    )
                    .await
                    .map_err(anyhow::Error::from)?;
                    if json_out {
                        writeln!(stdout, "{}", serde_json::json!({ "id": id, "name": name }))?;
                    } else {
                        writeln!(stdout, "Created project {name} ({id})")?;
                    }
                }
            }
            Ok(())
        }
        "update" => {
            let mut id: Option<String> = None;
            let mut name: Option<String> = None;
            let mut path: Option<Option<String>> = None;
            let mut description: Option<Option<String>> = None;
            let mut json_arg: Option<String> = None;
            let mut json_out = false;
            let mut iter = args[1..].iter();
            while let Some(arg) = iter.next() {
                if arg == "--json-out" {
                    json_out = true;
                    continue;
                }
                if !arg.starts_with('-') && id.is_none() {
                    id = Some(arg.clone());
                    continue;
                }
                let (flag, inline) = match arg.split_once('=') {
                    Some((k, v)) => (k, Some(v)),
                    None => (arg.as_str(), None),
                };
                match flag {
                    "--name" => name = Some(take_value(flag, inline, &mut iter)?),
                    "--path" => path = Some(parse_clearable(&take_value(flag, inline, &mut iter)?)),
                    "--description" => {
                        description = Some(parse_clearable(&take_value(flag, inline, &mut iter)?))
                    }
                    "--json" => json_arg = Some(take_value(flag, inline, &mut iter)?),
                    other => bail!("Unknown option for project update: {other}"),
                }
            }
            let id = id.ok_or_else(|| {
                anyhow::anyhow!("Project ID is required: todo project update <PROJECT_ID>")
            })?;
            let mut stdin_used = false;
            if let Some(j) = json_arg {
                let ji: ProjectJsonInput = read_json_payload(&j, stdin, &mut stdin_used)?;
                if name.is_none() {
                    name = ji.name;
                }
                if path.is_none() {
                    path = ji.path;
                }
                if description.is_none() {
                    description = ji.description;
                }
            }
            match &config.mode {
                TargetMode::LocalDb { db_path } => {
                    let proj = update_project_local(db_path, &id, name, path, description)?;
                    if json_out {
                        writeln!(stdout, "{}", serde_json::to_string_pretty(&proj)?)?;
                    } else {
                        writeln!(stdout, "Updated project {} ({})", proj.name, proj.id)?;
                    }
                }
                TargetMode::RemoteApi { api_url, .. } => {
                    update_project_remote(api_url, &id, name, path, description)
                        .await
                        .map_err(anyhow::Error::from)?;
                    if json_out {
                        writeln!(stdout, "{}", serde_json::json!({ "id": id, "updated": true }))?;
                    } else {
                        writeln!(stdout, "Updated project {id}")?;
                    }
                }
            }
            Ok(())
        }
        other => bail!("Unknown project subcommand '{other}'. Expected 'ls', 'create', or 'update'."),
    }
}
