//! 本机实现：直接走系统调用。`ursi-agent` 在远端用的也是这一套，所以这里不区分
//! 「本机」与「对端」，两者是同一个进程的同一份代码。
//!
//! 本文件只做分派；各类能力在子模块里：文件、结构化查询、版本管理、进程、监听。

mod files;
mod git;
mod process;
mod sqlite;
mod watch;

use std::sync::{Arc, Mutex};

use tokio::sync::mpsc;

use crate::error::{ResourceError, Result};
use crate::protocol::{Request, Response};
use crate::types::{StreamEvent, StreamHandle, StreamInput, StreamInputSender};

use files::*;
pub use files::read_bytes;
use git::*;
use process::*;
use sqlite::sqlite_query;
use watch::*;

pub fn is_stream(req: &Request) -> bool {
    matches!(
        req,
        Request::WatchOpen { .. } | Request::WatchDirFiles { .. } | Request::PtyOpen { .. } | Request::Spawn { .. }
    )
}

/// 需要异步运行时的那几类请求：git、exec、目录打包下载。
pub fn is_async(req: &Request) -> bool {
    use Request::*;
    matches!(req, Download { .. } | GitStatus { .. } | GitBranches { .. } | GitPush { .. } | GitPull { .. } | GitDiff { .. } | GitStage { .. } | GitUnstage { .. } | GitCommit { .. } | Exec { .. })
}

/// 无返回值的操作统一成 `Response::Unit`。
fn unit<T>(result: Result<T>) -> Result<Response> {
    result.map(|_| Response::Unit)
}

/// 纯同步的那部分请求：文件、目录、SQLite。都是几十微秒的系统调用，不需要异步运行时。
/// N-API 层对本机位置直接同步调用这个函数，省掉 Promise 与线程调度的固定开销。
pub fn dispatch_sync(req: Request) -> Option<Result<Response>> {
    use Request::*;
    Some(match req {
        Realize { root } => realize(&root).map(Response::Realize),
        Browse { root } => browse(&root).map(Response::Browse),
        CreateDir { root, name } => create_dir(&root, &name).map(Response::CreateDir),
        List { root, segments } => list(&root, &segments).map(Response::List),
        Read { root, segments } => read(&root, &segments).map(Response::Read),
        Write { root, segments, content, options } => write(&root, &segments, &content, &options).map(Response::Write),
        Stat { root, segments } => stat(&root, &segments).map(Response::Stat),
        Mkdir { root, segments } => mkdir(&root, &segments).map(Response::Mkdir),
        Rename { root, segments, new_name } => rename(&root, &segments, &new_name).map(Response::Rename),
        Delete { root, segments } => unit(delete(&root, &segments)),
        SqliteQuery { root, segments, sql, params } => {
            sqlite_query(&root, &segments, &sql, &params).map(Response::SqliteQuery)
        }
        _ => return None,
    })
}

/// 本机执行一条一次性请求。同步部分直接跑，异步部分（git / exec / 打包下载）才 await。
pub async fn dispatch(req: Request) -> Result<Response> {
    use Request::*;
    if !is_async(&req) && !is_stream(&req) {
        return dispatch_sync(req).unwrap_or_else(|| unreachable!());
    }
    Ok(match req {
        Download { root, segments } => Response::Download(download(&root, &segments).await?),
        GitStatus { root } => Response::GitStatus(git_status(&root).await?),
        GitBranches { root } => Response::GitBranches(git_branches(&root).await?),
        GitPush { root } => unit(git_push(&root).await)?,
        GitPull { root } => unit(git_pull(&root).await)?,
        GitDiff { root, segments, staged } => Response::GitDiff(git_diff(&root, &segments, staged).await?),
        GitStage { root, segments } => unit(git_stage(&root, &segments).await)?,
        GitUnstage { root, segments } => unit(git_unstage(&root, &segments).await)?,
        GitCommit { root, message } => unit(git_commit(&root, &message).await)?,
        Exec { cwd, command, args, timeout_ms } => Response::Exec(exec(&cwd, &command, &args, timeout_ms).await?),
        WatchOpen { .. } | WatchDirFiles { .. } | PtyOpen { .. } | Spawn { .. } => {
            return Err(ResourceError::bad_request("流式请求必须通过 open_stream 调用"))
        }
        _ => unreachable!("dispatch_sync 已处理"),
    })
}

/// 本机开一条流：事件接收端、PTY 的输入发送端、取消动作。
pub fn open_stream(req: Request) -> Result<LocalStream> {
    use Request::*;
    let (tx, rx) = mpsc::unbounded_channel();
    let (input, task) = match req {
        WatchOpen { root, segments, recursive } => (None, open_watch(&root, &segments, recursive, tx)?),
        WatchDirFiles { root, segments, suffix } => {
            (None, open_watch_dir_files(&root, &segments, &suffix, tx)?)
        }
        PtyOpen { cwd, command, args, cols, rows, env } => {
            let (input, task) = open_pty(&cwd, &command, &args, cols, rows, &env, tx)?;
            (Some(input), task)
        }
        Spawn { cwd, command, args, env, timeout_ms } => {
            let (input, task) = open_spawn(&cwd, &command, &args, &env, timeout_ms, tx)?;
            (Some(input), task)
        }
        _ => return Err(ResourceError::bad_request("不是流式请求")),
    };
    Ok(LocalStream {
        events: rx,
        input,
        cancel: Box::new(move || task.abort()),
    })
}

/// 本机一条流的全部句柄。控制端把它包成 `StreamHandle`，对端 `serve_stdio` 直接用。
pub struct LocalStream {
    pub events: mpsc::UnboundedReceiver<StreamEvent>,
    pub input: Option<mpsc::UnboundedSender<StreamInput>>,
    cancel: Box<dyn FnOnce() + Send>,
}

impl LocalStream {
    /// 包成引擎层统一的流句柄。
    pub fn into_handle(self) -> StreamHandle {
        let input = self.input.map(|tx| {
            let tx = Arc::new(Mutex::new(Some(tx)));
            Arc::new(move |i: StreamInput| {
                tx.lock()
                    .unwrap()
                    .as_ref()
                    .ok_or_else(|| ResourceError::io(500, "PTY 已关闭"))?
                    .send(i)
                    .map_err(|_| ResourceError::io(500, "PTY 已关闭"))
            }) as StreamInputSender
        });
        StreamHandle::new(self.events, input, self.cancel)
    }
}
