use std::time::Duration;

use kb_engine::{
    create_kb_engine, CardDetail, CheckResult, CommitInput, CommitResult, EngineError, Issue,
    KbEngine, KbEngineOptions, RepoStatus, SearchResult,
};
use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};

pub enum KbBackend {
    Local {
        engine: KbEngine,
    },
    Remote {
        api_url: String,
        client: Client,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteHealthResponse {
    ok: bool,
    location_uri: String,
    initialized: bool,
    head_sha: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RemoteErrorEnvelope {
    error: RemoteErrorBody,
}

#[derive(Debug, Deserialize)]
struct RemoteErrorBody {
    code: String,
    message: String,
    #[serde(default)]
    issues: Vec<Issue>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteCommitRequest {
    #[serde(flatten)]
    input: CommitInput,
    dry_run: bool,
}

impl KbBackend {
    pub fn local(location_uri: String) -> Result<Self, EngineError> {
        let engine = create_kb_engine(KbEngineOptions::new(location_uri))?;
        Ok(Self::Local { engine })
    }

    pub fn remote(api_url: String) -> Result<Self, EngineError> {
        let client = Client::builder()
            .timeout(Duration::from_secs(15))
            .connect_timeout(Duration::from_secs(5))
            .build()
            .map_err(|e| EngineError::new("E_INTERNAL", format!("创建 HTTP 客户端失败: {e}")))?;
        Ok(Self::Remote {
            api_url: api_url.trim_end_matches('/').to_string(),
            client,
        })
    }

    pub fn mode_name(&self) -> &'static str {
        match self {
            Self::Local { .. } => "local",
            Self::Remote { .. } => "remote",
        }
    }

    pub fn target_label(&self) -> String {
        match self {
            Self::Local { engine } => engine.status().location_uri,
            Self::Remote { api_url, .. } => api_url.clone(),
        }
    }

    pub fn status(&self) -> Result<RepoStatus, EngineError> {
        match self {
            Self::Local { engine } => Ok(engine.status()),
            Self::Remote { api_url, client } => {
                let url = format!("{api_url}/health");
                let h: RemoteHealthResponse = send_json(client.get(&url), &url)?;
                if !h.ok {
                    return Err(EngineError::new("E_INTERNAL", "远程 kb-web 服务状态异常"));
                }
                Ok(RepoStatus {
                    location_uri: h.location_uri,
                    initialized: h.initialized,
                    head_sha: h.head_sha,
                })
            }
        }
    }

    pub fn init_repo(&self) -> Result<RepoStatus, EngineError> {
        match self {
            Self::Local { engine } => engine.init_repo(),
            Self::Remote { api_url, client } => {
                let url = format!("{api_url}/init");
                send_json(client.post(&url), &url)
            }
        }
    }

    pub fn search(&self, query: &str, limit: usize) -> Result<SearchResult, EngineError> {
        match self {
            Self::Local { engine } => engine.search(query, limit),
            Self::Remote { api_url, client } => {
                let url = format!("{api_url}/search");
                let req = client
                    .get(&url)
                    .query(&[("q", query), ("limit", &limit.to_string())]);
                send_json(req, &url)
            }
        }
    }

    pub fn get_card(&self, id: &str) -> Result<CardDetail, EngineError> {
        match self {
            Self::Local { engine } => engine.get_card(id),
            Self::Remote { api_url, client } => {
                let url = format!("{api_url}/cards/{id}");
                send_json(client.get(&url), &url)
            }
        }
    }

    pub fn check(&self) -> Result<CheckResult, EngineError> {
        match self {
            Self::Local { engine } => engine.check(),
            Self::Remote { api_url, client } => {
                let url = format!("{api_url}/check");
                send_json(client.get(&url), &url)
            }
        }
    }

    pub fn commit(&self, input: CommitInput, dry_run: bool) -> Result<CommitResult, EngineError> {
        match self {
            Self::Local { engine } => {
                if !dry_run && !engine.status().initialized {
                    engine.init_repo()?;
                }
                engine.commit(input, dry_run)
            }
            Self::Remote { api_url, client } => {
                let url = format!("{api_url}/commit");
                let body = RemoteCommitRequest { input, dry_run };
                send_json(client.post(&url).json(&body), &url)
            }
        }
    }
}

fn send_json<T: for<'de> Deserialize<'de>>(
    req: reqwest::blocking::RequestBuilder,
    url: &str,
) -> Result<T, EngineError> {
    let resp = req
        .send()
        .map_err(|e| EngineError::new("E_INTERNAL", format!("请求远程服务 {url} 失败: {e}")))?;
    let status = resp.status();
    if status.is_success() {
        return resp
            .json::<T>()
            .map_err(|e| EngineError::new("E_INTERNAL", format!("解析 {url} 响应失败: {e}")));
    }

    let body = resp.text().unwrap_or_default();
    if let Ok(env) = serde_json::from_str::<RemoteErrorEnvelope>(&body) {
        let mut err = EngineError::new(
            Box::leak(env.error.code.into_boxed_str()),
            env.error.message,
        );
        err.issues = env.error.issues;
        return Err(err);
    }

    Err(EngineError::new(
        "E_INTERNAL",
        format!("远程接口 {url} 返回 {status}: {body}"),
    ))
}
