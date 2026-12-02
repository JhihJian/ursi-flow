//! 目录监听：事件流与某类文件的内容增量。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tokio::sync::mpsc;

use super::files::TEXT_LIMIT_BYTES;
use crate::error::{ResourceError, Result};
use crate::path_guard::{map_io_error, resolve_inside_root};
use crate::types::{FileContentDelta, StreamEvent, WatchEventDto, WatchEventKind};

fn read_dir_matching_files(dir: &Path, suffix: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !suffix.is_empty() && !name.ends_with(suffix) {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() && meta.len() <= TEXT_LIMIT_BYTES {
                if let Ok(content) = fs::read_to_string(&path) {
                    out.push((name.to_string(), content));
                }
            }
        }
    }
    out
}

/// 建一个系统监听器并开始监听 `target`。
fn start_watcher(
    target: &Path,
    mode: RecursiveMode,
    handler: impl notify::EventHandler,
) -> Result<RecommendedWatcher> {
    let mut watcher = notify::recommended_watcher(handler)
        .map_err(|e| ResourceError::io(500, format!("创建文件监听失败：{e}")))?;
    watcher
        .watch(target, mode)
        .map_err(|e| ResourceError::io(500, format!("启动文件监听失败：{e}")))?;
    Ok(watcher)
}

/// 目录文件监听：先推全量匹配文件，之后只推变更文件的内容。同一批写入合并成一次 delta。
pub fn open_watch_dir_files(
    root: &str,
    segments: &[String],
    suffix: &str,
    tx: mpsc::UnboundedSender<StreamEvent>,
) -> Result<tokio::task::JoinHandle<()>> {
    let target = resolve_inside_root(root, segments)?.1;
    if !target.is_dir() {
        return Err(ResourceError::not_dir("监听目录必须是目录"));
    }
    let suffix = suffix.to_string();
    let pending = Arc::new(Mutex::new(std::collections::HashSet::<PathBuf>::new()));
    let dirty = Arc::new(tokio::sync::Notify::new());
    let watcher = start_watcher(&target, RecursiveMode::NonRecursive, {
        let (pending, dirty, suffix) = (pending.clone(), dirty.clone(), suffix.clone());
        move |res: notify::Result<notify::Event>| {
            let Ok(ev) = res else { return };
            if matches!(ev.kind, EventKind::Access(_)) {
                return;
            }
            let mut guard = pending.lock().unwrap();
            let before = guard.len();
            guard.extend(ev.paths.into_iter().filter(|p| {
                suffix.is_empty() || p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with(&suffix))
            }));
            if guard.len() != before {
                dirty.notify_one();
            }
        }
    })?;

    let handle = tokio::spawn(async move {
        let _keep_watcher = watcher;
        let send = |delta: FileContentDelta| tx.send(StreamEvent::FileChange(delta)).is_ok();
        if !send(FileContentDelta { upserts: read_dir_matching_files(&target, &suffix), removes: Vec::new() }) {
            return;
        }
        loop {
            tokio::select! {
                _ = tx.closed() => break,
                _ = dirty.notified() => {
                    // 等一小段时间把同一批写入合并
                    tokio::time::sleep(Duration::from_millis(15)).await;
                    let paths = std::mem::take(&mut *pending.lock().unwrap());
                    if paths.is_empty() {
                        continue;
                    }
                    let delta = {
                        let mut upserts = Vec::new();
                        let mut removes = Vec::new();
                        for p in paths {
                            let Some(name) = p.file_name().and_then(|n| n.to_str()).map(str::to_string) else { continue };
                            match fs::metadata(&p) {
                                Ok(meta) if meta.is_file() && meta.len() <= TEXT_LIMIT_BYTES => {
                                    if let Ok(content) = fs::read_to_string(&p) {
                                        upserts.push((name, content));
                                    }
                                }
                                _ => removes.push(name),
                            }
                        }
                        FileContentDelta { upserts, removes }
                    };
                    if (!delta.upserts.is_empty() || !delta.removes.is_empty()) && !send(delta) {
                        break;
                    }
                }
            }
        }
    });
    Ok(handle)
}

pub fn open_watch(
    root: &str,
    segments: &[String],
    recursive: bool,
    tx: mpsc::UnboundedSender<StreamEvent>,
) -> Result<tokio::task::JoinHandle<()>> {
    let target = resolve_inside_root(root, segments)?.1;
    fs::metadata(&target).map_err(|e| map_io_error(&e, segments))?;
    let tx_cb = tx.clone();
    let base = target.clone();
    let mode = if recursive { RecursiveMode::Recursive } else { RecursiveMode::NonRecursive };
    let watcher = start_watcher(&target, mode, move |res: notify::Result<notify::Event>| {
        let event = match res {
            Ok(ev) if matches!(ev.kind, EventKind::Access(_) | EventKind::Other) => return,
            Ok(ev) => StreamEvent::Watch(WatchEventDto {
                kind: match ev.kind {
                    EventKind::Create(_) => WatchEventKind::Create,
                    EventKind::Modify(_) => WatchEventKind::Modify,
                    EventKind::Remove(_) => WatchEventKind::Remove,
                    _ => WatchEventKind::Other,
                },
                paths: ev
                    .paths
                    .iter()
                    .map(|p| {
                        p.strip_prefix(&base)
                            .map(|rel| rel.to_string_lossy().into_owned())
                            .unwrap_or_else(|_| p.to_string_lossy().into_owned())
                    })
                    .collect(),
            }),
            Err(err) => StreamEvent::Error(format!("watch error: {err}")),
        };
        let _ = tx_cb.send(event);
    })?;
    Ok(tokio::spawn(async move {
        let _keep_watcher_alive = watcher;
        tx.closed().await;
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn watch_dir_files_emits_initial_and_delta_changes() {
        let dir = std::env::temp_dir().join(format!("ursi-watch-files-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.json"), r#"{"v":1}"#).unwrap();
        fs::write(dir.join("ignore.txt"), "skip").unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let handle = open_watch_dir_files(dir.to_str().unwrap(), &[], ".json", tx).unwrap();
        async fn recv(rx: &mut mpsc::UnboundedReceiver<StreamEvent>) -> StreamEvent {
            tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .unwrap()
                .unwrap()
        }
        match recv(&mut rx).await {
            StreamEvent::FileChange(d) => {
                assert_eq!(d.upserts, vec![("a.json".to_string(), r#"{"v":1}"#.to_string())]);
                assert!(d.removes.is_empty());
            }
            other => panic!("unexpected initial event: {other:?}"),
        }
        fs::write(dir.join("b.json"), r#"{"v":2}"#).unwrap();
        match recv(&mut rx).await {
            StreamEvent::FileChange(d) => {
                assert_eq!(d.upserts, vec![("b.json".to_string(), r#"{"v":2}"#.to_string())]);
            }
            other => panic!("unexpected upsert event: {other:?}"),
        }
        fs::remove_file(dir.join("a.json")).unwrap();
        match recv(&mut rx).await {
            StreamEvent::FileChange(d) => assert!(d.removes.contains(&"a.json".to_string())),
            other => panic!("unexpected remove event: {other:?}"),
        }
        handle.abort();
        let _ = fs::remove_dir_all(&dir);
    }
}
