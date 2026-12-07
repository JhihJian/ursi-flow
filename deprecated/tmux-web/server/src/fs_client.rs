//! fs-web 的 HTTP 客户端：设备清单与设备的 ssh 参数都归 fs-web，本服务不持有设备数据。
//!
//! 只有两件事实需要问远端：有哪些设备（清单，不缓存），以及某台设备怎么连
//! （ssh 参数，缓存 60 秒，避免每条 tmux 操作都打一次 fs-web）。
//! fs-web 默认连 `http://127.0.0.1:8199/api/fs-web`（可通过 `FS_WEB_HOST`、`FS_WEB_PORT` 覆盖）；
//! fs-web 不可达时进程照常启动，涉及设备的操作返回 503 `fs_unavailable`。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::StatusCode;
use serde::Deserialize;
use tokio::sync::Mutex;

use crate::models::Device;

const DEFAULT_FS_HOST: &str = "127.0.0.1";
const DEFAULT_FS_PORT: &str = "8199";
/// ssh 参数缓存有效期：fs-web 里改了连接命令，最迟这么久后在本服务生效。
const CACHE_TTL: Duration = Duration::from_secs(60);
/// 单次 fs-web 请求超时。设备操作本身还有 ssh 层面的超时，这里只兜住 HTTP 卡死。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

/// fs-web 调用失败。两者都能直接映射成一个 HTTP 错误，调用方不需要再区分更细的原因。
#[derive(Debug)]
pub enum FsError {
    /// 连不上、超时，或非 2xx（404 之外）。
    Unavailable(String),
    /// fs-web 明确回 404：没有这台设备。
    DeviceNotFound(String),
}

/// `GET {base}/devices/{name}/ssh-args` 的响应体。`name` 用不到，只取 `args`。
#[derive(Debug, Deserialize)]
struct SshArgsPayload {
    args: Vec<String>,
}

/// `GET {base}/devices` 的响应体。
#[derive(Debug, Deserialize)]
struct DevicesPayload {
    devices: Vec<Device>,
}

/// fs-web 客户端。进程内共享一份，缓存与单飞状态都挂在这里。
pub struct FsClient {
    base: String,
    /// 设备名 → (ssh 参数, 写入时刻)。
    cache: Mutex<HashMap<String, (Vec<String>, Instant)>>,
    /// 设备名 → 正在取该设备参数的锁。同一设备的并发请求只有先到者发 HTTP，
    /// 其余在锁上等待，拿到锁后直接读缓存。
    inflight: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// 复用连接池，只跑明文/rustls 的普通 GET。
    http: reqwest::Client,
}

impl FsClient {
    /// 从 `FS_WEB_HOST`（默认 `127.0.0.1`）与 `FS_WEB_PORT`（默认 `8199`）构造 fs-web 地址。
    pub fn from_env() -> Self {
        let host = std::env::var("FS_WEB_HOST")
            .ok()
            .map(|h| h.trim().to_string())
            .filter(|h| !h.is_empty() && h != "0.0.0.0")
            .unwrap_or_else(|| DEFAULT_FS_HOST.to_string());
        let port = std::env::var("FS_WEB_PORT")
            .ok()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .unwrap_or_else(|| DEFAULT_FS_PORT.to_string());
        Self::new(format!("http://{host}:{port}/api/fs-web"))
    }

    /// 直接指定 fs-web 地址（测试用）。
    pub fn new(base: String) -> Self {
        Self {
            base: base.trim().trim_end_matches('/').to_string(),
            cache: Mutex::new(HashMap::new()),
            inflight: Mutex::new(HashMap::new()),
            http: reqwest::Client::new(),
        }
    }

    pub fn base_url(&self) -> &str {
        &self.base
    }

    /// 取一台设备的 ssh 参数（不含首词 `ssh`，已去掉 `-t`/`-tt`）。
    ///
    /// 缓存 60 秒；同一设备的并发请求只发一次 HTTP。
    pub async fn ssh_args(&self, device: &str) -> Result<Vec<String>, FsError> {
        if let Some(args) = self.cached(device).await {
            return Ok(args);
        }
        let lock = {
            let mut inflight = self.inflight.lock().await;
            inflight
                .entry(device.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let args = {
            let _guard = lock.lock().await;
            // 等锁期间先到者可能已经填好缓存，二次检查避免重复发 HTTP。
            match self.cached(device).await {
                Some(args) => args,
                None => {
                    let args = self.fetch_ssh_args(&self.base, device).await?;
                    self.cache
                        .lock()
                        .await
                        .insert(device.to_string(), (args.clone(), Instant::now()));
                    args
                }
            }
        };
        // 最后一个等待者退出时清掉条目，避免任意设备名在表里堆积。
        let mut inflight = self.inflight.lock().await;
        if Arc::strong_count(&lock) == 2 {
            inflight.remove(device);
        }
        Ok(args)
    }

    /// 列设备清单，每次请求都问 fs-web（清单会变，缓存只会让前端看到过期的设备）。
    pub async fn list_devices(&self) -> Result<Vec<Device>, FsError> {
        let url = format!("{}/devices", self.base);
        let response = self.send(&url).await?;
        let status = response.status();
        if !status.is_success() {
            return Err(FsError::Unavailable(format!("fs-web 返回 {status}")));
        }
        let payload: DevicesPayload = response
            .json()
            .await
            .map_err(|error| FsError::Unavailable(format!("fs-web 设备清单无法解析：{error}")))?;
        Ok(payload.devices)
    }

    async fn cached(&self, device: &str) -> Option<Vec<String>> {
        let cache = self.cache.lock().await;
        cache
            .get(device)
            .filter(|(_, at)| at.elapsed() < CACHE_TTL)
            .map(|(args, _)| args.clone())
    }

    async fn fetch_ssh_args(&self, base: &str, device: &str) -> Result<Vec<String>, FsError> {
        let url = format!("{base}/devices/{}/ssh-args", encode_segment(device));
        let response = self.send(&url).await?;
        let status = response.status();
        if status == StatusCode::NOT_FOUND {
            return Err(FsError::DeviceNotFound(format!("设备不存在：{device}")));
        }
        if !status.is_success() {
            return Err(FsError::Unavailable(format!("fs-web 返回 {status}")));
        }
        let payload: SshArgsPayload = response
            .json()
            .await
            .map_err(|error| FsError::Unavailable(format!("fs-web ssh 参数无法解析：{error}")))?;
        Ok(payload.args)
    }

    async fn send(&self, url: &str) -> Result<reqwest::Response, FsError> {
        self.http
            .get(url)
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await
            .map_err(|error| FsError::Unavailable(format!("fs-web 不可达：{error}")))
    }
}

/// 按 RFC 3986 未保留字符做百分号编码，把一个路径段安全拼进 URL。
/// 设备名已由 [`crate::devices::is_valid_device`] 限定在安全字符内，这里只做兜底。
fn encode_segment(segment: &str) -> String {
    let mut encoded = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                encoded.push(byte as char);
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::{Path, State};
    use axum::response::{IntoResponse, Response};
    use axum::routing::get;
    use axum::{Json, Router};
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// 假 fs-web 中「有的」那台设备。
    async fn fake_devices() -> Json<serde_json::Value> {
        Json(serde_json::json!({
            "devices": [
                {"name": "known", "command": "ssh -p 10000 root@known",
                 "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z"}
            ]
        }))
    }

    /// `known` 返回固定参数，`broken` 返回 500，其余 404，均计入命中数。
    async fn fake_ssh_args(
        State(hits): State<Arc<AtomicUsize>>,
        Path(device): Path<String>,
    ) -> Response {
        hits.fetch_add(1, Ordering::SeqCst);
        match device.as_str() {
            "known" => Json(serde_json::json!({
                "name": "known",
                "args": ["-p", "10000", "root@known"],
            }))
            .into_response(),
            "broken" => (StatusCode::INTERNAL_SERVER_ERROR, "boom").into_response(),
            _ => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({"error": "设备不存在", "code": "device_not_found"})),
            )
                .into_response(),
        }
    }

    /// 起一个假 fs-web 在随机端口，返回挂在它上面的客户端与 ssh-args 命中计数。
    async fn spawn_fake_fs() -> (FsClient, Arc<AtomicUsize>) {
        let hits = Arc::new(AtomicUsize::new(0));
        let app = Router::new()
            .route("/api/fs-web/devices", get(fake_devices))
            .route("/api/fs-web/devices/{device}/ssh-args", get(fake_ssh_args))
            .with_state(hits.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("绑定随机端口失败");
        let base = format!(
            "http://{}/api/fs-web",
            listener.local_addr().expect("取监听地址失败")
        );
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (FsClient::new(base), hits)
    }

    #[tokio::test]
    async fn ssh_args_are_fetched_once_then_served_from_cache() {
        let (fs, hits) = spawn_fake_fs().await;
        let expected = vec!["-p".to_string(), "10000".into(), "root@known".into()];
        assert_eq!(fs.ssh_args("known").await.unwrap(), expected);
        assert_eq!(fs.ssh_args("known").await.unwrap(), expected);
        assert_eq!(hits.load(Ordering::SeqCst), 1, "第二次应命中缓存");
    }

    #[tokio::test]
    async fn concurrent_requests_for_one_device_hit_http_once() {
        let (fs, hits) = spawn_fake_fs().await;
        let fs = Arc::new(fs);
        let mut tasks = Vec::new();
        for _ in 0..16 {
            let fs = fs.clone();
            tasks.push(tokio::spawn(async move { fs.ssh_args("known").await }));
        }
        for task in tasks {
            assert_eq!(task.await.unwrap().unwrap().len(), 3);
        }
        assert_eq!(hits.load(Ordering::SeqCst), 1, "并发请求应单飞成一次 HTTP");
    }

    #[tokio::test]
    async fn missing_device_maps_to_device_not_found() {
        let (fs, _) = spawn_fake_fs().await;
        match fs.ssh_args("absent").await {
            Err(FsError::DeviceNotFound(message)) => assert!(message.contains("absent")),
            other => panic!("应报 DeviceNotFound，实际：{other:?}"),
        }
    }

    #[tokio::test]
    async fn server_error_maps_to_unavailable() {
        let (fs, _) = spawn_fake_fs().await;
        assert!(matches!(
            fs.ssh_args("broken").await,
            Err(FsError::Unavailable(_))
        ));
    }

    #[tokio::test]
    async fn unreachable_fs_web_maps_to_unavailable() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("绑定随机端口失败");
        let addr = listener.local_addr().expect("取监听地址失败");
        drop(listener);
        let fs = FsClient::new(format!("http://{addr}/api/fs-web"));
        assert!(matches!(
            fs.ssh_args("known").await,
            Err(FsError::Unavailable(_))
        ));
        assert!(matches!(
            fs.list_devices().await,
            Err(FsError::Unavailable(_))
        ));
    }

    #[tokio::test]
    async fn devices_are_forwarded_from_fs_web() {
        let (fs, _) = spawn_fake_fs().await;
        let devices = fs.list_devices().await.unwrap();
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].name, "known");
        assert_eq!(devices[0].command, "ssh -p 10000 root@known");
    }

    #[test]
    fn device_name_is_percent_encoded() {
        assert_eq!(encode_segment("nm105"), "nm105");
        assert_eq!(encode_segment("host-1.a_b"), "host-1.a_b");
        assert_eq!(encode_segment("a@b"), "a%40b");
        assert_eq!(encode_segment("a/b c"), "a%2Fb%20c");
    }
}
