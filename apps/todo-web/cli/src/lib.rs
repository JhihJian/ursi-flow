pub mod config;
pub mod local;
pub mod queue;
pub mod remote;
pub mod resolver;
pub mod uri;

use anyhow::{bail, Context, Result};
use serde::Deserialize;
use std::io::{Read, Write};

use crate::config::{CliConfig, TargetMode};
use crate::local::{check_local_health, create_done_task_local};
use crate::queue::{enqueue, load_queue, push_queue, QueuedTask};
use crate::remote::{check_remote_health, create_done_task_remote, RemoteError};
use crate::uri::resolve_project_uri;

const HELP_TEXT: &str = "\
todo - SUMM-Todo CLI

USAGE:
  todo done --project-path <PATH> --title <TEXT> --record <TEXT> --result <TEXT> [--project-name <NAME>]
  todo queue ls [--json]
  todo queue push
  todo --health

COMMANDS:
  done         Create a completed task directly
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
  --json <INPUT>          JSON payload (inline JSON, '@file', or '-' for stdin)

ENVIRONMENT:
  URSI_DATA_DIR           Base data directory (default: $HOME/.ursi)
  TODO_DB_PATH            Local SQLite DB path (default: $URSI_DATA_DIR/todo/todo.db)
  TODO_API_URL            Remote todo-web server URL (switches CLI to remote mode)
  TODO_DEVICE             Device name for ssh://<device>/... URIs (required in remote mode)
  TODO_QUEUE_PATH         Offline queue file path (default: $URSI_DATA_DIR/todo/cli-queue.json)
";

#[derive(Debug, Default, Deserialize)]
struct DoneJsonInput {
    project_path: Option<String>,
    project_name: Option<String>,
    title: Option<String>,
    record: Option<String>,
    log: Option<String>,
    result: Option<String>,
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

    Ok(DoneInput {
        project_path,
        project_name,
        title,
        record,
        result,
    })
}

struct DoneInput {
    project_path: String,
    project_name: Option<String>,
    title: String,
    record: String,
    result: String,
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
        let _ = write!(stdout, "{HELP_TEXT}");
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
        let _ = write!(stdout, "{HELP_TEXT}");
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
                let _ = write!(stdout, "{HELP_TEXT}");
                0
            }
            Err(err) => {
                let _ = writeln!(stderr, "Error: {err}");
                2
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
