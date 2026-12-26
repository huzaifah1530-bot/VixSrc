//! Managing the tunnel: passwords, caps, the Real-Debrid key, HTTPS, and everything the tunnel has seen.
//! The page is at `/admin` on the same port as everything else.
//!
//! Who may use it:
//!   - A program on this PC (a loopback connection) may use the calls if it sends `X-Vela-Admin: 1`. That is
//!     how the command line works, and how the page works when opened on this PC. A web page elsewhere on this
//!     PC can't add that header without a permission check the tunnel never grants.
//!   - Another device on the home network needs the admin password: the page asks for it, then keeps a session
//!     in a cookie (HttpOnly, same-site, and Secure over HTTPS).
//!   - Anyone else is refused, unless "allow from anywhere" is on, which only works over HTTPS.
//!   - The `Host` must be an IP address, `localhost`, a one-word name or the tunnel's own HTTPS name, which
//!     stops a web page from reaching the admin page through a name it controls (DNS rebinding).

use crate::analytics::{LogFilter, Span};
use crate::config::{PasswordEntry, now};
use crate::server::{ApiError, AppState, Scheme, request_host};
use crate::update;
use crate::tls::is_private;
use crate::token::{self, Claims};
use axum::body::Bytes;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::Ordering;

const SESSION_SECS: u64 = 12 * 3600;
const COOKIE: &str = "vela_admin";

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let api = Router::new()
        .route("/admin/state", get(state_json))
        .route("/admin/stats", get(stats))
        .route("/admin/stats/{id}", get(stats_for))
        .route("/admin/recent", get(recent))
        .route("/admin/live", get(live))
        .route("/admin/series", get(series))
        .route("/admin/insights", get(insights))
        .route("/admin/log", get(log))
        .route("/admin/passwords", post(add_password))
        .route("/admin/passwords/{id}", patch(update_password).delete(remove_password))
        .route("/admin/passwords/{id}/reset", post(reset_password))
        .route("/admin/devices/{id}/{device}", delete(forget_device))
        .route("/admin/realdebrid", put(set_key).delete(clear_key))
        .route("/admin/https", put(set_https).delete(clear_https))
        .route("/admin/password", put(set_admin_password))
        .route("/admin/remote", put(set_remote))
        .route("/admin/limit", put(set_limit))
        .route("/admin/update", post(install_update).layer(DefaultBodyLimit::max(update::MAX_BYTES)))
        .route("/admin/update/rollback", post(roll_back))
        .layer(middleware::from_fn_with_state(state.clone(), guard));
    let open = Router::new()
        .route("/admin", get(page))
        .route("/admin/", get(page))
        .route("/admin/login", post(login))
        .layer(middleware::from_fn_with_state(state, gate_only));
    open.merge(api)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Place {
    /// A program on this PC.
    Local,
    /// Another device on the home network.
    Home,
    /// Anywhere else (only when switched on, and only over HTTPS).
    Remote,
}

fn refuse(message: &str) -> ApiError {
    ApiError::new(StatusCode::FORBIDDEN, "admin_unavailable", message)
}

/// The part of the host that names the machine: no port, no brackets.
fn host_name(host: &str) -> String {
    let name = if let Some(rest) = host.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host.rsplit_once(':').map_or(host, |(h, _)| h)
    };
    name.to_ascii_lowercase()
}

fn host_ok(https_name: Option<&str>, host: &str) -> bool {
    let name = host_name(host);
    if name.is_empty() {
        return false;
    }
    name == "localhost" || name.parse::<IpAddr>().is_ok() || !name.contains('.') || https_name.is_some_and(|d| d == name)
}

/// Where a request comes from, or why it may not use the admin page at all.
fn place(state: &AppState, peer: IpAddr, request: &Request) -> Result<Place, ApiError> {
    if !host_ok(state.https.domain().as_deref(), &request_host(request.headers(), request.uri())) {
        return Err(refuse("Open the admin page with this PC’s address (an IP address, or the HTTPS name once that is set up)."));
    }
    let peer = peer.to_canonical();
    if peer.is_loopback() {
        return Ok(Place::Local);
    }
    if is_private(peer) {
        return Ok(Place::Home);
    }
    if !state.store.admin_remote() {
        return Err(refuse("The admin page only answers on the PC that runs the tunnel and on the home network."));
    }
    if request.extensions().get::<Scheme>().copied() != Some(Scheme::Https) || !state.https.enabled() {
        return Err(refuse("From outside the home network the admin page needs https://."));
    }
    Ok(Place::Remote)
}

async fn gate_only(State(s): State<Arc<AppState>>, ConnectInfo(addr): ConnectInfo<SocketAddr>, request: Request, next: Next) -> Result<Response, ApiError> {
    place(&s, addr.ip(), &request)?;
    Ok(next.run(request).await)
}

fn session_cookie(headers: &HeaderMap) -> Option<String> {
    let all = headers.get(header::COOKIE)?.to_str().ok()?;
    all.split(';').filter_map(|c| c.trim().strip_prefix(&format!("{COOKIE}="))).map(str::to_string).next()
}

fn session_ok(state: &AppState, headers: &HeaderMap) -> bool {
    state.store.admin_password_set()
        && session_cookie(headers)
            .and_then(|t| token::verify(&state.store.media_secret(), &t, now()))
            .is_some_and(|c| c.p == "admin" && c.u == format!("s:{}", state.store.admin_fingerprint()))
}

async fn guard(State(s): State<Arc<AppState>>, ConnectInfo(addr): ConnectInfo<SocketAddr>, request: Request, next: Next) -> Result<Response, ApiError> {
    let place = place(&s, addr.ip(), &request)?;
    if request.headers().get("x-vela-admin").and_then(|v| v.to_str().ok()) != Some("1") {
        return Err(refuse("Passwords are managed from the admin page."));
    }
    if place != Place::Local && !session_ok(&s, request.headers()) {
        let message = if s.store.admin_password_set() { "Sign in to the admin page." } else { "No admin password is set yet. Set one on the PC that runs the tunnel: vela-tunnel admin password" };
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "login_required", message));
    }
    Ok(next.run(request).await)
}

/// The page. Everything in it that comes from the tunnel's data is put in as text, never as markup.
async fn page() -> Response {
    let mut res = Html(include_str!("admin.html")).into_response();
    let h = res.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"));
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    res
}

#[derive(Deserialize)]
struct LoginBody {
    password: String,
}

async fn login(State(s): State<Arc<AppState>>, Extension(scheme): Extension<Scheme>, ConnectInfo(addr): ConnectInfo<SocketAddr>, Json(body): Json<LoginBody>) -> Result<Response, ApiError> {
    let ip = addr.ip();
    if s.banned(ip) {
        return Err(ApiError::new(StatusCode::TOO_MANY_REQUESTS, "too_many_attempts", "Too many wrong passwords. Try again in a few minutes."));
    }
    if !s.store.check_admin_password(body.password.trim()) {
        s.record_failure(ip);
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "bad_password", "That isn’t the admin password."));
    }
    let token = token::sign(&s.store.media_secret(), &Claims { p: "admin".into(), u: format!("s:{}", s.store.admin_fingerprint()), exp: now() + SESSION_SECS, d: None, k: None });
    let secure = if scheme == Scheme::Https { "; Secure" } else { "" };
    let cookie = format!("{COOKIE}={token}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age={SESSION_SECS}{secure}");
    let mut res = Json(json!({ "ok": true })).into_response();
    res.headers_mut().insert(header::SET_COOKIE, HeaderValue::from_str(&cookie).expect("cookie"));
    Ok(res)
}

fn bad(e: anyhow::Error) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, "bad_request", e.to_string())
}

fn describe(s: &AppState, entry: &PasswordEntry) -> Value {
    let stat = s.stat(&entry.id);
    let mut v = entry.public();
    v["activeStreams"] = json!(stat.active.load(Ordering::Relaxed));
    v["activeDownloads"] = json!(stat.downloads.load(Ordering::Relaxed));
    v["bytesSent"] = json!(stat.bytes.load(Ordering::Relaxed));
    v
}

async fn state_json(State(s): State<Arc<AppState>>) -> Json<Value> {
    let passwords: Vec<Value> = s.store.list().iter().map(|p| describe(&s, p)).collect();
    Json(json!({
        "port": crate::server::PORT, "version": env!("CARGO_PKG_VERSION"), "now": crate::analytics::now_ms(),
        "realDebridKeySaved": s.store.rd_key().is_some(), "https": s.https.status_json(),
        "adminPasswordSet": s.store.admin_password_set(), "adminRemote": s.store.admin_remote(), "passwords": passwords,
        "tunnelLimitMbps": s.store.tunnel_limit_mbps(),
        "update": { "rollbackAvailable": s.update.rollback_available(), "canRestart": s.update.restart },
    }))
}

#[derive(Deserialize)]
struct RangeQuery {
    range: Option<String>,
    pw: Option<String>,
    limit: Option<usize>,
}

async fn stats(State(s): State<Arc<AppState>>, Query(q): Query<RangeQuery>) -> Result<Json<Value>, ApiError> {
    let span = Span::parse(q.range.as_deref().unwrap_or("24h"));
    let analytics = s.analytics.clone();
    let value = tokio::task::spawn_blocking(move || analytics.overview(span)).await.map_err(|e| bad(e.into()))?;
    Ok(Json(value))
}

async fn stats_for(State(s): State<Arc<AppState>>, Path(id): Path<String>, Query(q): Query<RangeQuery>) -> Result<Json<Value>, ApiError> {
    let entry = s.store.get(&id).ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "not_found", "No such password."))?;
    let span = Span::parse(q.range.as_deref().unwrap_or("24h"));
    let analytics = s.analytics.clone();
    let key = id.clone();
    let mut value = tokio::task::spawn_blocking(move || analytics.password(span, &key)).await.map_err(|e| bad(e.into()))?;
    value["password"] = describe(&s, &entry);
    Ok(Json(value))
}

async fn recent(State(s): State<Arc<AppState>>, Query(q): Query<RangeQuery>) -> Result<Json<Value>, ApiError> {
    let analytics = s.analytics.clone();
    let value = tokio::task::spawn_blocking(move || analytics.recent(q.pw.as_deref(), q.limit.unwrap_or(100))).await.map_err(|e| bad(e.into()))?;
    Ok(Json(value))
}

/// What is happening right now: the last second of traffic (in total and for each password) and every video stream
/// that is open, with its own speed. The page asks for this every second.
async fn live(State(s): State<Arc<AppState>>) -> Json<Value> {
    let moment = s.moment();
    let mbps = |bytes: u64| bytes as f64 * 8.0 / 1e6;
    // A second that is more than a few old means the sampler hasn't run (the tunnel just started).
    let fresh = crate::analytics::now_ms() - moment.ts < 4000;
    let by_pw: Map<String, Value> = if fresh {
        moment.by_pw.iter().map(|(id, bytes, streams, downloads)| (id.clone(), json!({ "mbps": mbps(*bytes), "streams": streams, "downloads": downloads }))).collect()
    } else {
        Map::new()
    };
    let open = s.live_streams();
    let downloads = open.iter().filter(|l| l.download).count();
    let streams: Vec<Value> = open.iter().map(|l| json!({
        "id": l.id, "pw": l.pw, "device": l.device, "deviceLabel": l.device_label, "ip": l.ip, "file": l.file,
        "startedAt": l.started_at, "bytes": l.bytes.load(Ordering::Relaxed), "mbps": mbps(l.rate.load(Ordering::Relaxed)),
        "firstByteMs": l.first_byte_ms, "upWaitMs": l.upstream_wait_ms.load(Ordering::Relaxed), "clientWaitMs": l.client_wait_ms.load(Ordering::Relaxed),
        "range": l.range, "purpose": l.purpose, "download": l.download,
    })).collect();
    Json(json!({
        "now": crate::analytics::now_ms(), "mbps": if fresh { mbps(moment.bytes) } else { 0.0 },
        "openStreams": open.len() - downloads, "openDownloads": downloads,
        "byPw": by_pw, "streams": streams, "limitMbps": s.store.tunnel_limit_mbps(),
    }))
}

#[derive(Deserialize)]
struct WindowQuery {
    from: Option<i64>,
    to: Option<i64>,
    /// Bar width in milliseconds.
    bucket: Option<i64>,
    pw: Option<String>,
    #[serde(default)]
    split: bool,
    /// What the browser says: minutes UTC is ahead of local time.
    tz: Option<i64>,
}

fn window_of(q: &WindowQuery) -> Span {
    let to = q.to.unwrap_or_else(crate::analytics::now_ms);
    Span::window(q.from.unwrap_or(to - 300_000), to, q.bucket.unwrap_or(1000))
}

/// Bandwidth, streams, requests and timings for any stretch of time, as bars of any width (never finer than what is
/// kept). The timeline asks for this as it is dragged back through time.
async fn series(State(s): State<Arc<AppState>>, Query(q): Query<WindowQuery>) -> Result<Json<Value>, ApiError> {
    let span = window_of(&q);
    let analytics = s.analytics.clone();
    let (pw, split) = (q.pw.clone(), q.split);
    let value = tokio::task::spawn_blocking(move || analytics.series_split(span, pw.as_deref(), split)).await.map_err(|e| bad(e.into()))?;
    Ok(Json(value))
}

/// Peak and typical speeds, how long Real-Debrid took, where streams waited, busy hours, and top lists.
async fn insights(State(s): State<Arc<AppState>>, Query(q): Query<WindowQuery>) -> Result<Json<Value>, ApiError> {
    let span = window_of(&q);
    let analytics = s.analytics.clone();
    let (pw, tz) = (q.pw.clone(), q.tz.unwrap_or(0).clamp(-14 * 60, 14 * 60));
    let value = tokio::task::spawn_blocking(move || analytics.insights(span, pw.as_deref(), tz)).await.map_err(|e| bad(e.into()))?;
    Ok(Json(value))
}

#[derive(Deserialize)]
struct LogQuery {
    before: Option<i64>,
    from: Option<i64>,
    to: Option<i64>,
    pw: Option<String>,
    device: Option<String>,
    ip: Option<String>,
    kind: Option<String>,
    status: Option<String>,
    q: Option<String>,
    limit: Option<usize>,
}

/// The request log, filtered and paged.
async fn log(State(s): State<Arc<AppState>>, Query(q): Query<LogQuery>) -> Result<Json<Value>, ApiError> {
    let filter = LogFilter {
        before: q.before, from: q.from, to: q.to, pw: q.pw, device: q.device, ip: q.ip, kind: q.kind, status: q.status, q: q.q,
        limit: q.limit.unwrap_or(100),
    };
    let analytics = s.analytics.clone();
    let value = tokio::task::spawn_blocking(move || analytics.log(&filter)).await.map_err(|e| bad(e.into()))?;
    Ok(Json(value))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewPassword {
    nickname: String,
    password: Option<String>,
    cap_mbps: Option<f64>,
    #[serde(default)]
    allow_downloads: bool,
    #[serde(default)]
    max_devices: Option<u32>,
}

async fn add_password(State(s): State<Arc<AppState>>, Json(body): Json<NewPassword>) -> Result<Json<Value>, ApiError> {
    let (mut entry, password) = s.store.add(&body.nickname, body.password.as_deref(), body.cap_mbps, body.allow_downloads).map_err(bad)?;
    if body.max_devices.is_some() {
        entry = s.store.update(&entry.id, |e| { e.max_devices = body.max_devices; Ok(()) }).map_err(bad)?;
    }
    // The password is shown here and never again: only its hash is kept.
    Ok(Json(json!({ "password": password, "entry": describe(&s, &entry) })))
}

/// Only the fields that are present change. `"capMbps": null` removes the cap; `"maxDevices": null` the limit.
async fn update_password(State(s): State<Arc<AppState>>, Path(id): Path<String>, Json(body): Json<Map<String, Value>>) -> Result<Json<Value>, ApiError> {
    let entry = s.store.update(&id, |e| {
        for (key, value) in &body {
            match (key.as_str(), value) {
                ("nickname", Value::String(v)) => e.nickname = v.clone(),
                ("capMbps", Value::Null) => e.cap_mbps = None,
                ("capMbps", Value::Number(n)) => e.cap_mbps = n.as_f64(),
                ("maxDevices", Value::Null) => e.max_devices = None,
                ("maxDevices", Value::Number(n)) => e.max_devices = n.as_u64().and_then(|n| u32::try_from(n).ok()),
                ("allowDownloads", Value::Bool(v)) => e.allow_downloads = *v,
                ("enabled", Value::Bool(v)) => e.enabled = *v,
                (other, _) => anyhow::bail!("Can’t change “{other}” that way."),
            }
        }
        Ok(())
    }).map_err(bad)?;
    Ok(Json(describe(&s, &entry)))
}

async fn remove_password(State(s): State<Arc<AppState>>, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    s.store.remove(&id).map_err(bad)?;
    // Everything recorded about it goes with it.
    s.analytics.purge(&id);
    Ok(Json(json!({ "removed": true })))
}

async fn reset_password(State(s): State<Arc<AppState>>, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    Ok(Json(json!({ "password": s.store.reset_password(&id).map_err(bad)? })))
}

/// Frees a device's place on a password (it takes one again the next time it is used, if there is room).
async fn forget_device(State(s): State<Arc<AppState>>, Path((id, device)): Path<(String, String)>) -> Json<Value> {
    s.analytics.forget_device(&id, &device);
    Json(json!({ "forgotten": true }))
}

#[derive(Deserialize)]
struct KeyBody {
    key: String,
}

/// Checks the key with Real-Debrid before saving it.
async fn set_key(State(s): State<Arc<AppState>>, Json(body): Json<KeyBody>) -> Result<Json<Value>, ApiError> {
    let key = body.key.trim();
    if key.len() < 20 || key.len() > 100 || !key.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_key", "That doesn’t look like a Real-Debrid API token."));
    }
    let user = s.up.rd_user(key).await?;
    s.store.set_rd_key(key).map_err(bad)?;
    Ok(Json(json!({ "username": user.username, "premium": user.kind.as_deref() == Some("premium"), "expiration": user.expiration })))
}

async fn clear_key(State(s): State<Arc<AppState>>) -> Result<Json<Value>, ApiError> {
    s.store.clear_rd_key().map_err(bad)?;
    Ok(Json(json!({ "cleared": true })))
}

#[derive(Deserialize)]
struct HttpsBody {
    domain: String,
    token: String,
    /// Let's Encrypt's practice server (certificates nothing trusts), for trying without its limits.
    #[serde(default)]
    staging: bool,
}

/// Starts getting a certificate for a DuckDNS name. It takes about a minute: poll `/admin/state` for `https`.
async fn set_https(State(s): State<Arc<AppState>>, Json(body): Json<HttpsBody>) -> Result<Json<Value>, ApiError> {
    s.https.start(&body.domain, &body.token, body.staging).map_err(bad)?;
    Ok(Json(s.https.status_json()))
}

async fn clear_https(State(s): State<Arc<AppState>>) -> Result<Json<Value>, ApiError> {
    s.https.disable().map_err(bad)?;
    // Without a certificate the admin page can't be offered outside the home network.
    s.store.set_admin_remote(false).map_err(bad)?;
    Ok(Json(json!({ "cleared": true })))
}

#[derive(Deserialize)]
struct PasswordBody {
    password: String,
}

async fn set_admin_password(State(s): State<Arc<AppState>>, Json(body): Json<PasswordBody>) -> Result<Json<Value>, ApiError> {
    s.store.set_admin_password(body.password.trim()).map_err(bad)?;
    Ok(Json(json!({ "set": true })))
}

#[derive(Deserialize)]
struct RemoteBody {
    enabled: bool,
}

/// "Allow from anywhere": the admin page answers outside the home network. Needs HTTPS and an admin password.
async fn set_remote(State(s): State<Arc<AppState>>, Json(body): Json<RemoteBody>) -> Result<Json<Value>, ApiError> {
    if body.enabled && !s.https.enabled() {
        return Err(bad(anyhow::anyhow!("Turn HTTPS on first: without it the admin password would cross the internet in plain text.")));
    }
    if body.enabled && !s.store.admin_password_set() {
        return Err(bad(anyhow::anyhow!("Set an admin password first.")));
    }
    s.store.set_admin_remote(body.enabled).map_err(bad)?;
    Ok(Json(json!({ "adminRemote": body.enabled })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateQuery {
    allow_older: Option<bool>,
}

/// Installs an update file (`.velaupdate`, signed by the owner) and restarts into it. Anything not signed with
/// the key built into this program is refused, so being signed in here is not enough to run something new.
async fn install_update(State(s): State<Arc<AppState>>, Query(q): Query<UpdateQuery>, body: Bytes) -> Result<Json<Value>, ApiError> {
    let settings = s.update.clone();
    let allow_older = q.allow_older.unwrap_or(false);
    let version = tokio::task::spawn_blocking(move || -> anyhow::Result<(u32, u32, u32)> {
        let staged = update::stage(&body, &settings, allow_older)?;
        update::commit(&staged, &settings)?;
        Ok(staged.version)
    }).await.map_err(|e| bad(e.into()))?.map_err(bad)?;
    restart_soon(&s);
    Ok(Json(json!({ "version": format!("{}.{}.{}", version.0, version.1, version.2), "restarting": s.update.restart })))
}

/// Puts the previous version back and restarts into it.
async fn roll_back(State(s): State<Arc<AppState>>) -> Result<Json<Value>, ApiError> {
    let settings = s.update.clone();
    tokio::task::spawn_blocking(move || update::rollback(&settings)).await.map_err(|e| bad(e.into()))?.map_err(bad)?;
    restart_soon(&s);
    Ok(Json(json!({ "restarting": s.update.restart })))
}

/// Starts the program now in place and stops this one, a moment after the answer has gone out.
fn restart_soon(s: &AppState) {
    if !s.update.restart {
        return;
    }
    let exe = s.update.exe.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        match update::start_new(&exe) {
            Ok(()) => std::process::exit(0),
            // The new program couldn’t start: this one keeps running (the files are already swapped).
            Err(e) => eprintln!("Couldn’t start the updated program: {e:#}"),
        }
    });
}

#[derive(Deserialize)]
struct LimitBody {
    /// Megabits a second for the whole tunnel; null is no limit.
    mbps: Option<f64>,
}

/// The whole tunnel's bandwidth limit (every password together). It applies to streams already playing too.
async fn set_limit(State(s): State<Arc<AppState>>, Json(body): Json<LimitBody>) -> Result<Json<Value>, ApiError> {
    s.set_tunnel_limit(body.mbps).map_err(bad)?;
    Ok(Json(json!({ "tunnelLimitMbps": body.mbps })))
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn which_hosts_may_open_the_admin_page() {
        for ok in ["localhost:8000", "127.0.0.1:8000", "[::1]:8000", "192.168.1.50:8000", "10.0.0.4", "laptop:8000", "LAPTOP", "[fe80::1]:8000", "vela-ss.duckdns.org:8000"] {
            assert!(host_ok(Some("vela-ss.duckdns.org"), ok), "{ok}");
        }
        for bad in ["", "evil.example:8000", "vela-ss.duckdns.org.evil.example", "other.duckdns.org:8000", "192.168.1.50.evil.example"] {
            assert!(!host_ok(Some("vela-ss.duckdns.org"), bad), "{bad}");
        }
        // Before HTTPS is set up, a DuckDNS name is not one the page answers to.
        assert!(!host_ok(None, "vela-ss.duckdns.org:8000"));
    }

    #[test]
    fn host_names() {
        assert_eq!(host_name("Example.com:8000"), "example.com");
        assert_eq!(host_name("[::1]:8000"), "::1");
        assert_eq!(host_name("laptop"), "laptop");
    }
}