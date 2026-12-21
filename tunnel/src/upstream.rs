//! The tunnel's own calls to Torrentio and Real-Debrid. They go out from this PC's network, which is the
//! point of the tunnel, and they use the Real-Debrid key that only this PC has.

use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use bytes::Bytes;
use reqwest::{Client, Url, redirect::Policy};
use serde::Deserialize;
use std::time::Duration;

pub const TORRENTIO: &str = "https://torrentio.strem.fun";
pub const REAL_DEBRID_API: &str = "https://api.real-debrid.com/rest/1.0";
/// The same options desktop Vela uses: no remuxes, no cams, only files Real-Debrid already has.
const PLAY_OPTIONS: &str = "sort=qualitysize|qualityfilter=brremux,dolbyvision,threed,scr,cam|debridoptions=nodownloadlinks,nocatalog";
/// As above, but also listing files Real-Debrid doesn't have yet (for downloads).
const DOWNLOAD_OPTIONS: &str = "sort=qualitysize|qualityfilter=brremux,dolbyvision,threed,scr,cam|debridoptions=nocatalog";
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
/// What clients see where the Real-Debrid key would be in a Torrentio link.
pub const KEY_PLACEHOLDER: &str = "tunnel";

#[derive(Clone)]
pub struct Upstream {
    torrentio: String,
    rd_api: String,
    /// Doesn't follow redirects (Torrentio answers with one to the real file).
    api: Client,
    /// For the media itself: follows redirects, has no overall time limit.
    media: Client,
}

#[derive(Debug)]
pub struct UpstreamError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
}

impl UpstreamError {
    fn bad_gateway(code: &'static str, message: impl Into<String>) -> Self {
        UpstreamError { status: StatusCode::BAD_GATEWAY, code, message: message.into() }
    }
}

pub struct Resolved {
    /// The Real-Debrid download link.
    pub url: String,
    pub filename: String,
}

#[derive(Deserialize)]
pub struct RdUser {
    pub username: Option<String>,
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub expiration: Option<String>,
}

/// Which permission a Real-Debrid call needs.
#[derive(PartialEq, Eq, Debug)]
pub enum Needs {
    Anyone,
    Downloads,
}

/// The only Real-Debrid calls clients may make. Everything else (settings, unrestrict, hosts, traffic
/// and so on) is refused, so a leaked password can't be used to poke at the rest of the account.
pub fn rd_allowed(method: &Method, path: &str) -> Option<Needs> {
    let id = |s: &str| !s.is_empty() && s.len() <= 40 && s.bytes().all(|b| b.is_ascii_alphanumeric());
    let parts: Vec<&str> = path.split('/').collect();
    match (method.as_str(), parts.as_slice()) {
        ("GET", ["user"]) => Some(Needs::Anyone),
        ("GET", ["torrents"]) => Some(Needs::Downloads),
        ("GET", ["torrents", "info", i]) if id(i) => Some(Needs::Downloads),
        ("POST", ["torrents", "addMagnet"]) => Some(Needs::Downloads),
        ("POST", ["torrents", "selectFiles", i]) if id(i) => Some(Needs::Downloads),
        ("DELETE", ["torrents", "delete", i]) if id(i) => Some(Needs::Downloads),
        _ => None,
    }
}

/// `tt0111161` or `tt0944947:1:2`.
pub fn valid_title_id(id: &str) -> bool {
    let mut parts = id.split(':');
    let imdb = parts.next().unwrap_or("");
    let imdb_ok = imdb.len() >= 7 && imdb.len() <= 12 && imdb.starts_with("tt") && imdb[2..].bytes().all(|b| b.is_ascii_digit());
    let numbers: Vec<&str> = parts.collect();
    imdb_ok && (numbers.is_empty() || (numbers.len() == 2 && numbers.iter().all(|n| !n.is_empty() && n.len() <= 4 && n.bytes().all(|b| b.is_ascii_digit()))))
}

/// Torrentio redirects to one of its own short videos when it can't give a link.
fn placeholder_message(path: &str) -> &'static str {
    let p = path.to_ascii_lowercase();
    if p.contains("downloading") {
        "Real-Debrid is still downloading this file."
    } else if p.contains("infringement") {
        "Real-Debrid has blocked this file."
    } else if p.contains("limit") {
        "The Real-Debrid download limit has been reached."
    } else if p.contains("access") || p.contains("premium") {
        "Real-Debrid refused access. Check that the account has premium time."
    } else {
        "Real-Debrid couldn’t prepare this file."
    }
}

impl Upstream {
    pub fn new() -> Upstream {
        Upstream::with_bases(TORRENTIO, REAL_DEBRID_API)
    }

    /// For tests, which point both at a fake server.
    pub fn with_bases(torrentio: &str, rd_api: &str) -> Upstream {
        let api = Client::builder().user_agent(USER_AGENT).redirect(Policy::none()).build().expect("HTTP client");
        let media = Client::builder().user_agent(USER_AGENT).connect_timeout(Duration::from_secs(10)).build().expect("HTTP client");
        Upstream { torrentio: torrentio.trim_end_matches('/').to_string(), rd_api: rd_api.trim_end_matches('/').to_string(), api, media }
    }

    pub async fn rd_user(&self, key: &str) -> Result<RdUser, UpstreamError> {
        let res = self.api.get(format!("{}/user", self.rd_api)).bearer_auth(key).timeout(Duration::from_secs(15)).send().await
            .map_err(|e| UpstreamError::bad_gateway("real_debrid_unreachable", format!("Couldn’t reach Real-Debrid: {e}")))?;
        match res.status().as_u16() {
            200 => res.json().await.map_err(|_| UpstreamError::bad_gateway("real_debrid_error", "Real-Debrid sent something unreadable.")),
            401 => Err(UpstreamError::bad_gateway("real_debrid_key_rejected", "Real-Debrid rejected the key saved on the tunnel.")),
            403 => Err(UpstreamError::bad_gateway("real_debrid_refused", "Real-Debrid refused this request. Check that the account has premium time.")),
            s => Err(UpstreamError::bad_gateway("real_debrid_error", format!("Real-Debrid returned HTTP {s}."))),
        }
    }

    /// Torrentio's list for a title, with the key swapped for a placeholder so it never leaves the tunnel.
    pub async fn streams(&self, downloads: bool, kind: &str, id: &str, key: &str) -> Result<String, UpstreamError> {
        let options = if downloads { DOWNLOAD_OPTIONS } else { PLAY_OPTIONS };
        let url = format!("{}/{}%7Crealdebrid={key}/stream/{kind}/{id}.json", self.torrentio, options.replace('|', "%7C"));
        let res = self.api.get(url).header(header::ACCEPT, "application/json").timeout(Duration::from_secs(25)).send().await
            .map_err(|_| UpstreamError::bad_gateway("torrentio_unreachable", "Couldn’t reach Torrentio from the tunnel."))?;
        if !res.status().is_success() {
            return Err(UpstreamError::bad_gateway("torrentio_error", format!("Torrentio returned HTTP {}.", res.status().as_u16())));
        }
        let body = res.text().await.map_err(|_| UpstreamError::bad_gateway("torrentio_error", "Torrentio sent something unreadable."))?;
        Ok(body.replace(key, KEY_PLACEHOLDER))
    }

    /// Follows one of the links from `streams` to the Real-Debrid download. The link must be one of
    /// Torrentio's own, so a client can't make the tunnel fetch some other address.
    pub async fn resolve(&self, link: &str, key: &str) -> Result<Resolved, UpstreamError> {
        let prefix = format!("{}/resolve/realdebrid/{KEY_PLACEHOLDER}/", self.torrentio);
        let Some(rest) = link.strip_prefix(&prefix) else {
            return Err(UpstreamError { status: StatusCode::BAD_REQUEST, code: "bad_link", message: "That isn’t a stream link from this tunnel.".into() });
        };
        if rest.len() > 2000 || rest.contains(['\r', '\n']) {
            return Err(UpstreamError { status: StatusCode::BAD_REQUEST, code: "bad_link", message: "That isn’t a stream link from this tunnel.".into() });
        }
        let real = format!("{}/resolve/realdebrid/{key}/{rest}", self.torrentio);
        let res = self.api.get(real).timeout(Duration::from_secs(45)).send().await
            .map_err(|_| UpstreamError::bad_gateway("torrentio_unreachable", "Couldn’t reach Torrentio from the tunnel."))?;
        let status = res.status();
        let location = res.headers().get(header::LOCATION).and_then(|v| v.to_str().ok()).map(str::to_string);
        let (true, Some(location)) = (status.is_redirection(), location) else {
            return Err(UpstreamError::bad_gateway("resolve_failed", format!("Real-Debrid couldn’t prepare this file (HTTP {}).", status.as_u16())));
        };
        let base = Url::parse(&self.torrentio).expect("base URL");
        let target = Url::parse(&location).or_else(|_| base.join(&location))
            .map_err(|_| UpstreamError::bad_gateway("resolve_failed", "Real-Debrid returned a link the tunnel can’t read."))?;
        if target.host_str() == base.host_str() && target.port() == base.port() && target.path().starts_with("/videos/") {
            return Err(UpstreamError::bad_gateway("resolve_failed", placeholder_message(target.path())));
        }
        if target.scheme() != base.scheme() {
            return Err(UpstreamError::bad_gateway("resolve_failed", "Real-Debrid returned an insecure link."));
        }
        let filename = target.path_segments().and_then(|mut s| s.next_back()).filter(|s| !s.is_empty()).unwrap_or("file").to_string();
        Ok(Resolved { url: target.to_string(), filename })
    }

    /// One allowed Real-Debrid call, forwarded as it came.
    pub async fn rd_forward(&self, key: &str, method: &Method, path: &str, query: Option<&str>, body: Bytes, content_type: Option<HeaderValue>)
        -> Result<(StatusCode, Option<HeaderValue>, Bytes), UpstreamError> {
        let mut url = format!("{}/{path}", self.rd_api);
        if let Some(q) = query.filter(|q| !q.is_empty()) {
            url.push('?');
            url.push_str(q);
        }
        let mut req = self.api.request(method.clone(), url).bearer_auth(key).timeout(Duration::from_secs(25));
        if !body.is_empty() {
            req = req.body(body);
            if let Some(ct) = content_type {
                req = req.header(header::CONTENT_TYPE, ct);
            }
        }
        let res = req.send().await.map_err(|_| UpstreamError::bad_gateway("real_debrid_unreachable", "Couldn’t reach Real-Debrid from the tunnel."))?;
        let status = res.status();
        let content_type = res.headers().get(header::CONTENT_TYPE).cloned();
        let bytes = res.bytes().await.map_err(|_| UpstreamError::bad_gateway("real_debrid_error", "Real-Debrid sent something unreadable."))?;
        Ok((status, content_type, bytes))
    }

    /// Opens a Real-Debrid file, passing the player's range request on.
    pub async fn open_media(&self, url: &str, head: bool, request: &HeaderMap) -> Result<reqwest::Response, UpstreamError> {
        let mut req = if head { self.media.head(url) } else { self.media.get(url) };
        for name in [header::RANGE, header::IF_RANGE] {
            if let Some(v) = request.get(&name) {
                req = req.header(name, v);
            }
        }
        req.send().await.map_err(|_| UpstreamError::bad_gateway("media_unreachable", "Couldn’t reach Real-Debrid from the tunnel."))
    }
}

impl Default for Upstream {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_listed_real_debrid_calls_pass() {
        let get = Method::GET;
        assert_eq!(rd_allowed(&get, "user"), Some(Needs::Anyone));
        assert_eq!(rd_allowed(&get, "torrents"), Some(Needs::Downloads));
        assert_eq!(rd_allowed(&Method::POST, "torrents/addMagnet"), Some(Needs::Downloads));
        assert_eq!(rd_allowed(&Method::DELETE, "torrents/delete/ABC123"), Some(Needs::Downloads));
        assert_eq!(rd_allowed(&get, "settings"), None);
        assert_eq!(rd_allowed(&Method::POST, "unrestrict/link"), None);
        assert_eq!(rd_allowed(&Method::DELETE, "torrents/delete/../settings"), None);
        assert_eq!(rd_allowed(&Method::DELETE, "torrents/delete/a%2Fb"), None);
        assert_eq!(rd_allowed(&Method::POST, "user"), None);
        assert_eq!(rd_allowed(&get, "user/"), None);
    }

    #[test]
    fn title_ids() {
        assert!(valid_title_id("tt0111161"));
        assert!(valid_title_id("tt0944947:1:2"));
        assert!(!valid_title_id("tt0944947:1"));
        assert!(!valid_title_id("tt09/../x"));
        assert!(!valid_title_id("0944947"));
        assert!(!valid_title_id("tt0944947:a:2"));
        assert!(!valid_title_id(""));
    }
}
