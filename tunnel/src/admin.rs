//! Managing the tunnel: passwords, caps and the Real-Debrid key.
//!
//! These calls share port 8000 with everything else, so they are only answered to a program on this PC
//! (a loopback connection), and only when the request looks like it came from our own tools rather than
//! from a web page in a browser on this PC:
//!   - the `X-Vela-Admin: 1` header is there (a web page can't add it without a preflight we'd refuse);
//!   - the `Host` is localhost or 127.0.0.1 (this stops DNS-rebinding tricks).

use crate::config::PasswordEntry;
use crate::server::{ApiError, AppState};
use axum::extract::{ConnectInfo, Path, Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::Ordering;

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/admin/state", get(state))
        .route("/admin/passwords", post(add_password))
        .route("/admin/passwords/{id}", patch(update_password).delete(remove_password))
        .route("/admin/passwords/{id}/reset", post(reset_password))
        .route("/admin/realdebrid", put(set_key).delete(clear_key))
        .route("/admin/https", put(set_https).delete(clear_https))
        .layer(middleware::from_fn(guard))
}

async fn guard(ConnectInfo(addr): ConnectInfo<SocketAddr>, request: Request, next: Next) -> Result<Response, ApiError> {
    let refuse = || ApiError::new(StatusCode::FORBIDDEN, "admin_local_only", "Passwords are managed on the PC that runs the tunnel.");
    if !addr.ip().to_canonical().is_loopback() {
        return Err(refuse());
    }
    // Over HTTP/2 (https) the address is the request's authority, not a Host header.
    let host = crate::server::request_host(request.headers(), request.uri());
    let host_name = host.rsplit_once(':').map_or(host.as_str(), |(h, _)| h);
    if !matches!(host_name, "localhost" | "127.0.0.1" | "[::1]") {
        return Err(refuse());
    }
    if request.headers().get("x-vela-admin").and_then(|v| v.to_str().ok()) != Some("1") {
        return Err(refuse());
    }
    Ok(next.run(request).await)
}

fn bad(e: anyhow::Error) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, "bad_request", e.to_string())
}

fn describe(s: &AppState, entry: &PasswordEntry) -> Value {
    let stat = s.stat(&entry.id);
    let mut v = entry.public();
    v["activeStreams"] = json!(stat.active.load(Ordering::Relaxed));
    v["bytesSent"] = json!(stat.bytes.load(Ordering::Relaxed));
    v
}

async fn state(State(s): State<Arc<AppState>>) -> Json<Value> {
    let passwords: Vec<Value> = s.store.list().iter().map(|p| describe(&s, p)).collect();
    Json(json!({ "port": crate::server::PORT, "realDebridKeySaved": s.store.rd_key().is_some(), "https": s.https.status_json(), "passwords": passwords }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewPassword {
    nickname: String,
    password: Option<String>,
    cap_mbps: Option<f64>,
    #[serde(default)]
    allow_downloads: bool,
}

async fn add_password(State(s): State<Arc<AppState>>, Json(body): Json<NewPassword>) -> Result<Json<Value>, ApiError> {
    let (entry, password) = s.store.add(&body.nickname, body.password.as_deref(), body.cap_mbps, body.allow_downloads).map_err(bad)?;
    // The password is shown here and never again: only its hash is kept.
    Ok(Json(json!({ "password": password, "entry": describe(&s, &entry) })))
}

/// Only the fields that are present change. `"capMbps": null` removes the cap.
async fn update_password(State(s): State<Arc<AppState>>, Path(id): Path<String>, Json(body): Json<Map<String, Value>>) -> Result<Json<Value>, ApiError> {
    let entry = s.store.update(&id, |e| {
        for (key, value) in &body {
            match (key.as_str(), value) {
                ("nickname", Value::String(v)) => e.nickname = v.clone(),
                ("capMbps", Value::Null) => e.cap_mbps = None,
                ("capMbps", Value::Number(n)) => e.cap_mbps = n.as_f64(),
                ("allowDownloads", Value::Bool(v)) => e.allow_downloads = *v,
                ("enabled", Value::Bool(v)) => e.enabled = *v,
                (other, _) => anyhow::bail!("Can’t change “{other}” that way."),
            }
        }
        Ok(())
    }).map_err(bad)?;
    s.apply_cap(&entry);
    Ok(Json(describe(&s, &entry)))
}

async fn remove_password(State(s): State<Arc<AppState>>, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    s.store.remove(&id).map_err(bad)?;
    Ok(Json(json!({ "removed": true })))
}

async fn reset_password(State(s): State<Arc<AppState>>, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    Ok(Json(json!({ "password": s.store.reset_password(&id).map_err(bad)? })))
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
    Ok(Json(json!({ "cleared": true })))
}
