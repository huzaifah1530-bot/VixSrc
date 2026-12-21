//! The tunnel's HTTP API, all on one port. It looks like Torrentio and Real-Debrid, so Vela makes the same
//! calls it always did and only changes the address and puts the tunnel password where the key was:
//!
//! - `GET /{options}|realdebrid=<password>/stream/{movie|series}/{id}.json`   Torrentio's list
//! - `GET /resolve/realdebrid/<password>/...`    a list entry's link; answers with a redirect to the video
//! - `/rest/1.0/...`                             a short list of Real-Debrid calls (`Authorization: Bearer <password>`)
//! - `GET /m/{token}/{name}`                     the video itself, range requests included, held to the cap
//! - `GET /v1/hello`                             the one call that is new: nickname, cap and account status
//!
//! The Real-Debrid key is only ever used here. Clients never see it.
use crate::config::{PasswordEntry, Store, now};
use crate::limiter::Limiter;
use crate::tls::{self, Https};
use crate::token::{self, Claims};
use crate::upstream::{Needs, Resolved, Upstream, UpstreamError, parse_config, rd_allowed, valid_title_id};
use axum::body::Body;
use axum::extract::{ConnectInfo, Path, RawQuery, Request, State};
use axum::middleware::{self, Next};
use axum::extract::connect_info::IntoMakeServiceWithConnectInfo;
use axum::Extension;
use axum::http::Uri;
use axum::http::{HeaderMap, HeaderName, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::StreamExt;
use serde_json::json;
use std::collections::HashMap;
use tower::Service;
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

/// Whether a request arrived over HTTPS or plain HTTP (links the tunnel hands out must use the same).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Scheme {
    Http,
    Https,
}

impl Scheme {
    fn as_str(self) -> &'static str {
        match self {
            Scheme::Http => "http",
            Scheme::Https => "https",
        }
    }
}

pub struct AppState {
    /// HTTPS: the certificate and how it is kept up to date.
    pub https: Arc<Https>,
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
        let https = Https::load(store.dir());
        Arc::new(AppState { https, store, up, limiters: Mutex::default(), stats: Mutex::default(), failures: Mutex::default() })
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
    fn authenticate(&self, given: Option<&str>, ip: IpAddr) -> Result<PasswordEntry, ApiError> {
        if self.banned(ip) {
            return Err(ApiError::new(StatusCode::TOO_MANY_REQUESTS, "too_many_attempts", "Too many wrong passwords. Try again in a few minutes."));
        }
        let wrong = || ApiError::new(StatusCode::UNAUTHORIZED, "bad_password", "That password isn’t right.");
        let Some(given) = given.map(str::trim).filter(|g| !g.is_empty()) else { return Err(wrong()) };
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
        .route("/{config}/stream/{kind}/{id}", get(streams))
        .route("/resolve/realdebrid/{*rest}", get(resolve))
        .route("/rest/1.0/{*path}", any(real_debrid))
        .route("/m/{token}/{name}", get(media))
        .merge(crate::admin::routes())
        .with_state(state)
}

/// Serves the tunnel on one port. A connection that starts like a TLS handshake (its first byte is 0x16) is
/// HTTPS, anything else is plain HTTP. Once there is a certificate, plain HTTP is only answered to this PC and
/// the home network.
pub async fn serve(listener: tokio::net::TcpListener, state: Arc<AppState>) -> std::io::Result<()> {
    tokio::spawn(state.https.clone().renewals());
    let app = router(state.clone());
    let secure = app.clone().layer(Extension(Scheme::Https)).into_make_service_with_connect_info::<SocketAddr>();
    let plain = app
        .layer(middleware::from_fn_with_state(state.clone(), plain_only_at_home))
        .layer(Extension(Scheme::Http))
        .into_make_service_with_connect_info::<SocketAddr>();
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(accepted) => accepted,
            // Running out of file handles, a connection reset while queued: not the end of the server.
            Err(_) => {
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let (state, secure, plain) = (state.clone(), secure.clone(), plain.clone());
        tokio::spawn(async move {
            let mut first = [0u8; 1];
            let seen = tokio::time::timeout(Duration::from_secs(10), stream.peek(&mut first)).await;
            if !matches!(seen, Ok(Ok(1))) {
                return;
            }
            if first[0] == 0x16 {
                let Some(acceptor) = state.https.acceptor() else { return };
                if let Ok(Ok(tls)) = tokio::time::timeout(Duration::from_secs(10), acceptor.accept(stream)).await {
                    answer(tls, peer, secure).await;
                }
            } else {
                answer(stream, peer, plain).await;
            }
        });
    }
}

type Make = IntoMakeServiceWithConnectInfo<Router, SocketAddr>;

/// Answers the requests on one connection.
async fn answer<Io>(io: Io, peer: SocketAddr, mut make: Make)
where
    Io: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let Ok(service) = make.call(peer).await;
    let hyper_service = hyper::service::service_fn(move |request: hyper::Request<hyper::body::Incoming>| service.clone().call(request));
    let _ = hyper_util::server::conn::auto::Builder::new(hyper_util::rt::TokioExecutor::new())
        .serve_connection_with_upgrades(hyper_util::rt::TokioIo::new(io), hyper_service)
        .await;
}

/// With HTTPS on, plain HTTP from outside the home network is refused: a password sent that way could be read.
async fn plain_only_at_home(State(s): State<Arc<AppState>>, ConnectInfo(addr): ConnectInfo<SocketAddr>, request: Request, next: Next) -> Response {
    if s.https.enabled() && !tls::is_private(addr.ip()) {
        return ApiError::new(StatusCode::FORBIDDEN, "https_required", "This tunnel only answers over https from outside your home network. Put https:// in front of the address.").into_response();
    }
    next.run(request).await
}
async fn root() -> Json<serde_json::Value> {
    Json(json!({ "app": "vela-tunnel", "version": env!("CARGO_PKG_VERSION") }))
}

async fn hello(State(s): State<Arc<AppState>>, ConnectInfo(addr): ConnectInfo<SocketAddr>, headers: HeaderMap) -> Result<Json<serde_json::Value>, ApiError> {
    let entry = s.authenticate(bearer(&headers), addr.ip())?;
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

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer "))
}

/// The address the client used to reach the tunnel, for links that must lead back to it.
/// The address a request was sent to: the `Host` header over HTTP/1.1, the `:authority` over HTTP/2 (which has no Host).
pub fn request_host(headers: &HeaderMap, uri: &Uri) -> String {
    headers.get(header::HOST).and_then(|v| v.to_str().ok()).map(str::to_string)
        .or_else(|| uri.authority().map(|a| a.to_string()))
        .unwrap_or_default()
}

fn public_base(headers: &HeaderMap, uri: &Uri, scheme: Scheme) -> Result<String, ApiError> {
    let host = request_host(headers, uri);
    let host = host.as_str();
    if host.is_empty() || host.len() > 255 || !host.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'[' | b']')) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_host", "The request didn’t say which address it used."));
    }
    Ok(format!("{}://{host}", scheme.as_str()))
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 3 <= bytes.len() {
            if let Some(v) = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn downloads_refused() -> ApiError {
    ApiError::new(StatusCode::FORBIDDEN, "downloads_not_allowed", "This password can’t add or manage downloads.")
}

/// Torrentio's list. The password is in the address, where the Real-Debrid key would be.
async fn streams(State(s): State<Arc<AppState>>, Extension(scheme): Extension<Scheme>, ConnectInfo(addr): ConnectInfo<SocketAddr>, headers: HeaderMap, uri: Uri, Path((config, kind, id)): Path<(String, String, String)>) -> Result<Response, ApiError> {
    let config = parse_config(&config);
    let entry = s.authenticate(config.password.as_deref(), addr.ip())?;
    let Some(id) = id.strip_suffix(".json") else {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "not_found", "Not found."));
    };
    if !matches!(kind.as_str(), "movie" | "series") || !valid_title_id(id) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_title", "That isn’t a title the tunnel can look up."));
    }
    // A list that includes files Real-Debrid doesn't have yet is for starting downloads.
    if config.downloads && !entry.allow_downloads {
        return Err(downloads_refused());
    }
    let key = s.rd_key()?;
    let password = config.password.unwrap_or_default();
    let body = s.up.streams(&config.options, &kind, id, &key, &public_base(&headers, &uri, scheme)?, &password).await?;
    Ok(([(header::CONTENT_TYPE, "application/json")], body).into_response())
}

/// A list entry's link. Answers like Torrentio does: a redirect to the file, which here is on the tunnel.
async fn resolve(State(s): State<Arc<AppState>>, Extension(scheme): Extension<Scheme>, ConnectInfo(addr): ConnectInfo<SocketAddr>, headers: HeaderMap, uri: Uri) -> Result<Response, ApiError> {
    // The raw path, so a file name's own %20 and the like reach Torrentio as they came.
    let raw = uri.path().strip_prefix("/resolve/realdebrid/").unwrap_or("");
    let (password, rest) = raw.split_once('/').unwrap_or((raw, ""));
    let entry = s.authenticate(Some(&percent_decode(password)), addr.ip())?;
    let key = s.rd_key()?;
    let location = match s.up.resolve(rest, &key).await? {
        Resolved::Placeholder(location) => location,
        Resolved::File { url, filename } => {
            let token = token::sign(&s.store.media_secret(), &Claims { p: entry.id, u: url, exp: now() + MEDIA_LINK_SECS });
            format!("{}/m/{token}/{filename}", public_base(&headers, &uri, scheme)?)
        }
    };
    Ok(Response::builder().status(StatusCode::FOUND).header(header::LOCATION, location).body(Body::empty()).expect("response"))
}

/// Real-Debrid's API, for the few calls Vela makes. The password is the Bearer token.
async fn real_debrid(State(s): State<Arc<AppState>>, ConnectInfo(addr): ConnectInfo<SocketAddr>, method: Method, headers: HeaderMap, Path(path): Path<String>, RawQuery(query): RawQuery, body: Bytes) -> Result<Response, ApiError> {
    let entry = s.authenticate(bearer(&headers), addr.ip())?;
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
    // The link itself is the credential (no cookies), so a page's player may read it.
    builder = builder.header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*").header(header::ACCESS_CONTROL_EXPOSE_HEADERS, "content-length, content-range, accept-ranges");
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
