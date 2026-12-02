//! 二进制帧多路复用：一条全双工管道上跑多条并发请求与流。
//! `MuxClient` 是控制端（本机 `.node` 里），`serve_stdio` 是对端（`ursi-agent` 进程里）。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

use crate::error::{ResourceError, Result};
use crate::local;
use crate::protocol::{decode, encode, read_frame, write_frame, Frame, FrameKind, Request, Response, PROTOCOL_VERSION};
use crate::types::{AgentHandshake, StreamEvent, StreamInput};

/// 控制端。每个 `stream_id` 对应一个等待中的 oneshot 或一条流的事件通道。
pub struct MuxClient {
    next_id: AtomicU32,
    tx: mpsc::Sender<Frame>,
    shared: Arc<Shared>,
    close_tx: tokio::sync::watch::Sender<bool>,
    pub handshake: AgentHandshake,
}

/// 所有等待者都挂在这里，连接断开时一次性唤醒。
#[derive(Default)]
struct Shared {
    pending: Mutex<HashMap<u32, oneshot::Sender<Result<Response>>>>,
    pongs: Mutex<HashMap<u32, oneshot::Sender<()>>>,
    streams: Mutex<HashMap<u32, mpsc::UnboundedSender<StreamEvent>>>,
    closed: AtomicBool,
}

impl Shared {
    fn fail_all(&self, reason: &str) {
        self.closed.store(true, Ordering::SeqCst);
        for (_, tx) in self.pending.lock().unwrap().drain() {
            let _ = tx.send(Err(ResourceError::ssh_unavailable(reason)));
        }
        self.pongs.lock().unwrap().clear();
        self.streams.lock().unwrap().clear();
    }
}

impl MuxClient {
    /// `Hello` → `HelloAck` 握手后启动读写循环。
    pub async fn connect<R, W>(mut reader: R, mut writer: W) -> Result<Arc<Self>>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let ssh_err = |msg: String| ResourceError::ssh_unavailable(msg);
        write_frame(&mut writer, &Frame::new(0, FrameKind::Hello, PROTOCOL_VERSION.to_be_bytes().to_vec()))
            .await
            .map_err(|e| ssh_err(format!("握手发送失败：{e}")))?;
        let ack = read_frame(&mut reader)
            .await
            .map_err(|e| ssh_err(format!("握手读取失败：{e}")))?
            .ok_or_else(|| ssh_err("远端通道在握手前关闭".into()))?;
        if ack.kind != FrameKind::HelloAck {
            return Err(ssh_err(format!("无效握手帧：{:?}", ack.kind)));
        }
        let handshake: AgentHandshake = decode(&ack.payload)
            .map_err(|e| ssh_err(format!("远端代理握手失败（可能是协议或版本不匹配）：{e}")))?;
        let expected_version = env!("CARGO_PKG_VERSION");
        if handshake.version != expected_version {
            return Err(ssh_err(format!(
                "远端代理版本不匹配：远端为 {}，当前需要 {expected_version}",
                handshake.version
            )));
        }
        let expected_fp = crate::AGENT_FINGERPRINT;
        if handshake.fingerprint != expected_fp {
            return Err(ssh_err(format!(
                "远端代理源码指纹不匹配：远端为 {}，当前需要 {expected_fp}",
                handshake.fingerprint
            )));
        }

        let (tx, mut rx) = mpsc::channel::<Frame>(256);
        let (close_tx, mut close_rx) = tokio::sync::watch::channel(false);
        let shared = Arc::new(Shared::default());

        // 写循环：所有发往对端的帧都经 `tx` 串行化。`MuxClient` 关闭或被 drop 时循环结束。
        let shared_w = Arc::clone(&shared);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    frame = rx.recv() => {
                        let Some(frame) = frame else { break };
                        if write_frame(&mut writer, &frame).await.is_err() {
                            break;
                        }
                    }
                    _ = close_rx.changed() => {
                        if *close_rx.borrow() {
                            break;
                        }
                    }
                }
            }
            let _ = writer.shutdown().await;
            shared_w.fail_all("远端写通道已断开");
        });

        // 读循环：按帧类型分发。收到 Ping 直接回 Pong。
        let shared_r = Arc::clone(&shared);
        let tx_r = tx.downgrade();
        tokio::spawn(async move {
            loop {
                let frame = match read_frame(&mut reader).await {
                    Ok(Some(frame)) => frame,
                    _ => break,
                };
                let id = frame.stream_id;
                match frame.kind {
                    FrameKind::ResponseOk | FrameKind::ResponseErr => {
                        let tx = shared_r.pending.lock().unwrap().remove(&id);
                        if let Some(tx) = tx {
                            let res = match frame.kind {
                                FrameKind::ResponseOk => decode::<Response>(&frame.payload),
                                _ => Err(decode::<ResourceError>(&frame.payload).unwrap_or_else(|e| e)),
                            };
                            let _ = tx.send(res);
                        }
                    }
                    FrameKind::Pong => {
                        if let Some(tx) = shared_r.pongs.lock().unwrap().remove(&id) {
                            let _ = tx.send(());
                        }
                    }
                    FrameKind::Ping => {
                        if let Some(tx) = tx_r.upgrade() {
                            let _ = tx.send(Frame::new(id, FrameKind::Pong, frame.payload)).await;
                        }
                    }
                    FrameKind::StreamEvent => {
                        if let Ok(ev) = decode::<StreamEvent>(&frame.payload) {
                            let is_exit = matches!(ev, StreamEvent::PtyExit(_) | StreamEvent::SpawnExit { .. });
                            let mut streams = shared_r.streams.lock().unwrap();
                            if let Some(tx) = streams.get(&id) {
                                let _ = tx.send(ev);
                            }
                            if is_exit {
                                streams.remove(&id);
                            }
                        }
                    }
                    _ => {}
                }
            }
            shared_r.fail_all("远端连接已断开");
        });

        Ok(Arc::new(Self {
            next_id: AtomicU32::new(1),
            tx,
            shared,
            close_tx,
            handshake,
        }))
    }

    pub fn close(&self) {
        self.shared.fail_all("远端连接已关闭");
        let _ = self.close_tx.send(true);
    }

    pub fn is_closed(&self) -> bool {
        self.shared.closed.load(Ordering::SeqCst)
    }

    async fn send(&self, frame: Frame, reason: &str) -> Result<()> {
        if self.is_closed() {
            return Err(ResourceError::ssh_unavailable("远端连接已关闭"));
        }
        self.tx.send(frame).await.map_err(|_| ResourceError::ssh_unavailable(reason))
    }

    /// 分配一个 id，登记等待者（流还要登记事件通道），发出请求并等对端回一个结果。
    /// 返回 `(id, 结果)`，开流时调用方需要 id 来后续发 Cancel 与输入。
    async fn request(
        &self,
        req: &Request,
        events: Option<mpsc::UnboundedSender<StreamEvent>>,
        reason: &str,
    ) -> Result<(u32, Result<Response>)> {
        let payload = encode(req)?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.shared.pending.lock().unwrap().insert(id, tx);
        if let Some(ev_tx) = events {
            self.shared.streams.lock().unwrap().insert(id, ev_tx);
        }
        if let Err(e) = self.send(Frame::new(id, FrameKind::Request, payload), reason).await {
            self.shared.pending.lock().unwrap().remove(&id);
            self.shared.streams.lock().unwrap().remove(&id);
            return Err(e);
        }
        let res = rx.await.map_err(|_| ResourceError::ssh_unavailable("等待响应时连接中断"))?;
        Ok((id, res))
    }

    pub async fn call(&self, req: Request) -> Result<Response> {
        self.request(&req, None, "发送请求失败：连接已断开").await?.1
    }

    pub async fn open_stream(&self, req: Request) -> Result<(u32, mpsc::UnboundedReceiver<StreamEvent>)> {
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let (id, res) = self.request(&req, Some(ev_tx), "发送流请求失败：连接已断开").await?;
        match res {
            Ok(Response::StreamOpened) => Ok((id, ev_rx)),
            other => {
                self.shared.streams.lock().unwrap().remove(&id);
                Err(other.err().unwrap_or_else(|| ResourceError::io(500, "unexpected response variant")))
            }
        }
    }

    /// 往某条流写一帧输入。PTY 的 `write` / `resize` 走这里。
    pub async fn send_stream_input(&self, stream_id: u32, input: StreamInput) -> Result<()> {
        let frame = Frame::new(stream_id, FrameKind::StreamInput, encode(&input)?);
        self.send(frame, "发送流输入失败：连接已断开").await
    }

    pub async fn cancel(&self, stream_id: u32) {
        self.shared.streams.lock().unwrap().remove(&stream_id);
        let _ = self.send(Frame::new(stream_id, FrameKind::Cancel, Vec::new()), "").await;
    }

    pub async fn ping(&self) -> Result<u64> {
        let started = Instant::now();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.shared.pongs.lock().unwrap().insert(id, tx);
        if let Err(e) = self.send(Frame::new(id, FrameKind::Ping, Vec::new()), "发送心跳失败：连接已断开").await {
            self.shared.pongs.lock().unwrap().remove(&id);
            return Err(e);
        }
        match tokio::time::timeout(Duration::from_secs(5), rx).await {
            Ok(Ok(())) => Ok(started.elapsed().as_millis() as u64),
            Ok(Err(_)) => Err(ResourceError::ssh_unavailable("等待心跳响应时连接中断")),
            Err(_) => Err(ResourceError::ssh_unavailable("远端心跳响应超时")),
        }
    }
}

/// 对端服务循环：读请求，执行，写响应。流式请求开一条任务把事件持续转发，直到 Cancel 或连接断开。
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
        fingerprint: crate::AGENT_FINGERPRINT.to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
    };
    let ack = Frame::new(0, FrameKind::HelloAck, encode(&handshake).map_err(std::io::Error::other)?);
    write_frame(&mut writer, &ack).await?;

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
    let inputs: Arc<Mutex<HashMap<u32, mpsc::UnboundedSender<StreamInput>>>> =
        Arc::new(Mutex::new(HashMap::new()));

    while let Some(frame) = read_frame(&mut reader).await? {
        let id = frame.stream_id;
        match frame.kind {
            FrameKind::Request => {
                let req = match decode::<Request>(&frame.payload) {
                    Ok(r) => r,
                    Err(e) => {
                        let _ = tx.send(Frame::error(id, &e)).await;
                        continue;
                    }
                };
                let task: tokio::task::JoinHandle<()> = if local::is_stream(&req) {
                    tokio::spawn(serve_stream(req, id, tx.clone(), Arc::clone(&inputs)))
                } else {
                    tokio::spawn(serve_call(req, id, tx.clone()))
                };
                tasks.lock().unwrap().insert(id, task);
            }
            FrameKind::StreamInput => {
                let decoded = decode::<StreamInput>(&frame.payload);
                if let Ok(input) = decoded {
                    if let Some(tx) = inputs.lock().unwrap().get(&id).cloned() {
                        let _ = tx.send(input);
                    }
                }
            }
            FrameKind::Cancel => {
                inputs.lock().unwrap().remove(&id);
                if let Some(task) = tasks.lock().unwrap().remove(&id) {
                    task.abort();
                }
            }
            FrameKind::Ping => {
                let _ = tx.send(Frame::new(id, FrameKind::Pong, frame.payload)).await;
            }
            _ => {}
        }
    }
    // 连接断开：取消所有在途任务，exec / watch / pty 立即释放
    inputs.lock().unwrap().clear();
    for (_, task) in tasks.lock().unwrap().drain() {
        task.abort();
    }
    drop(tx);
    let _ = writer_task.await;
    Ok(())
}

/// 一次性请求：执行后回 `ResponseOk` 或 `ResponseErr`。
async fn serve_call(req: Request, id: u32, tx: mpsc::Sender<Frame>) {
    let frame = match local::dispatch(req).await.and_then(|resp| encode(&resp)) {
        Ok(payload) => Frame::new(id, FrameKind::ResponseOk, payload),
        Err(e) => Frame::error(id, &e),
    };
    let _ = tx.send(frame).await;
}

/// 流式请求：先回 `StreamOpened`，再把事件逐帧转发，流结束时清理。
async fn serve_stream(
    req: Request,
    id: u32,
    tx: mpsc::Sender<Frame>,
    inputs: Arc<Mutex<HashMap<u32, mpsc::UnboundedSender<StreamInput>>>>,
) {
    let mut stream = match local::open_stream(req) {
        Ok(s) => s,
        Err(e) => {
            let _ = tx.send(Frame::error(id, &e)).await;
            return;
        }
    };
    if let Some(input) = stream.input.take() {
        inputs.lock().unwrap().insert(id, input);
    }
    let ok = Frame::new(id, FrameKind::ResponseOk, encode(&Response::StreamOpened).unwrap_or_default());
    if tx.send(ok).await.is_err() {
        return;
    }
    while let Some(ev) = stream.events.recv().await {
        let is_exit = matches!(ev, StreamEvent::PtyExit(_) | StreamEvent::SpawnExit { .. });
        let Ok(payload) = encode(&ev) else {
            continue;
        };
        let sent = tx.send(Frame::new(id, FrameKind::StreamEvent, payload)).await.is_ok();
        if is_exit || !sent {
            break;
        }
    }
    inputs.lock().unwrap().remove(&id);
    drop(stream);
}

