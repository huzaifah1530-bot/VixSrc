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
/// How long a download link works. A download that is paused or interrupted for longer resolves the file again.
const DOWNLOAD_LINK_SECS: u64 = 7 * 24 * 3600;
/// Real-Debrid sending nothing for this long, while the tunnel waits for the next chunk, ends the stream. (Time the
/// client spends not reading, such as a paused player, doesn't count.)
const UPSTREAM_STALL: Duration = Duration::from_secs(30);
const MAX_FAILURES: u32 = 10;
const FAILURE_WINDOW: Duration = Duration::from_secs(10 * 60);

pub struct Stat {
    pub bytes: AtomicU64,
    /// Streams open now (anything being played).
    pub active: AtomicU32,
    /// Downloads open now (files being saved on a device).
    pub downloads: AtomicU32,
}

/// A video stream that is open right now, for the admin page's "Streaming now" list.
pub struct LiveStream {
    pub id: u64,
    pub pw: String,
    pub device: Option<String>,
    /// The device's own name or model, when it has told the tunnel.
    pub device_label: Option<String>,
    pub ip: String,
    pub file: String,
    pub started_at: i64,
    pub started: Instant,
    pub bytes: AtomicU64,
    /// How long Real-Debrid took to start answering.
    pub first_byte_ms: u64,
    /// Time spent waiting for Real-Debrid's next chunk, and for the client to take the previous one.
    pub upstream_wait_ms: AtomicU64,
    pub client_wait_ms: AtomicU64,
    /// When the last chunk went to the client, in milliseconds since `started`.
    pub last_yield_ms: AtomicU64,
    /// Bytes sent in the last full second (set by the sampler).
    pub rate: AtomicU64,
    prev_bytes: AtomicU64,
    /// The client's `Range` and Real-Debrid's `Content-Range`.
    pub range: Option<String>,
    pub content_range: Option<String>,
    /// What the client says the stream is for (`X-Vela-Purpose`).
    pub purpose: Option<String>,
    /// A download (its link says so), not a stream.
    pub download: bool,
    /// The body's length as Real-Debrid announced it. A stream that sent this much is complete even though the
    /// server stops reading the body there without asking for its end.
    expected: Option<u64>,
    /// Who ended the stream and why, once someone has. A stream dropped with nothing set here was closed by the client.
    end: Mutex<Option<(&'static str, String)>>,
}

impl LiveStream {
    fn ended(&self, by: &'static str, reason: impl Into<String>) {
        let mut end = self.end.lock().unwrap();
        if end.is_none() {
            *end = Some((by, reason.into()));
        }
    }
}

/// A short, printable copy of a header the client sent, for the log.
fn header_text(headers: &HeaderMap, name: &str, max: usize) -> Option<String> {
    let v = headers.get(name)?.to_str().ok()?;
    let clean: String = v.chars().filter(|c| c.is_ascii_graphic() || *c == ' ').take(max).collect();
    let clean = clean.trim().to_string();
    (!clean.is_empty()).then_some(clean)
}

/// The last second of traffic, which the admin page shows as the current speed.
#[derive(Clone, Default)]
pub struct Moment {
    pub ts: i64,
    pub bytes: u64,
    pub streams: u32,
    pub downloads: u32,
    /// Bytes, open streams and open downloads for each password that did anything in that second.
    pub by_pw: Vec<(String, u64, u32, u32)>,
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
    /// The video streams open right now.
    live: Mutex<HashMap<u64, Arc<LiveStream>>>,
    next_stream: AtomicU64,
    /// The last second of traffic.
    moment: Mutex<Moment>,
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
        Ok(Arc::new(AppState {
            https, analytics, update, store, up, limiter, stats: Mutex::default(), failures: Mutex::default(),
            live: Mutex::default(), next_stream: AtomicU64::new(1), moment: Mutex::default(),
        }))
    }
    /// The streams open right now, newest first.
    pub fn live_streams(&self) -> Vec<Arc<LiveStream>> {
        let mut all: Vec<Arc<LiveStream>> = self.live.lock().unwrap().values().cloned().collect();
        all.sort_by(|a, b| b.started_at.cmp(&a.started_at).then(b.id.cmp(&a.id)));
        all
    }
    /// The last second of traffic.
    pub fn moment(&self) -> Moment {
        self.moment.lock().unwrap().clone()
    }

    /// The bucket every stream draws from.
    pub fn limiter(&self) -> Arc<Limiter> {
        self.limiter.clone()
    }

    pub fn stat(&self, id: &str) -> Arc<Stat> {
        self.stats.lock().unwrap().entry(id.to_string())
            .or_insert_with(|| Arc::new(Stat { bytes: AtomicU64::new(0), active: AtomicU32::new(0), downloads: AtomicU32::new(0) })).clone()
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
        self.analytics.request(Logged { ts: now_ms(), pw: pw.to_string(), device, ip: ip.to_string(), kind: "denied", detail: Some(e.code.to_string()), status: e.status.as_u16(), ..Default::default() });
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
            ts: now_ms() - ms as i64, pw: who.entry.id.clone(), device: who.device.clone(), ip: ip.to_string(), kind, detail, status, bytes, ms, ..Default::default()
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

/// Every second: how many bytes each password sent and how many streams it had open (only when something was going
/// on). The bandwidth graphs are drawn from these, and so is the speed the admin page shows right now.
async fn sampler(state: Arc<AppState>) {
    let mut last: HashMap<String, u64> = HashMap::new();
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        // One time for the whole second, so what the passwords sent adds up.
        let ts = now_ms() / 1000 * 1000;
        let mut moment = Moment { ts, ..Default::default() };
        for entry in state.store.list() {
            let stat = state.stat(&entry.id);
            let total = stat.bytes.load(Ordering::Relaxed);
            let delta = total.saturating_sub(last.insert(entry.id.clone(), total).unwrap_or(0));
            let streams = stat.active.load(Ordering::Relaxed);
            let downloads = stat.downloads.load(Ordering::Relaxed);
            if delta > 0 || streams > 0 || downloads > 0 {
                state.analytics.sample_at(ts, &entry.id, delta, streams);
                moment.bytes += delta;
                moment.streams += streams;
                moment.downloads += downloads;
                moment.by_pw.push((entry.id.clone(), delta, streams, downloads));
            }
        }
        // Each open stream's own speed over the last second.
        for stream in state.live_streams() {
            let now = stream.bytes.load(Ordering::Relaxed);
            let before = stream.prev_bytes.swap(now, Ordering::Relaxed);
            stream.rate.store(now.saturating_sub(before), Ordering::Relaxed);
        }
        *state.moment.lock().unwrap() = moment;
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
        // This tunnel hands out download links (`/resolve/...?dl=1`) for saving files on a device.
        "offlineDownloads": true,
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
    ApiError::new(StatusCode::FORBIDDEN, "downloads_not_allowed", "This password can’t download.")
}

/// The answer to the calls older Vela versions made to download to the Real-Debrid account. Those versions show a
/// tunnel's error message as it is.
fn downloads_moved() -> ApiError {
    ApiError::new(StatusCode::GONE, "downloads_moved", "Downloads now save to your device. Update Vela to download.")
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
        // A list that includes files Real-Debrid doesn't have yet was how older versions started a download on
        // the Real-Debrid account.
        if config.downloads {
            return Err(downloads_moved());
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
    // `?dl=1`: the file is to be saved on the device, not played.
    let download = uri.query().is_some_and(|q| q.split('&').any(|p| p == "dl=1"));
    let outcome = async {
        if download && !who.entry.allow_downloads {
            return Err(downloads_refused());
        }
        let key = s.rd_key()?;
        let location = match s.up.resolve(rest, &key).await? {
            Resolved::Placeholder(location) => location,
            Resolved::File { url, filename } => {
                let (life, k) = if download { (DOWNLOAD_LINK_SECS, Some(token::DOWNLOAD.to_string())) } else { (MEDIA_LINK_SECS, None) };
                let token = token::sign(&s.store.media_secret(), &Claims { p: who.entry.id.clone(), u: url, exp: now() + life, d: who.device.clone(), k });
                format!("{}/m/{token}/{filename}", public_base(&headers, &uri, scheme)?)
            }
        };
        Ok((Response::builder().status(StatusCode::FOUND).header(header::LOCATION, location).body(Body::empty()).expect("response"), 0))
    }.await;
    finish(&s, &who, addr.ip(), if download { "download-link" } else { "resolve" }, detail, started, outcome)
}

/// Real-Debrid's API, for the few calls Vela makes. The password is the Bearer token.
async fn real_debrid(State(s): State<Arc<AppState>>, ConnectInfo(addr): ConnectInfo<SocketAddr>, method: Method, headers: HeaderMap, Path(path): Path<String>, RawQuery(query): RawQuery, body: Bytes) -> Result<Response, ApiError> {
    let started = Instant::now();
    let who = s.authenticate(bearer(&headers), addr.ip(), &headers)?;
    let detail = Some(format!("{method} {path}"));
    let outcome = async {
        match rd_allowed(&method, &path) {
            None => return Err(ApiError::new(StatusCode::FORBIDDEN, "not_allowed", "The tunnel doesn’t pass that Real-Debrid call.")),
            Some(Needs::Moved) => return Err(downloads_moved()),
            Some(Needs::Anyone) => {}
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

/// Counts a stream while it is open, lists it for the admin page, and writes it down when it ends (how much it sent,
/// for how long, and where it lost time).
struct OpenStream {
    stat: Arc<Stat>,
    state: Arc<AppState>,
    live: Arc<LiveStream>,
    status: u16,
}

impl Drop for OpenStream {
    fn drop(&mut self) {
        (if self.live.download { &self.stat.downloads } else { &self.stat.active }).fetch_sub(1, Ordering::Relaxed);
        self.state.live.lock().unwrap().remove(&self.live.id);
        let l = &self.live;
        let sent = l.bytes.load(Ordering::Relaxed);
        let (closed_by, close_reason) = l.end.lock().unwrap().take().unwrap_or_else(|| match l.expected {
            Some(n) if sent >= n => ("complete", "every byte asked for was sent".to_string()),
            Some(n) => ("client", format!("connection closed after {sent} of {n} bytes")),
            None => ("client", "connection closed".to_string()),
        });
        self.state.analytics.request(Logged {
            ts: l.started_at, pw: l.pw.clone(), device: l.device.clone(), ip: l.ip.clone(), kind: if l.download { "download" } else { "media" },
            detail: Some(l.file.clone()), status: self.status, bytes: l.bytes.load(Ordering::Relaxed), ms: l.started.elapsed().as_millis() as u64,
            first_byte_ms: l.first_byte_ms, up_wait_ms: l.upstream_wait_ms.load(Ordering::Relaxed), client_wait_ms: l.client_wait_ms.load(Ordering::Relaxed),
            range: l.range.clone(), content_range: l.content_range.clone(), req_id: l.id, purpose: l.purpose.clone(),
            closed_by: Some(closed_by), close_reason: Some(close_reason),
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
    let download = claims.is_download();
    if download && !entry.allow_downloads {
        return Err(fail(downloads_refused()));
    }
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
    let range = header_text(headers, "range", 100);
    let content_range = header_text(upstream.headers(), "content-range", 100);
    let purpose = header_text(headers, "x-vela-purpose", 160);
    let kind = if download { "download" } else { "media" };
    if head || status == StatusCode::RANGE_NOT_SATISFIABLE {
        s.analytics.request(Logged {
            ts: started_at, pw: entry.id.clone(), device, ip: ip.to_string(), kind, detail: Some(name), status: status.as_u16(),
            ms: started.elapsed().as_millis() as u64, first_byte_ms: answered_in.as_millis() as u64,
            range, content_range, purpose, closed_by: Some("complete"), close_reason: Some(if head { "HEAD" } else { "range not satisfiable" }.into()),
            ..Default::default()
        });
        return Ok(builder.body(Body::empty()).expect("response"));
    }

    let limiter = s.limiter();
    // A download draws from its own share of what streams leave; a stream from the streams' bucket.
    let lane = download.then(|| Arc::new(limiter.download(&entry.id)));
    let stat = s.stat(&entry.id);
    (if download { &stat.downloads } else { &stat.active }).fetch_add(1, Ordering::Relaxed);
    let device_label = device.as_deref().and_then(|d| s.analytics.device_label(&entry.id, d));
    let live = Arc::new(LiveStream {
        id: s.next_stream.fetch_add(1, Ordering::Relaxed), pw: entry.id.clone(), device, device_label, ip: ip.to_string(), file: name,
        started_at, started, bytes: AtomicU64::new(0), first_byte_ms: answered_in.as_millis() as u64,
        upstream_wait_ms: AtomicU64::new(0), client_wait_ms: AtomicU64::new(0), last_yield_ms: AtomicU64::new(0),
        rate: AtomicU64::new(0), prev_bytes: AtomicU64::new(0),
        range, content_range, purpose, download, end: Mutex::new(None),
        expected: upstream.content_length(),
    });
    s.live.lock().unwrap().insert(live.id, live.clone());
    let guard = OpenStream { stat: stat.clone(), state: s.clone(), live, status: status.as_u16() };
    let state = s.clone();
    let id = entry.id.clone();
    let stream = futures_util::stream::unfold((Box::pin(upstream.bytes_stream()), guard), move |(mut chunks, guard)| {
        let (limiter, lane, stat, state, id) = (limiter.clone(), lane.clone(), stat.clone(), state.clone(), id.clone());
        async move {
            let live = guard.live.clone();
            // Time since the last chunk went out is the client taking it (the body is only polled when it can write).
            let since_start = live.started.elapsed().as_millis() as u64;
            let last = live.last_yield_ms.load(Ordering::Relaxed);
            if last > 0 {
                live.client_wait_ms.fetch_add(since_start.saturating_sub(last), Ordering::Relaxed);
            }
            let asked = Instant::now();
            let chunk = match tokio::time::timeout(UPSTREAM_STALL, chunks.next()).await {
                Ok(Some(chunk)) => chunk,
                Ok(None) => {
                    live.ended("complete", "Real-Debrid sent everything asked for");
                    return None;
                }
                Err(_) => {
                    live.ended("upstream", format!("Real-Debrid sent nothing for {} s", UPSTREAM_STALL.as_secs()));
                    return None;
                }
            };
            live.upstream_wait_ms.fetch_add(asked.elapsed().as_millis() as u64, Ordering::Relaxed);
            // A password turned off or deleted mid-stream ends its streams at the next chunk, and one that may no
            // longer download ends its downloads.
            match state.store.get(&id) {
                Some(e) if !e.enabled => {
                    live.ended("tunnel", "password turned off");
                    return None;
                }
                Some(e) if live.download && !e.allow_downloads => {
                    live.ended("tunnel", "downloads turned off for this password");
                    return None;
                }
                None => {
                    live.ended("tunnel", "password deleted");
                    return None;
                }
                Some(_) => {}
            }
            match &chunk {
                Ok(bytes) => {
                    match &lane {
                        Some(lane) => lane.take(bytes.len()).await,
                        None => limiter.take(bytes.len()).await,
                    }
                    stat.bytes.fetch_add(bytes.len() as u64, Ordering::Relaxed);
                    live.bytes.fetch_add(bytes.len() as u64, Ordering::Relaxed);
                }
                Err(e) => live.ended("upstream", format!("Real-Debrid read failed: {e}")),
            }
            live.last_yield_ms.store((live.started.elapsed().as_millis() as u64).max(1), Ordering::Relaxed);
            Some((chunk, (chunks, guard)))
        }
    });
    Ok(builder.body(Body::from_stream(stream)).expect("response"))
}
