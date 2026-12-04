//! SPA 静态托管契约：工作区各 Web 服务共用同一套静态文件行为。
//!
//! 规则：
//! - `/assets/*` 内容带 hash，下发 `immutable`；缺失时改判 404，不落 SPA 回退。
//! - 其余非 `/api` 路径成功响应下发 `no-cache`，未命中的路径回 `index.html`（前端路由）。
//! - `/api` 未匹配直接 404，永不回 HTML。
//!
//! 没有 SPA 回退把缺失资产回成 200 HTML，浏览器就不会因 MIME 拒载而静默空白。

use axum::extract::Request;
use axum::http::{header, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use tower_http::services::{ServeDir, ServeFile};

/// 托管 `dir` 的 SPA 静态站点并挂上缓存与回退规则。
pub fn spa_router(dir: &std::path::Path) -> Router {
    let index = dir.join("index.html");
    let spa = ServeDir::new(dir).fallback(ServeFile::new(index));
    Router::new()
        .route(
            "/api/{*rest}",
            get(api_not_found).post(api_not_found).put(api_not_found).delete(api_not_found),
        )
        .fallback_service(spa)
        .layer(axum::middleware::from_fn(cache_headers))
}

async fn api_not_found() -> impl IntoResponse {
    (StatusCode::NOT_FOUND, "api_not_found")
}

/// 带 hash 的构建产物内容不变，可永久缓存；入口 HTML 不缓存，
/// 否则浏览器留旧 index.html 后引用已被新构建删掉的资产，页面静默空白。
async fn cache_headers(req: Request, next: Next) -> Response {
    let is_assets = req.uri().path().starts_with("/assets/");
    let is_api = req.uri().path().starts_with("/api/");
    let mut res = next.run(req).await;
    // 资产名带内容 hash，新构建会换名删旧。旧页面引用已删除的资产时，
    // SPA 回退会送上 HTML（200），脚本因 MIME 拒载、页面静默空白；这里改成 404 让故障可见。
    if is_assets && res.status() == StatusCode::OK {
        let looks_html = res
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.contains("text/html"));
        if looks_html {
            *res.status_mut() = StatusCode::NOT_FOUND;
        }
    }
    if is_assets {
        res.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
    } else if res.status() == StatusCode::OK && !is_api {
        res.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-cache"),
        );
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    fn write_site(dir: &std::path::Path) {
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        std::fs::write(dir.join("index.html"), "<html>index</html>").unwrap();
        std::fs::write(dir.join("assets/app-1.js"), "console.log(1)").unwrap();
    }

    #[tokio::test]
    async fn assets_get_immutable_cache() {
        let dir = tempfile::tempdir().unwrap();
        write_site(dir.path());
        let app = spa_router(dir.path());
        let res = app
            .oneshot(Request::builder().uri("/assets/app-1.js").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        assert_eq!(
            res.headers().get("cache-control").unwrap(),
            "public, max-age=31536000, immutable"
        );
    }

    #[tokio::test]
    async fn missing_asset_is_404_not_spa_fallback() {
        let dir = tempfile::tempdir().unwrap();
        write_site(dir.path());
        let app = spa_router(dir.path());
        let res = app
            .oneshot(Request::builder().uri("/assets/gone.js").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), 404);
    }

    #[tokio::test]
    async fn frontend_route_falls_back_to_index_with_no_cache() {
        let dir = tempfile::tempdir().unwrap();
        write_site(dir.path());
        let app = spa_router(dir.path());
        let res = app
            .oneshot(Request::builder().uri("/some/route").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        assert_eq!(res.headers().get("cache-control").unwrap(), "no-cache");
        let body = res.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&body[..], b"<html>index</html>");
    }

    #[tokio::test]
    async fn api_miss_is_404_not_html() {
        let dir = tempfile::tempdir().unwrap();
        write_site(dir.path());
        let app = spa_router(dir.path());
        for method in ["GET", "POST", "PUT", "DELETE"] {
            let res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri("/api/nonexistent")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(res.status(), 404, "{method}");
        }
    }
}
