//! Runs the whole tunnel against a fake Torrentio and Real-Debrid, and drives it like a client would.

use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use vela_tunnel::config::Store;
use vela_tunnel::server::{self, AppState};
use vela_tunnel::upstream::Upstream;

const KEY: &str = "REALDEBRIDKEYREALDEBRIDKEY1234";
const FILE_LEN: usize = 3_000_000;

fn file_bytes() -> Vec<u8> {
    (0..FILE_LEN).map(|i| (i % 251) as u8).collect()
}

/// A stand-in for Torrentio, Real-Debrid's API and its download servers, all on one port.
async fn fake_upstream() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());

    async fn list(State(base): State<String>, Path((cfg, _kind, _id)): Path<(String, String, String)>) -> Response {
        let key = cfg.split("realdebrid=").nth(1).unwrap_or("");
        if key != KEY {
            return StatusCode::FORBIDDEN.into_response();
        }
        axum::Json(json!({ "streams": [{
            "name": "[RD+] Torrentio\n1080p",
            "title": "Some.Movie.2024.1080p.WEB-DL.AAC.H264-GRP\nðŸ‘¤ 12 ðŸ’¾ 3.0 GB âš™ï¸ Prov",
            "url": format!("{base}/resolve/realdebrid/{key}/0123456789abcdef0123456789abcdef01234567/null/null/Some.Movie.mkv")
        }]})).into_response()
    }

    async fn resolve(State(base): State<String>, Path((key, rest)): Path<(String, String)>) -> Response {
        if key != KEY {
            return StatusCode::FORBIDDEN.into_response();
        }
        // Like Torrentio when Real-Debrid is still fetching the file.
        if rest.contains("downloading") {
            return (StatusCode::FOUND, [(header::LOCATION, format!("{base}/videos/downloading_v2.mp4"))]).into_response();
        }
        (StatusCode::FOUND, [(header::LOCATION, format!("{base}/d/ABC/Some.Movie.mkv"))]).into_response()
    }

    async fn placeholder() -> Response {
        StatusCode::OK.into_response()
    }

    async fn user(headers: HeaderMap) -> Response {
        if headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) != Some(&format!("Bearer {KEY}")) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        axum::Json(json!({ "username": "tester", "type": "premium", "expiration": "2030-01-01T00:00:00.000Z" })).into_response()
    }

    async fn torrents(headers: HeaderMap) -> Response {
        if headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) != Some(&format!("Bearer {KEY}")) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        axum::Json(json!([{ "id": "T1", "filename": "x", "hash": "h", "bytes": 1, "progress": 100, "status": "downloaded" }])).into_response()
    }

    async fn download(headers: HeaderMap) -> Response {
        let data = file_bytes();
        let range = headers.get(header::RANGE).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("bytes="));
        if let Some((from, to)) = range.and_then(|r| r.split_once('-')) {
            let from: usize = from.parse().unwrap_or(0);
            let to: usize = to.parse().unwrap_or(FILE_LEN - 1).min(FILE_LEN - 1);
            return Response::builder().status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_RANGE, format!("bytes {from}-{to}/{FILE_LEN}"))
                .header(header::CONTENT_LENGTH, to - from + 1).header(header::ACCEPT_RANGES, "bytes")
                .body(axum::body::Body::from(data[from..=to].to_vec())).unwrap();
        }
        Response::builder().header(header::CONTENT_LENGTH, FILE_LEN).header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_TYPE, "video/x-matroska").body(axum::body::Body::from(data)).unwrap()
    }

    let app = Router::new()
        .route("/{cfg}/stream/{kind}/{id}", get(list))
        .route("/resolve/realdebrid/{key}/{*rest}", get(resolve))
        .route("/rest/1.0/user", get(user))
        .route("/rest/1.0/torrents", get(torrents))
        .route("/d/{id}/{name}", get(download))
        .route("/videos/{name}", get(placeholder))
        .with_state(base.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    base
}

struct Rig {
    url: String,
    fake: String,
    http: reqwest::Client,
    dir: std::path::PathBuf,
}

impl Drop for Rig {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.dir).ok();
    }
}

async fn rig() -> Rig {
    let fake = fake_upstream().await;
    let dir = std::env::temp_dir().join(format!("vela-tunnel-e2e-{}", vela_tunnel::config::generate_password()));
    let store = Store::open(dir.clone()).unwrap();
    store.set_rd_key(KEY).unwrap();
    let state = AppState::new(store, Upstream::with_bases(&fake, &format!("{fake}/rest/1.0")));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(server::serve(listener, state));
    Rig { url, fake, http: reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap(), dir }
}

impl Rig {
    async fn admin(&self, method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        let mut req = self.http.request(method.parse().unwrap(), format!("{}{path}", self.url)).header("x-vela-admin", "1");
        if let Some(b) = body {
            req = req.json(&b);
        }
        let res = req.send().await.unwrap();
        (StatusCode::from_u16(res.status().as_u16()).unwrap(), res.json().await.unwrap_or(Value::Null))
    }

    async fn add(&self, nickname: &str, cap: Option<f64>, downloads: bool) -> String {
        let (status, body) = self.admin("POST", "/admin/passwords", Some(json!({ "nickname": nickname, "capMbps": cap, "allowDownloads": downloads }))).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body["password"].as_str().unwrap().to_string()
    }

    fn get(&self, path: &str, password: &str) -> reqwest::RequestBuilder {
        self.http.get(format!("{}{path}", self.url)).bearer_auth(password)
    }

    /// Streams list â†’ resolve â†’ the media path, as a client does.
    async fn media_path(&self, password: &str) -> String {
        let list: Value = self.get("/v1/streams/play/movie/tt0111161", password).send().await.unwrap().json().await.unwrap();
        let link = list["streams"][0]["url"].as_str().unwrap().to_string();
        let res = self.http.post(format!("{}/v1/resolve", self.url)).bearer_auth(password).json(&json!({ "url": link })).send().await.unwrap();
        assert_eq!(res.status(), 200);
        res.json::<Value>().await.unwrap()["path"].as_str().unwrap().to_string()
    }
}

#[tokio::test]
async fn hello_reports_the_nickname_cap_and_account() {
    let rig = rig().await;
    let pw = rig.add("Mum", Some(10.0), false).await;
    let hello: Value = rig.get("/v1/hello", &pw).send().await.unwrap().json().await.unwrap();
    assert_eq!(hello["nickname"], "Mum");
    assert_eq!(hello["capMbps"], 10.0);
    assert_eq!(hello["allowDownloads"], false);
    assert_eq!(hello["realDebrid"]["username"], "tester");
    assert_eq!(rig.get("/v1/hello", "wrong-password").send().await.unwrap().status(), 401);
    assert_eq!(rig.http.get(format!("{}/v1/hello", rig.url)).send().await.unwrap().status(), 401);
}

#[tokio::test]
async fn the_real_debrid_key_never_reaches_a_client() {
    let rig = rig().await;
    let pw = rig.add("Sam", None, false).await;
    let text = rig.get("/v1/streams/play/movie/tt0111161", &pw).send().await.unwrap().text().await.unwrap();
    assert!(!text.contains(KEY), "key leaked: {text}");
    assert!(text.contains("/resolve/realdebrid/tunnel/0123456789abcdef"), "{text}");
    // The link a client got is not one the tunnel will follow if it was changed to another address.
    let evil = rig.http.post(format!("{}/v1/resolve", rig.url)).bearer_auth(&pw).json(&json!({ "url": "http://127.0.0.1:1/x" })).send().await.unwrap();
    assert_eq!(evil.status(), 400);
    let path = rig.media_path(&pw).await;
    assert!(!path.contains(KEY));
}

#[tokio::test]
async fn torrentio_placeholder_videos_become_readable_errors() {
    let rig = rig().await;
    let pw = rig.add("Sam", None, false).await;
    let link = format!("{}/resolve/realdebrid/tunnel/aaaa/downloading/x.mkv", rig.fake);
    let res = rig.http.post(format!("{}/v1/resolve", rig.url)).bearer_auth(&pw).json(&json!({ "url": link })).send().await.unwrap();
    assert_eq!(res.status(), 502);
    let body: Value = res.json().await.unwrap();
    assert_eq!(body["error"]["message"], "Real-Debrid is still downloading this file.");
}

#[tokio::test]
async fn media_supports_seeking_and_resuming() {
    let rig = rig().await;
    let pw = rig.add("Sam", None, false).await;
    let path = rig.media_path(&pw).await;
    assert!(path.ends_with("/Some.Movie.mkv"), "{path}");
    // No password header on media links: the link itself is the proof.
    let res = rig.http.get(format!("{}{path}", rig.url)).header(header::RANGE, "bytes=1000-1999").send().await.unwrap();
    assert_eq!(res.status(), 206);
    assert_eq!(res.headers()[header::CONTENT_RANGE], format!("bytes 1000-1999/{FILE_LEN}"));
    let body = res.bytes().await.unwrap();
    assert_eq!(body.as_ref(), &file_bytes()[1000..2000]);
    // A link that was altered is refused.
    let tampered = path.replacen("/m/", "/m/x", 1);
    assert_eq!(rig.http.get(format!("{}{tampered}", rig.url)).send().await.unwrap().status(), 410);
    let head = rig.http.head(format!("{}{path}", rig.url)).send().await.unwrap();
    assert_eq!(head.status(), 200);
    assert_eq!(head.headers()[header::CONTENT_LENGTH], FILE_LEN.to_string());
}

#[tokio::test]
async fn a_capped_password_is_held_to_its_cap() {
    let rig = rig().await;
    // 8 Mbps = 1 MB/s, so the 3 MB file takes about 3 s.
    let slow = rig.add("Slow", Some(8.0), false).await;
    let fast = rig.add("Fast", None, false).await;

    let path = rig.media_path(&fast).await;
    let start = Instant::now();
    let body = rig.http.get(format!("{}{path}", rig.url)).send().await.unwrap().bytes().await.unwrap();
    assert_eq!(body.len(), FILE_LEN);
    assert!(start.elapsed() < Duration::from_millis(1500), "uncapped took {:?}", start.elapsed());

    let path = rig.media_path(&slow).await;
    let start = Instant::now();
    let body = rig.http.get(format!("{}{path}", rig.url)).send().await.unwrap().bytes().await.unwrap();
    let took = start.elapsed();
    assert_eq!(body.len(), FILE_LEN);
    assert!(took >= Duration::from_millis(2600), "capped finished too fast: {took:?}");
    assert!(took < Duration::from_secs(6), "capped was too slow: {took:?}");
}

#[tokio::test]
async fn changing_a_cap_applies_to_the_next_bytes() {
    let rig = rig().await;
    let pw = rig.add("Sam", Some(8.0), false).await;
    let (_, entries) = rig.admin("GET", "/admin/state", None).await;
    let id = entries["passwords"][0]["id"].as_str().unwrap().to_string();
    let path = rig.media_path(&pw).await;
    let res = rig.http.get(format!("{}{path}", rig.url)).send().await.unwrap();
    // Lift the cap while the stream is running.
    let (status, _) = rig.admin("PATCH", &format!("/admin/passwords/{id}"), Some(json!({ "capMbps": null }))).await;
    assert_eq!(status, StatusCode::OK);
    let start = Instant::now();
    assert_eq!(res.bytes().await.unwrap().len(), FILE_LEN);
    assert!(start.elapsed() < Duration::from_millis(1500), "{:?}", start.elapsed());
}

#[tokio::test]
async fn downloads_need_their_own_permission() {
    let rig = rig().await;
    let plain = rig.add("Plain", None, false).await;
    let trusted = rig.add("Trusted", None, true).await;
    assert_eq!(rig.get("/v1/rd/user", &plain).send().await.unwrap().status(), 200);
    assert_eq!(rig.get("/v1/rd/torrents", &plain).send().await.unwrap().status(), 403);
    assert_eq!(rig.get("/v1/streams/download/movie/tt0111161", &plain).send().await.unwrap().status(), 403);
    assert_eq!(rig.get("/v1/rd/torrents", &trusted).send().await.unwrap().status(), 200);
    // Anything outside the short list is refused even with the permission.
    assert_eq!(rig.get("/v1/rd/settings", &trusted).send().await.unwrap().status(), 403);
}

#[tokio::test]
async fn turning_a_password_off_stops_it() {
    let rig = rig().await;
    let pw = rig.add("Sam", None, false).await;
    let path = rig.media_path(&pw).await;
    let (_, entries) = rig.admin("GET", "/admin/state", None).await;
    let id = entries["passwords"][0]["id"].as_str().unwrap().to_string();
    rig.admin("PATCH", &format!("/admin/passwords/{id}"), Some(json!({ "enabled": false }))).await;
    assert_eq!(rig.get("/v1/hello", &pw).send().await.unwrap().status(), 403);
    assert_eq!(rig.http.get(format!("{}{path}", rig.url)).send().await.unwrap().status(), 403);
    rig.admin("DELETE", &format!("/admin/passwords/{id}"), None).await;
    assert_eq!(rig.get("/v1/hello", &pw).send().await.unwrap().status(), 401);
}

#[tokio::test]
async fn admin_calls_need_the_local_header_and_host() {
    let rig = rig().await;
    let no_header = rig.http.get(format!("{}/admin/state", rig.url)).send().await.unwrap();
    assert_eq!(no_header.status(), 403);
    // A web page pointed at this PC by a rebinding trick would send another Host.
    let rebound = rig.http.get(format!("{}/admin/state", rig.url)).header("x-vela-admin", "1").header(header::HOST, "evil.example:8000").send().await.unwrap();
    assert_eq!(rebound.status(), 403);
    let (status, _) = rig.admin("GET", "/admin/state", None).await;
    assert_eq!(status, StatusCode::OK);
    // A password can't be used as an admin credential.
    let pw = rig.add("Sam", None, false).await;
    assert_eq!(rig.get("/admin/state", &pw).send().await.unwrap().status(), 403);
}

#[tokio::test]
async fn repeated_wrong_passwords_are_locked_out() {
    let rig = rig().await;
    let pw = rig.add("Sam", None, false).await;
    for _ in 0..10 {
        assert_eq!(rig.get("/v1/hello", "not-the-password").send().await.unwrap().status(), 401);
    }
    assert_eq!(rig.get("/v1/hello", "not-the-password").send().await.unwrap().status(), 429);
    // Even the right password waits out the lockout from that address.
    assert_eq!(rig.get("/v1/hello", &pw).send().await.unwrap().status(), 429);
}

#[tokio::test]
async fn bad_requests_are_refused() {
    let rig = rig().await;
    let pw = rig.add("Sam", None, false).await;
    assert_eq!(rig.get("/v1/streams/play/movie/tt0111161:1", &pw).send().await.unwrap().status(), 400);
    assert_eq!(rig.get("/v1/streams/play/music/tt0111161", &pw).send().await.unwrap().status(), 400);
    assert_eq!(rig.get("/v1/streams/other/movie/tt0111161", &pw).send().await.unwrap().status(), 404);
}
