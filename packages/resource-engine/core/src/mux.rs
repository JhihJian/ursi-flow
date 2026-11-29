use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

use crate::error::{ResourceError, Result};
use crate::local::dispatch_local;
use crate::protocol::{
    decode, encode, read_frame, write_frame, Frame, FrameKind, Request, Response, PROTOCOL_VERSION,
};
use crate::types::AgentHandshake;

/// Full-duplex multiplexed client over any async stream (SSH stdio pipe or duplex channel).
pub struct MuxClient {
    next_id: AtomicU32,
    tx: mpsc::Sender<Frame>,
    pending: Arc<Mutex<HashMap<u32, oneshot::Sender<Result<Response>>>>>,
    ping_pending: Arc<Mutex<HashMap<u32, oneshot::Sender<()>>>>,
    closed: Arc<AtomicBool>,
    pub handshake: AgentHandshake,
}

impl MuxClient {
    /// Perform protocol handshake (`Hello` -> `HelloAck`) and start background reader/writer loops.
    pub async fn connect<R, W>(mut reader: R, mut writer: W) -> Result<Arc<Self>>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        write_frame(
            &mut writer,
            &Frame {
                stream_id: 0,
                kind: FrameKind::Hello,
                flags: 0,
                payload: PROTOCOL_VERSION.to_be_bytes().to_vec(),
            },
        )
        .await
        .map_err(|e| ResourceError::ssh_unavailable(format!("握手发送失败：{e}")))?;

        let ack = read_frame(&mut reader)
            .await
            .map_err(|e| ResourceError::ssh_unavailable(format!("握手读取失败：{e}")))?
            .ok_or_else(|| ResourceError::ssh_unavailable("远端通道在握手前关闭"))?;

        if ack.kind != FrameKind::HelloAck {
            return Err(ResourceError::ssh_unavailable(format!(
                "无效握手帧：{:?}",
                ack.kind
            )));
        }
        let handshake: AgentHandshake = decode(&ack.payload)?;

        let (tx, mut rx) = mpsc::channel::<Frame>(256);
        let pending: Arc<Mutex<HashMap<u32, oneshot::Sender<Result<Response>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let ping_pending: Arc<Mutex<HashMap<u32, oneshot::Sender<()>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let closed = Arc::new(AtomicBool::new(false));

        // Writer task
        let closed_w = Arc::clone(&closed);
        let pending_w = Arc::clone(&pending);
        let ping_w = Arc::clone(&ping_pending);
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if write_frame(&mut writer, &frame).await.is_err() {
                    break;
                }
            }
            let _ = writer.shutdown().await;
            closed_w.store(true, Ordering::SeqCst);
            fail_all_pending(&pending_w, "远端写通道已断开");
            ping_w.lock().unwrap().clear();
        });

        // Reader task (uses WeakSender so dropping MuxClient closes tx and shuts down writer/stream)
        let closed_r = Arc::clone(&closed);
        let pending_r = Arc::clone(&pending);
        let ping_r = Arc::clone(&ping_pending);
        let tx_r = tx.downgrade();
        tokio::spawn(async move {
            loop {
                match read_frame(&mut reader).await {
                    Ok(Some(frame)) => match frame.kind {
                        FrameKind::ResponseOk => {
                            let sender = pending_r.lock().unwrap().remove(&frame.stream_id);
                            if let Some(sender) = sender {
                                let res = decode::<Response>(&frame.payload);
                                let _ = sender.send(res);
                            }
                        }
                        FrameKind::ResponseErr => {
                            let sender = pending_r.lock().unwrap().remove(&frame.stream_id);
                            if let Some(sender) = sender {
                                let res = match decode::<ResourceError>(&frame.payload) {
                                    Ok(err) => Err(err),
                                    Err(e) => Err(e),
                                };
                                let _ = sender.send(res);
                            }
                        }
                        FrameKind::Pong => {
                            if let Some(sender) = ping_r.lock().unwrap().remove(&frame.stream_id) {
                                let _ = sender.send(());
                            }
                        }
                        FrameKind::Ping => {
                            if let Some(tx) = tx_r.upgrade() {
                                let _ = tx
                                    .send(Frame {
                                        stream_id: frame.stream_id,
                                        kind: FrameKind::Pong,
                                        flags: 0,
                                        payload: frame.payload,
                                    })
                                    .await;
                            }
                        }
                        _ => {}
                    },
                    Ok(None) | Err(_) => break,
                }
            }
            closed_r.store(true, Ordering::SeqCst);
            fail_all_pending(&pending_r, "远端连接已断开");
            ping_r.lock().unwrap().clear();
        });

        Ok(Arc::new(Self {
            next_id: AtomicU32::new(1),
            tx,
            pending,
            ping_pending,
            closed,
            handshake,
        }))
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub async fn call(&self, req: Request) -> Result<Response> {
        if self.is_closed() {
            return Err(ResourceError::ssh_unavailable("远端连接已关闭"));
        }
        let stream_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let payload = encode(&req)?;
        let (resp_tx, resp_rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(stream_id, resp_tx);

        if self
            .tx
            .send(Frame {
                stream_id,
                kind: FrameKind::Request,
                flags: 0,
                payload,
            })
            .await
            .is_err()
        {
            self.pending.lock().unwrap().remove(&stream_id);
            return Err(ResourceError::ssh_unavailable("发送请求失败：连接已断开"));
        }

        match resp_rx.await {
            Ok(result) => result,
            Err(_) => Err(ResourceError::ssh_unavailable("等待响应时连接中断")),
        }
    }

    pub async fn cancel(&self, stream_id: u32) {
        let _ = self
            .tx
            .send(Frame {
                stream_id,
                kind: FrameKind::Cancel,
                flags: 0,
                payload: Vec::new(),
            })
            .await;
    }

    pub async fn ping(&self) -> Result<u64> {
        if self.is_closed() {
            return Err(ResourceError::ssh_unavailable("远端连接已关闭"));
        }
        let stream_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx_pong, rx_pong) = oneshot::channel();
        self.ping_pending.lock().unwrap().insert(stream_id, tx_pong);
        let started = Instant::now();
        if self
            .tx
            .send(Frame {
                stream_id,
                kind: FrameKind::Ping,
                flags: 0,
                payload: Vec::new(),
            })
            .await
            .is_err()
        {
            self.ping_pending.lock().unwrap().remove(&stream_id);
            return Err(ResourceError::ssh_unavailable("发送心跳失败：连接已断开"));
        }
        match tokio::time::timeout(std::time::Duration::from_secs(5), rx_pong).await {
            Ok(Ok(())) => Ok(started.elapsed().as_millis() as u64),
            Ok(Err(_)) => Err(ResourceError::ssh_unavailable("等待心跳响应时连接中断")),
            Err(_) => {
                self.ping_pending.lock().unwrap().remove(&stream_id);
                Err(ResourceError::ssh_unavailable("远端心跳响应超时"))
            }
        }
    }
}

fn fail_all_pending(
    pending: &Arc<Mutex<HashMap<u32, oneshot::Sender<Result<Response>>>>>,
    reason: &str,
) {
    let mut map = pending.lock().unwrap();
    for (_, sender) in map.drain() {
        let _ = sender.send(Err(ResourceError::ssh_unavailable(reason)));
    }
}

/// Agent-side server loop reading requests from `reader` and writing responses to `writer`.
pub async fn serve_stdio<R, W>(mut reader: R, mut writer: W) -> std::io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let hello = match read_frame(&mut reader).await? {
        Some(f) if f.kind == FrameKind::Hello => f,
        Some(_) => {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "expected Hello frame",
            ))
        }
        None => return Ok(()),
    };
    let _ = hello;

    let handshake = AgentHandshake {
        version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        git: which_git(),
    };
    let ack_payload = encode(&handshake).map_err(std::io::Error::other)?;
    write_frame(
        &mut writer,
        &Frame {
            stream_id: 0,
            kind: FrameKind::HelloAck,
            flags: 0,
            payload: ack_payload,
        },
    )
    .await?;

    let (tx, mut rx) = mpsc::channel::<Frame>(256);
    let writer_task = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            if write_frame(&mut writer, &frame).await.is_err() {
                break;
            }
        }
        let _ = writer.shutdown().await;
    });

    let tasks: Arc<Mutex<HashMap<u32, JoinHandle<()>>>> = Arc::new(Mutex::new(HashMap::new()));

    while let Some(frame) = read_frame(&mut reader).await? {
        match frame.kind {
            FrameKind::Request => {
                let stream_id = frame.stream_id;
                let tx_resp = tx.clone();
                let tasks_ref = Arc::clone(&tasks);
                let handle = tokio::spawn(async move {
                    let result = match decode::<Request>(&frame.payload) {
                        Ok(req) => dispatch_local(req).await,
                        Err(e) => Err(e),
                    };
                    let out_frame = match result {
                        Ok(resp) => match encode(&resp) {
                            Ok(payload) => Frame {
                                stream_id,
                                kind: FrameKind::ResponseOk,
                                flags: 0,
                                payload,
                            },
                            Err(e) => Frame {
                                stream_id,
                                kind: FrameKind::ResponseErr,
                                flags: 0,
                                payload: encode(&e).unwrap_or_default(),
                            },
                        },
                        Err(err) => Frame {
                            stream_id,
                            kind: FrameKind::ResponseErr,
                            flags: 0,
                            payload: encode(&err).unwrap_or_default(),
                        },
                    };
                    let _ = tx_resp.send(out_frame).await;
                    tasks_ref.lock().unwrap().remove(&stream_id);
                });
                tasks.lock().unwrap().insert(stream_id, handle);
            }
            FrameKind::Cancel => {
                if let Some(handle) = tasks.lock().unwrap().remove(&frame.stream_id) {
                    handle.abort();
                }
            }
            FrameKind::Ping => {
                let _ = tx
                    .send(Frame {
                        stream_id: frame.stream_id,
                        kind: FrameKind::Pong,
                        flags: 0,
                        payload: frame.payload,
                    })
                    .await;
            }
            _ => {}
        }
    }

    drop(tx);
    let _ = writer_task.await;
    Ok(())
}

fn which_git() -> bool {
    std::process::Command::new("git")
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}
