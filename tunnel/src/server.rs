//! The tunnel's HTTP API, all on one port. It looks like Torrentio and Real-Debrid, so Vela makes the same
//! calls it always did and only changes the address and puts the tunnel password where the key was:
//!
//! - `GET /{options}|realdebrid=<password>/stream/{movie|series}/{id}.json`   Torrentio's list
//! - `GET /resolve/realdebrid/<password>/...`    a list entry's link; answers with a redirect to the video
//! - `/rest/1.0/...`                             a short list of Real-Debrid calls (`Authorization: Bearer <password>`)
//! - `GET /m/{token}/{name}`                     the video itself, range requests included, held to the cap
//! - `GET /v1/hello`                             the one call that is new: nickname, cap and account status
//!
//! The Real-Debrid key is only ever used here. Clients never see it. Every call is written down (who, from
//! which device and address, what, how much), which is what the admin page's graphs come from.

use crate::analytics::{Analytics, Request as Logged, now_ms};
use crate::config::{PasswordEntry, Store, now};
use crate::device;
use crate::limiter::Limiter;
use crate::tls::{self, Https};
use crate::token::{self, Claims};
use crate::update::UpdateSettings;
use crate::upstream::{Needs, Resolved, Upstream, UpstreamError, parse_config, rd_allowed, valid_title_id};
use axum::Extension;
use axum::body::Body;
use axum::extract::connect_info::IntoMakeServiceWithConnectInfo;
use axum::extract::{ConnectInfo, Path, RawQuery, Request, State};
use axum::http::Uri;
use axum::http::{HeaderMap, HeaderName, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::StreamExt;
use serde_json::json;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tower::Service;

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
    /// What has been used, by whom, from where.
    pub analytics: Arc<Analytics>,
    /// How this program replaces itself when an update is installed from the admin page.
    pub update: UpdateSettings,
    pub store: Store,
    pub up: Upstream,
    /// The whole tunnel’s bandwidth limit, shared by every stream of every password.
    limiter: Arc<Limiter>,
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

/// Who a request is from: the password and, when the app said so, the device.
pub struct Authed {
    pub entry: PasswordEntry,
    pub device: Option<String>,
}

impl AppState {
    pub fn new(store: Store, up: Upstream) -> anyhow::Result<Arc<AppState>> {
        Self::new_with(store, up, UpdateSettings::real())
    }

    /// As `new`, with the update settings chosen (tests point them at a scratch folder).
    pub fn new_with(store: Store, up: Upstream, update: UpdateSettings) -> anyhow::Result<Arc<AppState>> {
        let https = Https::load(store.dir());
        let analytics = Analytics::open(&store.dir().join("analytics.db"))?;
        let limiter = Arc::new(Limiter::new(store.tunnel_limit_mbps()));
        Ok(Arc::new(AppState { https, analytics, update, store, up, limiter, stats: Mutex::default(), failures: Mutex::default() }))
    }

    /// The bucket every stream draws from.
    pub fn limiter(&self) -> Arc<Limiter> {
        self.limiter.clone()
    }

    pub fn stat(&self, id: &str) -> Arc<Stat> {
        self.stats.lock().unwrap().entry(id.to_string()).or_insert_with(|| Arc::new(Stat { bytes: AtomicU64::new(0), active: AtomicU32::new(0) })).clone()
    }

    /// Changes the tunnel’s limit, for streams already running too.
    pub fn set_tunnel_limit(&self, limit: Option<f64>) -> anyhow::Result<()> {
        self.store.set_tunnel_limit_mbps(limit)?;
        self.limiter.set_mbps(limit);
        Ok(())
    }
    pub(crate) fn banned(&self, ip: IpAddr) -> bool {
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

    pub(crate) fn record_failure(&self, ip: IpAddr) {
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

    /// Writes down a call that was refused.
    fn refused(&self, pw: &str, device: Option<String>, ip: IpAddr, e: ApiError) -> ApiError {
        self.analytics.request(Logged { ts: now_ms(), pw: pw.to_string(), device, ip: ip.to_string(), kind: "denied", detail: Some(e.code.to_string()), status: e.status.as_u16(), bytes: 0, ms: 0 });
        e
    }

    /// The password behind a request (and its device), or the error to send back. Too many wrong guesses from
    /// one address are answered with 429 for ten minutes. A password with a device limit only works for devices
    /// that have a place on it.
    fn authenticate(&self, given: Option<&str>, ip: IpAddr, headers: &HeaderMap) -> Result<Authed, ApiError> {
        if self.banned(ip) {
            return Err(self.refused("-", None, ip, ApiError::new(StatusCode::TOO_MANY_REQUESTS, "too_many_attempts", "Too many wrong passwords. Try again in a few minutes.")));
        }
        let wrong = || ApiError::new(StatusCode::UNAUTHORIZED, "bad_password", "That password isn’t right.");
        let Some(given) = given.map(str::trim).filter(|g| !g.is_empty()) else { return Err(self.refused("-", None, ip, wrong())) };
        match self.store.find_by_password(given) {
            Some(entry) if entry.enabled => {
                let device = headers.get(device::HEADER).and_then(|v| v.to_str().ok()).and_then(device::parse_header);
                if let Some(max) = entry.max_devices {
                    match &device {
                        None => {
                            return Err(self.refused(&entry.id, None, ip, ApiError::new(StatusCode::FORBIDDEN, "device_required",
                                "This password only works on devices the tunnel can tell apart. Update Vela and try again.")));
                        }
                        Some(d) if !self.analytics.device_allowed(&entry.id, &d.id, max) => {
                            let places = if max == 1 { "1 device".to_string() } else { format!("{max} devices") };
                            return Err(self.refused(&entry.id, Some(d.id.clone()), ip, ApiError::new(StatusCode::FORBIDDEN, "device_limit",
                                format!("This password is already in use on {places}. Ask for a place to be freed."))));
                        }
                        _ => {}
                    }
                }
                if let Some(d) = &device {
                    self.analytics.device_seen(&entry.id, d);
                }
                Ok(Authed { device: device.map(|d| d.id), entry })
            }
            Some(entry) => Err(self.refused(&entry.id, None, ip, ApiError::new(StatusCode::FORBIDDEN, "password_disabled", "This password has been turned off."))),
            None => {
                self.record_failure(ip);
                Err(self.refused("-", None, ip, wrong()))
            }
        }
    }

    /// Writes down a call that was answered. `started` is when it came in.
    #[allow(clippy::too_many_arguments)]
    fn log(&self, who: &Authed, ip: IpAddr, kind: &'static str, detail: Option<String>, status: u16, bytes: u64, started: Instant) {
        let ms = started.elapsed().as_millis() as u64;
        self.analytics.request(Logged {
            ts: now_ms() - ms as i64, pw: who.entry.id.clone(), device: who.device.clone(), ip: ip.to_string(), kind, detail, status, bytes, ms,
        });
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
        .merge(crate::admin::routes(state.clone()))
        .with_state(state)
}

/// Every ten seconds: how many bytes each password sent and how many streams it had open. The bandwidth graphs
/// are drawn from these.
async fn sampler(state: Arc<AppState>) {
    let mut last: HashMap<String, u64> = HashMap::new();
    let mut tick = tokio::time::interval(Duration::from_secs(10));
    loop {
        tick.tick().await;
        for entry in state.store.list() {
            let stat = state.stat(&entry.id);
            let total = stat.bytes.load(Ordering::Relaxed);
            let delta = total.saturating_sub(last.insert(entry.id.clone(), total).unwrap_or(0));
            let streams = stat.active.load(Ordering::Relaxed);
            if delta > 0 || streams > 0 {
                state.analytics.sample(&entry.id, delta, streams);
            }
        }
    }
}

/// Serves the tunnel on one port. A connection that starts like a TLS handshake (its first byte is 0x16) is
/// HTTPS, anything else is plain HTTP. Once there is a certificate, plain HTTP is only answered to this PC and
/// the home network.
pub async fn serve(listener: tokio::net::TcpListener, state: Arc<AppState>) -> std::io::Result<()> {
    tokio::spawn(state.https.clone().renewals());
    tokio::spawn(sampler(state.clone()));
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
    let started = Instant::now();
    let who = s.authenticate(bearer(&headers), addr.ip(), &headers)?;
    let real_debrid = match s.store.rd_key() {
        None => json!({ "connected": false }),
        Some(key) => match s.up.rd_user(&key).await {
            Ok(u) => json!({ "connected": true, "username": u.username, "premium": u.kind.as_deref() == Some("premium"), "expiration": u.expiration }),
            Err(e) => json!({ "connected": true, "error": e.message }),
        },
    };
    s.log(&who, addr.ip(), "hello", None, 200, 0, started);
    Ok(Json(json!({
        "app": "vela-tunnel", "version": env!("CARGO_PKG_VERSION"),
        "nickname": who.entry.nickname, "capMbps": who.entry.cap_mbps, "allowDownloads": who.entry.allow_downloads,
        "realDebrid": real_debrid,
    })))
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer "))
}

/// The address a request was sent to: the `Host` header over HTTP/1.1, the `:authority` over HTTP/2 (which has no Host).
pub fn request_host(headers: &HeaderMap, uri: &Uri) -> String {
    headers.get(header::HOST).and_then(|v| v.to_str().ok()).map(str::to_string)
        .or_else(|| uri.authority().map(|a| a.to_string()))
        .unwrap_or_default()
}

/// The address the client used to reach the tunnel, for links that must lead back to it.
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

/// Writes down how a call to a handler turned out, whichever way it went.
fn finish(s: &AppState, who: &Authed, ip: IpAddr, kind: &'static str, detail: Option<String>, started: Instant, outcome: Result<(Response, u64), ApiError>) -> Result<Response, ApiError> {
    match outcome {
        Ok((response, bytes)) => {
            s.log(who, ip, kind, detail, response.status().as_u16(), bytes, started);
            Ok(response)
        }
        Err(e) => {
            s.log(who, ip, kind, detail, e.status.as_u16(), 0, started);
            Err(e)
        }
    }
}

/// Torrentio's list. The password is in the address, where the Real-Debrid key would be.
async fn streams(State(s): State<Arc<AppState>>, Extension(scheme): Extension<Scheme>, ConnectInfo(addr): ConnectInfo<SocketAddr>, headers: HeaderMap, uri: Uri, Path((config, kind, id)): Path<(String, String, String)>) -> Result<Response, ApiError> {
    let started = Instant::now();
    let config = parse_config(&config);
    let who = s.authenticate(config.password.as_deref(), addr.ip(), &headers)?;
    let title = id.strip_suffix(".json").unwrap_or(&id).to_string();
    let detail = Some(format!("{kind}/{title}"));
    let outcome = async {
        if id.strip_suffix(".json").is_none() {
            return Err(ApiError::new(StatusCode::NOT_FOUND, "not_found", "Not found."));
        }
        if !matches!(kind.as_str(), "movie" | "series") || !valid_title_id(&title) {
            return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_title", "That isn’t a title the tunnel can look up."));
        }
        // A list that includes files Real-Debrid doesn't have yet is for starting downloads.
        if config.downloads && !who.entry.allow_downloads {
            return Err(downloads_refused());
        }
        let key = s.rd_key()?;
        let password = config.password.clone().unwrap_or_default();
        let body = s.up.streams(&config.options, &kind, &title, &key, &public_base(&headers, &uri, scheme)?, &password).await?;
        let length = body.len() as u64;
        Ok(([(header::CONTENT_TYPE, "application/json")], body).into_response()).map(|r| (r, length))
    }.await;
    finish(&s, &who, addr.ip(), "list", detail, started, outcome)
}

/// A list entry's link. Answers like Torrentio does: a redirect to the file, which here is on the tunnel.
async fn resolve(State(s): State<Arc<AppState>>, Extension(scheme): Extension<Scheme>, ConnectInfo(addr): ConnectInfo<SocketAddr>, headers: HeaderMap, uri: Uri) -> Result<Response, ApiError> {
    let started = Instant::now();
    // The raw path, so a file name's own %20 and the like reach Torrentio as they came.
    let raw = uri.path().strip_prefix("/resolve/realdebrid/").unwrap_or("");
    let (password, rest) = raw.split_once('/').unwrap_or((raw, ""));
    let who = s.authenticate(Some(&percent_decode(password)), addr.ip(), &headers)?;
    let detail = rest.rsplit('/').next().map(percent_decode).filter(|d| !d.is_empty());
    let outcome = async {
        let key = s.rd_key()?;
        let location = match s.up.resolve(rest, &key).await? {
            Resolved::Placeholder(location) => location,
            Resolved::File { url, filename } => {
                let token = token::sign(&s.store.media_secret(), &Claims { p: who.entry.id.clone(), u: url, exp: now() + MEDIA_LINK_SECS, d: who.device.clone() });
                format!("{}/m/{token}/{filename}", public_base(&headers, &uri, scheme)?)
            }
        };
        Ok((Response::builder().status(StatusCode::FOUND).header(header::LOCATION, location).body(Body::empty()).expect("response"), 0))
    }.await;
    finish(&s, &who, addr.ip(), "resolve", detail, started, outcome)
}

/// Real-Debrid's API, for the few calls Vela makes. The password is the Bearer token.
async fn real_debrid(State(s): State<Arc<AppState>>, ConnectInfo(addr): ConnectInfo<SocketAddr>, method: Method, headers: HeaderMap, Path(path): Path<String>, RawQuery(query): RawQuery, body: Bytes) -> Result<Response, ApiError> {
    let started = Instant::now();
    let who = s.authenticate(bearer(&headers), addr.ip(), &headers)?;
    let detail = Some(format!("{method} {path}"));
    let outcome = async {
        match rd_allowed(&method, &path) {
            None => return Err(ApiError::new(StatusCode::FORBIDDEN, "not_allowed", "The tunnel doesn’t pass that Real-Debrid call.")),
            Some(Needs::Downloads) if !who.entry.allow_downloads => return Err(downloads_refused()),
            Some(_) => {}
        }
        let key = s.rd_key()?;
        let (status, content_type, bytes) = s.up.rd_forward(&key, &method, &path, query.as_deref(), body, headers.get(header::CONTENT_TYPE).cloned()).await?;
        let length = bytes.len() as u64;
        let mut res = Response::builder().status(status);
        if let Some(ct) = content_type {
            res = res.header(header::CONTENT_TYPE, ct);
        }
        Ok((res.body(Body::from(bytes)).expect("response"), length))
    }.await;
    finish(&s, &who, addr.ip(), "rd", detail, started, outcome)
}

/// Counts a stream while it is open, and writes it down when it ends (how much it sent and for how long).
struct OpenStream {
    stat: Arc<Stat>,
    analytics: Arc<Analytics>,
    pw: String,
    device: Option<String>,
    ip: String,
    detail: String,
    status: u16,
    started: Instant,
    started_at: i64,
    bytes: AtomicU64,
    /// How long Real-Debrid took to start answering this request.
    first_byte_ms: u64,
    /// Time spent waiting for Real-Debrid's next chunk, and for the client to take the previous one. Together with
    /// the first answer they say where a slow stream loses its time.
    upstream_wait_ms: AtomicU64,
    client_wait_ms: AtomicU64,
    /// When the last chunk was handed to the client, in milliseconds since `started`.
    last_yield_ms: AtomicU64,
}

impl Drop for OpenStream {
    fn drop(&mut self) {
        self.stat.active.fetch_sub(1, Ordering::Relaxed);
        let seconds = |ms: u64| ms as f64 / 1000.0;
        // The admin page's "Latest activity" shows this, so a slow start can be told apart: Real-Debrid slow to answer,
        // Real-Debrid slow to send, or the client slow to take what was sent.
        let detail = format!(
            "{} · Real-Debrid answered in {} ms, waited {:.1}s on Real-Debrid and {:.1}s on the client",
            self.detail, self.first_byte_ms, seconds(self.upstream_wait_ms.load(Ordering::Relaxed)), seconds(self.client_wait_ms.load(Ordering::Relaxed)),
        );
        self.analytics.request(Logged {
            ts: self.started_at, pw: self.pw.clone(), device: self.device.take(), ip: self.ip.clone(), kind: "media",
            detail: Some(detail), status: self.status, bytes: self.bytes.load(Ordering::Relaxed), ms: self.started.elapsed().as_millis() as u64,
        });
    }
}

async fn media(State(s): State<Arc<AppState>>, ConnectInfo(addr): ConnectInfo<SocketAddr>, Path((token, name)): Path<(String, String)>, method: Method, headers: HeaderMap) -> Result<Response, ApiError> {
    match open_media(&s, addr.ip(), &token, name, &method, &headers).await {
        Ok(response) => Ok(response),
        Err((pw, device, e)) => Err(s.refused(&pw, device, addr.ip(), e)),
    }
}

type Refusal = (String, Option<String>, ApiError);

async fn open_media(s: &Arc<AppState>, ip: IpAddr, token: &str, name: String, method: &Method, headers: &HeaderMap) -> Result<Response, Refusal> {
    let started = Instant::now();
    let started_at = now_ms();
    let claims = token::verify(&s.store.media_secret(), token, now())
        .ok_or_else(|| ("-".to_string(), None, ApiError::new(StatusCode::GONE, "link_expired", "This stream link has expired. Open the title again.")))?;
    let device = claims.d.clone();
    let fail = |e: ApiError| (claims.p.clone(), device.clone(), e);
    let entry = s.store.get(&claims.p).filter(|e| e.enabled)
        .ok_or_else(|| fail(ApiError::new(StatusCode::FORBIDDEN, "password_disabled", "This password has been turned off.")))?;
    let head = *method == Method::HEAD;
    let upstream = s.up.open_media(&claims.u, head, headers).await.map_err(|e| fail(e.into()))?;
    let answered_in = started.elapsed();
    let status = upstream.status();
    if status == StatusCode::NOT_FOUND || status == StatusCode::GONE {
        return Err(fail(ApiError::new(StatusCode::GONE, "link_expired", "Real-Debrid no longer has this link. Open the title again.")));
    }
    if !status.is_success() && status != StatusCode::RANGE_NOT_SATISFIABLE {
        return Err(fail(ApiError::new(StatusCode::BAD_GATEWAY, "media_error", format!("Real-Debrid returned HTTP {}.", status.as_u16()))));
    }

    let mut builder = Response::builder().status(status);
    for header_name in [header::CONTENT_TYPE, header::CONTENT_LENGTH, header::CONTENT_RANGE, header::ACCEPT_RANGES, header::ETAG, header::LAST_MODIFIED] {
        if let Some(v) = upstream.headers().get(&header_name) {
            builder = builder.header(header_name, v);
        }
    }
    builder = builder.header(HeaderName::from_static("x-content-type-options"), "nosniff");
    // The link itself is the credential (no cookies), so a page's player may read it.
    builder = builder.header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*").header(header::ACCESS_CONTROL_EXPOSE_HEADERS, "content-length, content-range, accept-ranges");
    if head || status == StatusCode::RANGE_NOT_SATISFIABLE {
        s.analytics.request(Logged { ts: started_at, pw: entry.id.clone(), device, ip: ip.to_string(), kind: "media", detail: Some(name), status: status.as_u16(), bytes: 0, ms: started.elapsed().as_millis() as u64 });
        return Ok(builder.body(Body::empty()).expect("response"));
    }

    let limiter = s.limiter();
    let stat = s.stat(&entry.id);
    stat.active.fetch_add(1, Ordering::Relaxed);
    let guard = OpenStream {
        stat: stat.clone(), analytics: s.analytics.clone(), pw: entry.id.clone(), device, ip: ip.to_string(), detail: name,
        status: status.as_u16(), started, started_at, bytes: AtomicU64::new(0),
        first_byte_ms: answered_in.as_millis() as u64, upstream_wait_ms: AtomicU64::new(0), client_wait_ms: AtomicU64::new(0), last_yield_ms: AtomicU64::new(0),
    };
    let state = s.clone();
    let id = entry.id.clone();
    let stream = futures_util::stream::unfold((Box::pin(upstream.bytes_stream()), guard), move |(mut chunks, guard)| {
        let (limiter, stat, state, id) = (limiter.clone(), stat.clone(), state.clone(), id.clone());
        async move {
            // Time since the last chunk went out is the client taking it (the body is only polled when it can write).
            let since_start = guard.started.elapsed().as_millis() as u64;
            let last = guard.last_yield_ms.load(Ordering::Relaxed);
            if last > 0 {
                guard.client_wait_ms.fetch_add(since_start.saturating_sub(last), Ordering::Relaxed);
            }
            let asked = Instant::now();
            let chunk = chunks.next().await?;
            guard.upstream_wait_ms.fetch_add(asked.elapsed().as_millis() as u64, Ordering::Relaxed);
            // A password turned off or deleted mid-stream ends its streams at the next chunk.
            if state.store.get(&id).is_none_or(|e| !e.enabled) {
                return None;
            }
            if let Ok(bytes) = &chunk {
                limiter.take(bytes.len()).await;
                stat.bytes.fetch_add(bytes.len() as u64, Ordering::Relaxed);
                guard.bytes.fetch_add(bytes.len() as u64, Ordering::Relaxed);
            }
            guard.last_yield_ms.store((guard.started.elapsed().as_millis() as u64).max(1), Ordering::Relaxed);
            Some((chunk, (chunks, guard)))
        }
    });
    Ok(builder.body(Body::from_stream(stream)).expect("response"))
}
