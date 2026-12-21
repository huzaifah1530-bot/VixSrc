//! The tunnel's HTTP API, all on one port. Clients (Vela on desktop and iOS) use:
//!
//! - `GET  /v1/hello`                       check the password; get its nickname, cap and the account status
//! - `GET  /v1/streams/{play|download}/{movie|series}/{id}`   Torrentio's list, with the key removed
//! - `POST /v1/resolve`                     turn one of those links into a media link on the tunnel
//! - `/v1/rd/...`                           a short list of Real-Debrid calls (downloads)
//! - `GET  /m/{token}/{name}`               the video itself, range requests included, held to the cap
//!
//! Every `/v1` call carries `Authorization: Bearer <password>`.

use crate::config::{PasswordEntry, Store, now};
use crate::limiter::Limiter;
use crate::token::{self, Claims};
use crate::upstream::{Needs, Upstream, UpstreamError, rd_allowed, valid_title_id};
use axum::body::Body;
use axum::extract::{ConnectInfo, Path, RawQuery, State};
use axum::http::{HeaderMap, HeaderName, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The one port the tunnel uses. It is not configurable on purpose.
pub const PORT: u16 = 8000;
/// How long a media link works. A paused movie can be resumed within this time.
const MEDIA_LINK_SECS: u64 = 24 * 3600;
const MAX_FAILURES: u32 = 10;
const FAILURE_WINDOW: Duration = Duration::from_secs(10 * 60);

pub struct Stat {
    pub bytes: AtomicU64,
    pub active: AtomicU32,
}

pub struct AppState {
    pub store: Store,
    pub up: Upstream,
    limiters: Mutex<HashMap<String, Arc<Limiter>>>,
    stats: Mutex<HashMap<String, Arc<Stat>>>,
    failures: Mutex<HashMap<IpAddr, (u32, Instant)>>,
}

pub struct ApiError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
}

impl ApiError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> ApiError {
        ApiError { status, code, message: message.into() }
    }
}

impl From<UpstreamError> for ApiError {
    fn from(e: UpstreamError) -> ApiError {
        ApiError { status: e.status, code: e.code, message: e.message }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({ "error": { "code": self.code, "message": self.message } }))).into_response()
    }
}

impl AppState {
    pub fn new(store: Store, up: Upstream) -> Arc<AppState> {
        Arc::new(AppState { store, up, limiters: Mutex::default(), stats: Mutex::default(), failures: Mutex::default() })
    }

    /// The bucket shared by every stream of this password.
    pub fn limiter(&self, entry: &PasswordEntry) -> Arc<Limiter> {
        let mut map = self.limiters.lock().unwrap();
        let limiter = map.entry(entry.id.clone()).or_insert_with(|| Arc::new(Limiter::new(entry.cap_mbps)));
        limiter.set_cap_mbps(entry.cap_mbps);
        limiter.clone()
    }

    pub fn stat(&self, id: &str) -> Arc<Stat> {
        self.stats.lock().unwrap().entry(id.to_string()).or_insert_with(|| Arc::new(Stat { bytes: AtomicU64::new(0), active: AtomicU32::new(0) })).clone()
    }

    /// Applies a changed cap to streams that are already running.
    pub fn apply_cap(&self, entry: &PasswordEntry) {
        if let Some(l) = self.limiters.lock().unwrap().get(&entry.id) {
            l.set_cap_mbps(entry.cap_mbps);
        }
    }

    fn banned(&self, ip: IpAddr) -> bool {
        let mut map = self.failures.lock().unwrap();
        match map.get(&ip) {
            Some((n, since)) if since.elapsed() < FAILURE_WINDOW => *n >= MAX_FAILURES,
            Some(_) => {
                map.remove(&ip);
                false
            }
            None => false,
        }
    }

    fn record_failure(&self, ip: IpAddr) {
        let mut map = self.failures.lock().unwrap();
        if map.len() > 10_000 {
            map.retain(|_, (_, since)| since.elapsed() < FAILURE_WINDOW);
        }
        let slot = map.entry(ip).or_insert((0, Instant::now()));
        if slot.1.elapsed() >= FAILURE_WINDOW {
            *slot = (0, Instant::now());
        }
        slot.0 += 1;
    }

    /// The password behind a request, or the error to send back. Too many wrong guesses from one address
    /// are answered with 429 for ten minutes.
    fn authenticate(&self, headers: &HeaderMap, ip: IpAddr) -> Result<PasswordEntry, ApiError> {
        if self.banned(ip) {
            return Err(ApiError::new(StatusCode::TOO_MANY_REQUESTS, "too_many_attempts", "Too many wrong passwords. Try again in a few minutes."));
        }
        let given = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")).map(str::trim);
        let wrong = || ApiError::new(StatusCode::UNAUTHORIZED, "bad_password", "That password isn’t right.");
        let Some(given) = given else { return Err(wrong()) };
        match self.store.find_by_password(given) {
            Some(entry) if entry.enabled => Ok(entry),
            Some(_) => Err(ApiError::new(StatusCode::FORBIDDEN, "password_disabled", "This password has been turned off.")),
            None => {
                self.record_failure(ip);
                Err(wrong())
            }
        }
    }

    fn rd_key(&self) -> Result<String, ApiError> {
        self.store.rd_key().ok_or_else(|| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "no_real_debrid_key", "The tunnel has no Real-Debrid key yet. Add it in the tunnel app."))
    }
}

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/", get(root))
        .route("/v1/hello", get(hello))
        .route("/v1/streams/{mode}/{kind}/{id}", get(streams))
        .route("/v1/resolve", post(resolve))
        .route("/v1/rd/{*path}", any(real_debrid))
        .route("/m/{token}/{name}", get(media))
        .merge(crate::admin::routes())
        .with_state(state)
}

pub async fn serve(listener: tokio::net::TcpListener, state: Arc<AppState>) -> std::io::Result<()> {
    axum::serve(listener, router(state).into_make_service_with_connect_info::<SocketAddr>()).await
}

async fn root() -> Json<serde_json::Value> {
    Json(json!({ "app": "vela-tunnel", "version": env!("CARGO_PKG_VERSION") }))
}

async fn hello(State(s): State<Arc<AppState>>, ConnectInfo(addr): ConnectInfo<SocketAddr>, headers: HeaderMap) -> Result<Json<serde_json::Value>, ApiError> {
    let entry = s.authenticate(&headers, addr.ip())?;
    let real_debrid = match s.store.rd_key() {
        None => json!({ "connected": false }),
        Some(key) => match s.up.rd_user(&key).await {
            Ok(u) => json!({ "connected": true, "username": u.username, "premium": u.kind.as_deref() == Some("premium"), "expiration": u.expiration }),
            Err(e) => json!({ "connected": true, "error": e.message }),
        },
    };
    Ok(Json(json!({
        "app": "vela-tunnel", "version": env!("CARGO_PKG_VERSION"),
        "nickname": entry.nickname, "capMbps": entry.cap_mbps, "allowDownloads": entry.allow_downloads,
        "realDebrid": real_debrid,
    })))
}

async fn streams(State(s): State<Arc<AppState>>, ConnectInfo(addr): ConnectInfo<SocketAddr>, headers: HeaderMap, Path((mode, kind, id)): Path<(String, String, String)>) -> Result<Response, ApiError> {
    let entry = s.authenticate(&headers, addr.ip())?;
    let downloads = match mode.as_str() {
        "play" => false,
        "download" => true,
        _ => return Err(ApiError::new(StatusCode::NOT_FOUND, "not_found", "Unknown list.")),
    };
    if downloads && !entry.allow_downloads {
        return Err(downloads_refused());
    }
    if !matches!(kind.as_str(), "movie" | "series") || !valid_title_id(&id) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_title", "That isn’t a title the tunnel can look up."));
    }
    let key = s.rd_key()?;
    let body = s.up.streams(downloads, &kind, &id, &key).await?;
    Ok(([(header::CONTENT_TYPE, "application/json")], body).into_response())
}

fn downloads_refused() -> ApiError {
    ApiError::new(StatusCode::FORBIDDEN, "downloads_not_allowed", "This password can’t add or manage downloads.")
}

#[derive(Deserialize)]
struct ResolveBody {
    url: String,
}

async fn resolve(State(s): State<Arc<AppState>>, ConnectInfo(addr): ConnectInfo<SocketAddr>, headers: HeaderMap, Json(body): Json<ResolveBody>) -> Result<Json<serde_json::Value>, ApiError> {
    let entry = s.authenticate(&headers, addr.ip())?;
    let key = s.rd_key()?;
    let resolved = s.up.resolve(&body.url, &key).await?;
    let expires = now() + MEDIA_LINK_SECS;
    let token = token::sign(&s.store.media_secret(), &Claims { p: entry.id, u: resolved.url, exp: expires });
    Ok(Json(json!({ "path": format!("/m/{token}/{}", resolved.filename), "filename": resolved.filename, "expires": expires })))
}

async fn real_debrid(State(s): State<Arc<AppState>>, ConnectInfo(addr): ConnectInfo<SocketAddr>, method: Method, headers: HeaderMap, Path(path): Path<String>, RawQuery(query): RawQuery, body: Bytes) -> Result<Response, ApiError> {
    let entry = s.authenticate(&headers, addr.ip())?;
    match rd_allowed(&method, &path) {
        None => return Err(ApiError::new(StatusCode::FORBIDDEN, "not_allowed", "The tunnel doesn’t pass that Real-Debrid call.")),
        Some(Needs::Downloads) if !entry.allow_downloads => return Err(downloads_refused()),
        Some(_) => {}
    }
    let key = s.rd_key()?;
    let (status, content_type, bytes) = s.up.rd_forward(&key, &method, &path, query.as_deref(), body, headers.get(header::CONTENT_TYPE).cloned()).await?;
    let mut res = Response::builder().status(status);
    if let Some(ct) = content_type {
        res = res.header(header::CONTENT_TYPE, ct);
    }
    Ok(res.body(Body::from(bytes)).expect("response"))
}

/// Counts a stream while it is open.
struct OpenStream(Arc<Stat>);
impl Drop for OpenStream {
    fn drop(&mut self) {
        self.0.active.fetch_sub(1, Ordering::Relaxed);
    }
}

async fn media(State(s): State<Arc<AppState>>, Path((token, _name)): Path<(String, String)>, method: Method, headers: HeaderMap) -> Result<Response, ApiError> {
    let claims = token::verify(&s.store.media_secret(), &token, now())
        .ok_or_else(|| ApiError::new(StatusCode::GONE, "link_expired", "This stream link has expired. Open the title again."))?;
    let entry = s.store.get(&claims.p).filter(|e| e.enabled)
        .ok_or_else(|| ApiError::new(StatusCode::FORBIDDEN, "password_disabled", "This password has been turned off."))?;
    let head = method == Method::HEAD;
    let upstream = s.up.open_media(&claims.u, head, &headers).await?;
    let status = upstream.status();
    if status == StatusCode::NOT_FOUND || status == StatusCode::GONE {
        return Err(ApiError::new(StatusCode::GONE, "link_expired", "Real-Debrid no longer has this link. Open the title again."));
    }
    if !status.is_success() && status != StatusCode::RANGE_NOT_SATISFIABLE {
        return Err(ApiError::new(StatusCode::BAD_GATEWAY, "media_error", format!("Real-Debrid returned HTTP {}.", status.as_u16())));
    }

    let mut builder = Response::builder().status(status);
    for name in [header::CONTENT_TYPE, header::CONTENT_LENGTH, header::CONTENT_RANGE, header::ACCEPT_RANGES, header::ETAG, header::LAST_MODIFIED] {
        if let Some(v) = upstream.headers().get(&name) {
            builder = builder.header(name, v);
        }
    }
    builder = builder.header(HeaderName::from_static("x-content-type-options"), "nosniff");
    if head || status == StatusCode::RANGE_NOT_SATISFIABLE {
        return Ok(builder.body(Body::empty()).expect("response"));
    }

    let limiter = s.limiter(&entry);
    let stat = s.stat(&entry.id);
    stat.active.fetch_add(1, Ordering::Relaxed);
    let guard = OpenStream(stat.clone());
    let state = s.clone();
    let id = entry.id.clone();
    let stream = futures_util::stream::unfold((Box::pin(upstream.bytes_stream()), guard), move |(mut chunks, guard)| {
        let (limiter, stat, state, id) = (limiter.clone(), stat.clone(), state.clone(), id.clone());
        async move {
            let chunk = chunks.next().await?;
            // A password turned off or deleted mid-stream ends its streams at the next chunk.
            if state.store.get(&id).is_none_or(|e| !e.enabled) {
                return None;
            }
            if let Ok(bytes) = &chunk {
                limiter.take(bytes.len()).await;
                stat.bytes.fetch_add(bytes.len() as u64, Ordering::Relaxed);
            }
            Some((chunk, (chunks, guard)))
        }
    });
    Ok(builder.body(Body::from_stream(stream)).expect("response"))
}
