use crate::{ApiResult, AppState};
use axum::{
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, Method, header::*},
    middleware::Next,
    response::{IntoResponse, Response},
};
use folio_core::FolioError as Error;
use subtle::ConstantTimeEq;

fn single<'a>(headers: &'a HeaderMap, name: &str) -> ApiResult<Option<&'a str>> {
    let mut values = headers.get_all(name).iter();
    let Some(value) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(Error::forbidden("重复的请求头").into());
    }
    Ok(Some(
        value
            .to_str()
            .map_err(|_| Error::forbidden("无效的请求头"))?,
    ))
}
pub async fn guard(State(s): State<AppState>, req: Request, next: Next) -> ApiResult<Response> {
    let local = |v: &str| {
        v == format!("127.0.0.1:{}", s.port)
            || v == format!("localhost:{}", s.port)
            || (s.port == 80 && matches!(v, "localhost" | "127.0.0.1"))
    };
    let host = single(req.headers(), "host")?
        .filter(|v| local(v))
        .ok_or_else(|| Error::forbidden("无效的 Host"))?;
    let origin = single(req.headers(), "origin")?;
    if let Some(o) = origin {
        let desktop =
            s.web.is_none() && matches!(o, "tauri://localhost" | "http://tauri.localhost");
        if !desktop && o.strip_prefix("http://") != Some(host) {
            return Err(Error::forbidden("禁止跨源访问").into());
        }
    } else if req.method() == Method::POST
        && (req
            .headers()
            .keys()
            .any(|k| k.as_str().starts_with("sec-fetch-") || k.as_str().starts_with("sec-ch-ua"))
            || req.headers().contains_key(REFERER)
            || single(req.headers(), "user-agent")?.is_some_and(|ua| ua.starts_with("Mozilla/")))
    {
        return Err(Error::forbidden("浏览器请求缺少 Origin").into());
    }
    let cors = origin.and_then(|o| HeaderValue::from_str(o).ok());
    let path = req.uri().path();
    let read = matches!(*req.method(), Method::GET | Method::HEAD);
    let public = read
        && (matches!(
            path,
            "/" | "/index.html"
                | "/favicon.png"
                | "/logo.png"
                | "/signature-will-yin.png"
                | "/signature-will-yin-dark.png"
                | "/api/v1/health"
        ) || path.starts_with("/assets/"));
    let query_ok = read && matches!(path, "/api/v1/events" | "/api/v1/assets/raw" | "/api/asset");
    let preflight = req.method() == Method::OPTIONS;
    if !preflight && !public {
        let header = single(req.headers(), "x-workspace-token")?;
        let mut token = header.map(str::to_owned);
        if query_ok {
            let pairs: Vec<(String, String)> =
                serde_urlencoded::from_str(req.uri().query().unwrap_or(""))
                    .map_err(|_| Error::forbidden("无效的令牌"))?;
            for (k, v) in pairs {
                if k == "token" && token.replace(v).is_some() {
                    return Err(Error::forbidden("重复的令牌").into());
                }
            }
        }
        let token = token
            .filter(|v| !v.is_empty())
            .ok_or_else(|| Error::unauthorized("缺少访问令牌"))?;
        if s.token.is_empty() || !bool::from(token.as_bytes().ct_eq(s.token.as_bytes())) {
            return Err(Error::forbidden("访问令牌无效").into());
        }
    }
    let mut response = if preflight {
        axum::http::StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(req).await
    };
    let h = response.headers_mut();
    if let Some(origin) = cors {
        h.insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        h.insert(VARY, HeaderValue::from_static("Origin"));
        h.insert(
            ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, POST, OPTIONS"),
        );
        h.insert(
            ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("Content-Type, X-Workspace-Token, X-File-Name"),
        );
    }
    Ok(response)
}

pub async fn security_headers(mut response: Response) -> Response {
    let h = response.headers_mut();
    h.insert(X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    h.entry(CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-store"));
    h.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(REFERRER_POLICY, HeaderValue::from_static("strict-origin"));
    h.insert(CONTENT_SECURITY_POLICY,HeaderValue::from_static("default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'"));
    response
}
