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
        // The tunnel must not pass on settings it doesn't know, such as another debrid service.
        if cfg.contains("alldebrid") || cfg.contains("premiumize") {
            return StatusCode::BAD_REQUEST.into_response();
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
    /// How the tests reach the tunnel: https when the rig has a certificate.
    url: String,
    /// The same port over plain http.
    plain: String,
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
    rig_with(false).await
}

/// `tls`: the tunnel has a certificate (a self-signed one made here), so the same port speaks https as well.
async fn rig_with(tls: bool) -> Rig {
    let fake = fake_upstream().await;
    let dir = std::env::temp_dir().join(format!("vela-tunnel-e2e-{}", vela_tunnel::config::generate_password()));
    let store = Store::open(dir.clone()).unwrap();
    store.set_rd_key(KEY).unwrap();
    let state = AppState::new(store, Upstream::with_bases(&fake, &format!("{fake}/rest/1.0"))).unwrap();
    if tls {
        let made = rcgen::generate_simple_self_signed(vec!["127.0.0.1".to_string()]).unwrap();
        state.https.install_pem(made.cert.pem().as_bytes(), made.signing_key.serialize_pem().as_bytes()).unwrap();
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = listener.local_addr().unwrap();
    tokio::spawn(server::serve(listener, state));
    Rig {
        url: format!("{}://{host}", if tls { "https" } else { "http" }),
        plain: format!("http://{host}"),
        fake,
        http: reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).danger_accept_invalid_certs(true).build().unwrap(),
        dir,
    }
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

    /// Torrentio's list as Vela asks for it, with the tunnel password where the key goes.
    fn list_url(&self, password: &str, options: &str, id: &str) -> String {
        let options = if options.is_empty() { String::new() } else { format!("{options}|") };
        format!("{}/{options}realdebrid={password}/stream/movie/{id}.json", self.url)
    }

    /// The first list entry's `/resolve/` link.
    async fn link(&self, password: &str) -> String {
        let url = self.list_url(password, "sort=qualitysize|debridoptions=nodownloadlinks", "tt0111161");
        let list: Value = self.http.get(url).send().await.unwrap().json().await.unwrap();
        list["streams"][0]["url"].as_str().unwrap().to_string()
    }
    /// The list, then the first entry's link, then the redirect it answers with: the video's address.
    async fn media_path(&self, password: &str) -> String {
        self.follow(&self.link(password).await).await
    }
    /// The same for a download (`?dl=1`).
    async fn download_path(&self, password: &str) -> String {
        self.follow(&format!("{}?dl=1", self.link(password).await)).await
    }
    async fn follow(&self, link: &str) -> String {
        let res = self.http.get(link).send().await.unwrap();
        assert_eq!(res.status(), 302, "{link}");
        let location = res.headers()[header::LOCATION].to_str().unwrap().to_string();
        location.strip_prefix(&self.url).unwrap_or_else(|| panic!("redirect leaves the tunnel: {location}")).to_string()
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
    // Vela's own options pass through; settings for other services are dropped (the fake refuses them).
    let url = rig.list_url(&pw, "sort=qualitysize|alldebrid=THEIRKEY|debridoptions=nodownloadlinks|premiumize=x", "tt0111161");
    let res = rig.http.get(url).send().await.unwrap();
    assert_eq!(res.status(), 200);
    let text = res.text().await.unwrap();
    assert!(!text.contains(KEY), "key leaked: {text}");
    // The link now leads to the tunnel and carries the password, so the client's next call is authorised.
    assert!(text.contains(&format!("{}/resolve/realdebrid/{pw}/0123456789abcdef", rig.url)), "{text}");
    let path = rig.media_path(&pw).await;
    assert!(!path.contains(KEY));
}

#[tokio::test]
async fn the_list_and_the_link_check_the_password() {
    let rig = rig().await;
    let pw = rig.add("Sam", None, false).await;
    assert_eq!(rig.http.get(rig.list_url("nope-nope-nope", "debridoptions=nodownloadlinks", "tt0111161")).send().await.unwrap().status(), 401);
    assert_eq!(rig.http.get(rig.list_url("", "debridoptions=nodownloadlinks", "tt0111161")).send().await.unwrap().status(), 401);
    let list: Value = rig.http.get(rig.list_url(&pw, "debridoptions=nodownloadlinks", "tt0111161")).send().await.unwrap().json().await.unwrap();
    let link = list["streams"][0]["url"].as_str().unwrap().replace(&pw, "wrong-password");
    assert_eq!(rig.http.get(link).send().await.unwrap().status(), 401);
    // A link that tries to climb out of the resolve path is refused before anything is fetched.
    let climb = format!("{}/resolve/realdebrid/{pw}/aaaa/../../x", rig.url);
    assert_ne!(rig.http.get(climb).send().await.unwrap().status(), 302);
}

#[tokio::test]
async fn torrentio_placeholder_videos_pass_through_for_the_client_to_explain() {
    let rig = rig().await;
    let pw = rig.add("Sam", None, false).await;
    let res = rig.http.get(format!("{}/resolve/realdebrid/{pw}/aaaa/downloading/x.mkv", rig.url)).send().await.unwrap();
    assert_eq!(res.status(), 302);
    assert_eq!(res.headers()[header::LOCATION], format!("{}/videos/downloading_v2.mp4", rig.fake));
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
async fn the_log_says_which_bytes_were_asked_for_what_for_and_who_ended_each_stream() {
    let rig = rig().await;
    let pw = rig.add("Sam", None, false).await;
    let (_, state) = rig.admin("GET", "/admin/state", None).await;
    let id = state["passwords"][0]["id"].as_str().unwrap().to_string();
    let path = rig.media_path(&pw).await;
    // A bounded range read to the end, tagged with what it is for.
    let res = rig.http.get(format!("{}{path}", rig.url)).header(header::RANGE, "bytes=1000-1999").header("x-vela-purpose", "cache block=0-0 for=test").send().await.unwrap();
    assert_eq!(res.bytes().await.unwrap().len(), 1000);
    settle().await;
    // An open-ended read the client walks away from after the first chunk.
    let mut open = rig.http.get(format!("{}{path}", rig.url)).header(header::RANGE, "bytes=0-").send().await.unwrap();
    assert!(open.chunk().await.unwrap().is_some());
    drop(open);
    settle().await;

    let (_, log) = rig.admin("GET", &format!("/admin/log?pw={id}&kind=media&limit=10"), None).await;
    let rows = log["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 2, "{log}");
    let (walked, bounded) = (&rows[0], &rows[1]);
    assert_eq!(bounded["range"], "bytes=1000-1999", "{bounded}");
    assert_eq!(bounded["contentRange"], format!("bytes 1000-1999/{FILE_LEN}"));
    assert_eq!(bounded["purpose"], "cache block=0-0 for=test");
    assert_eq!(bounded["closedBy"], "complete", "{bounded}");
    assert_eq!(walked["range"], "bytes=0-");
    assert!(walked["purpose"].is_null());
    assert_eq!(walked["closedBy"], "client", "{walked}");
    assert!(walked["bytes"].as_u64().unwrap() < FILE_LEN as u64, "{walked}");
    assert_ne!(walked["reqId"], bounded["reqId"]);
}
#[tokio::test]
async fn a_max_file_bitrate_does_not_slow_the_password_down() {
    let rig = rig().await;
    // An 8 Mbps password: the apps only offer it files up to 8 Mbps, but what it plays goes at full speed.
    let pw = rig.add("Slow files", Some(8.0), false).await;
    let path = rig.media_path(&pw).await;
    let start = Instant::now();
    let body = rig.http.get(format!("{}{path}", rig.url)).send().await.unwrap().bytes().await.unwrap();
    assert_eq!(body.len(), FILE_LEN);
    assert!(start.elapsed() < Duration::from_millis(1500), "took {:?}", start.elapsed());
}

#[tokio::test]
async fn the_tunnel_limit_holds_every_stream_together() {
    let rig = rig().await;
    let (_, state) = rig.admin("GET", "/admin/state", None).await;
    assert_eq!(state["tunnelLimitMbps"], 500.0, "500 Mbps to start");
    // 8 Mbps = 1 MB/s for the whole tunnel. Two passwords fetch 3 MB each: the first 3 MB go at once (the burst),
    // the other 3 MB take about 3 s, shared between them.
    let (status, _) = rig.admin("PUT", "/admin/limit", Some(json!({ "mbps": 8 }))).await;
    assert_eq!(status, StatusCode::OK);
    let (a, b) = (rig.add("A", None, false).await, rig.add("B", None, false).await);
    let (pa, pb) = (rig.media_path(&a).await, rig.media_path(&b).await);
    let start = Instant::now();
    let (ra, rb) = tokio::join!(
        async { rig.http.get(format!("{}{pa}", rig.url)).send().await.unwrap().bytes().await.unwrap().len() },
        async { rig.http.get(format!("{}{pb}", rig.url)).send().await.unwrap().bytes().await.unwrap().len() },
    );
    let took = start.elapsed();
    assert_eq!((ra, rb), (FILE_LEN, FILE_LEN));
    assert!(took >= Duration::from_millis(2400), "the limit didn't hold: {took:?}");
    assert!(took < Duration::from_secs(7), "too slow: {took:?}");
}

#[tokio::test]
async fn changing_the_tunnel_limit_applies_to_streams_already_playing() {
    let rig = rig().await;
    rig.admin("PUT", "/admin/limit", Some(json!({ "mbps": 0.8 }))).await; // 100 KB/s: 3 MB would take half a minute
    let pw = rig.add("Sam", None, false).await;
    let path = rig.media_path(&pw).await;
    let res = rig.http.get(format!("{}{path}", rig.url)).send().await.unwrap();
    let (status, _) = rig.admin("PUT", "/admin/limit", Some(json!({ "mbps": null }))).await;
    assert_eq!(status, StatusCode::OK);
    let start = Instant::now();
    assert_eq!(res.bytes().await.unwrap().len(), FILE_LEN);
    assert!(start.elapsed() < Duration::from_millis(1500), "{:?}", start.elapsed());
    let (_, state) = rig.admin("GET", "/admin/state", None).await;
    assert!(state["tunnelLimitMbps"].is_null());
    // Not a number of megabits: refused.
    let (status, _) = rig.admin("PUT", "/admin/limit", Some(json!({ "mbps": -5 }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}
#[tokio::test]
async fn old_real_debrid_downloads_tell_the_app_to_update() {
    let rig = rig().await;
    let plain = rig.add("Plain", None, false).await;
    let trusted = rig.add("Trusted", None, true).await;
    // Real-Debrid's API, with the password as the Bearer token.
    assert_eq!(rig.get("/rest/1.0/user", &plain).send().await.unwrap().status(), 200);
    assert_eq!(rig.get("/rest/1.0/torrents", "wrong-password").send().await.unwrap().status(), 401);
    // The torrent calls older versions downloaded with answer with a message those versions show as it is.
    for pw in [&plain, &trusted] {
        let res = rig.get("/rest/1.0/torrents", pw).send().await.unwrap();
        assert_eq!(res.status(), 410);
        let body: Value = res.json().await.unwrap();
        assert_eq!(body["error"]["code"], "downloads_moved");
        assert_eq!(body["error"]["message"], "Downloads now save to your device. Update Vela to download.");
        let res = rig.http.post(format!("{}/rest/1.0/torrents/addMagnet", rig.url)).bearer_auth(pw).form(&[("magnet", "magnet:?xt=urn:btih:abc")]).send().await.unwrap();
        assert_eq!(res.status(), 410);
    }
    // Anything outside the short list is still refused.
    assert_eq!(rig.get("/rest/1.0/settings", &trusted).send().await.unwrap().status(), 403);
    // So is a list that includes files Real-Debrid doesn't have (no `nodownloadlinks`).
    let all = |pw: &str| rig.http.get(rig.list_url(pw, "sort=qualitysize|debridoptions=nocatalog", "tt0111161"));
    assert_eq!(all(&trusted).send().await.unwrap().status(), 410);
    // Streaming what is cached needs no permission.
    assert_eq!(rig.http.get(rig.list_url(&plain, "debridoptions=nodownloadlinks,nocatalog", "tt0111161")).send().await.unwrap().status(), 200);
}

/// The claims inside a media link (`/m/<token>/<name>`).
fn link_claims(path: &str) -> Value {
    use base64::Engine;
    let token = path.strip_prefix("/m/").unwrap().split('/').next().unwrap();
    let body = token.split('.').next().unwrap();
    serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(body).unwrap()).unwrap()
}

#[tokio::test]
async fn download_links_need_the_permission_and_last_a_week() {
    let rig = rig().await;
    let plain = rig.add("Plain", None, false).await;
    let trusted = rig.add("Trusted", None, true).await;
    let hello: Value = rig.get("/v1/hello", &trusted).send().await.unwrap().json().await.unwrap();
    assert_eq!(hello["offlineDownloads"], true);
    // Without the permission there is no download link, but streaming still works.
    let res = rig.http.get(format!("{}?dl=1", rig.link(&plain).await)).send().await.unwrap();
    assert_eq!(res.status(), 403);
    assert_eq!(res.json::<Value>().await.unwrap()["error"]["code"], "downloads_not_allowed");
    let stream = rig.media_path(&plain).await;
    assert!(link_claims(&stream).get("k").is_none());
    assert_eq!(rig.http.get(format!("{}{stream}", rig.url)).send().await.unwrap().bytes().await.unwrap().len(), FILE_LEN);
    // With it, the link says it is a download and lasts a week, not a day.
    let path = rig.download_path(&trusted).await;
    let claims = link_claims(&path);
    assert_eq!(claims["k"], "dl");
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
    let life = claims["exp"].as_u64().unwrap() - now;
    assert!((7 * 24 * 3600 - 60..=7 * 24 * 3600).contains(&life), "{life}");
    // It resumes from where it stopped, like any media link.
    let res = rig.http.get(format!("{}{path}", rig.url)).header(header::RANGE, "bytes=1000000-").send().await.unwrap();
    assert_eq!(res.status(), 206);
    assert_eq!(res.bytes().await.unwrap()[..], file_bytes()[1_000_000..]);
    // A stream link from a password that may download isn't a download.
    assert!(link_claims(&rig.media_path(&trusted).await).get("k").is_none());
}

#[tokio::test]
async fn downloads_are_counted_and_written_down_apart_from_streams() {
    let rig = rig().await;
    rig.admin("PUT", "/admin/limit", Some(json!({ "mbps": 0.8 }))).await; // 100 KB/s, so the download stays open
    let pw = rig.add("Sam", None, true).await;
    let path = rig.download_path(&pw).await;
    let res = rig.http.get(format!("{}{path}", rig.url)).send().await.unwrap();
    assert_eq!(res.status(), 200);
    settle().await;
    tokio::time::sleep(Duration::from_millis(1200)).await; // a sample of the live second
    let (_, live) = rig.admin("GET", "/admin/live", None).await;
    assert_eq!(live["openDownloads"], 1, "{live}");
    assert_eq!(live["openStreams"], 0, "{live}");
    assert_eq!(live["streams"][0]["download"], true);
    let id = live["streams"][0]["pw"].as_str().unwrap().to_string();
    assert_eq!(live["byPw"][&id]["downloads"], 1, "{live}");
    assert_eq!(live["byPw"][&id]["streams"], 0, "{live}");
    drop(res);
    settle().await;
    let (_, log) = rig.admin("GET", "/admin/log?limit=50", None).await;
    let kinds: Vec<&str> = log["rows"].as_array().unwrap().iter().filter_map(|r| r["kind"].as_str()).collect();
    assert!(kinds.contains(&"download") && kinds.contains(&"download-link"), "{kinds:?}");
    assert!(!kinds.contains(&"media"), "{kinds:?}");
}

#[tokio::test]
async fn turning_downloads_off_ends_running_downloads() {
    let rig = rig().await;
    rig.admin("PUT", "/admin/limit", Some(json!({ "mbps": 0.8 }))).await; // 100 KB/s: 3 MB would take half a minute
    let pw = rig.add("Sam", None, true).await;
    let path = rig.download_path(&pw).await;
    let mut res = rig.http.get(format!("{}{path}", rig.url)).send().await.unwrap();
    assert!(res.chunk().await.unwrap().is_some());
    let (_, state) = rig.admin("GET", "/admin/state", None).await;
    let id = state["passwords"][0]["id"].as_str().unwrap().to_string();
    rig.admin("PATCH", &format!("/admin/passwords/{id}"), Some(json!({ "allowDownloads": false }))).await;
    let start = Instant::now();
    let mut got = 0;
    while let Ok(Some(chunk)) = res.chunk().await {
        got += chunk.len();
    }
    assert!(got < FILE_LEN, "the download kept going");
    assert!(start.elapsed() < Duration::from_secs(5), "{:?}", start.elapsed());
    // The same link no longer works, and no new one is handed out.
    assert_eq!(rig.http.get(format!("{}{path}", rig.url)).send().await.unwrap().status(), 403);
    assert_eq!(rig.http.get(format!("{}?dl=1", rig.link(&pw).await)).send().await.unwrap().status(), 403);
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
    let ok = "debridoptions=nodownloadlinks";
    let at = |kind: &str, id: &str| format!("{}/{ok}|realdebrid={pw}/stream/{kind}/{id}", rig.url);
    assert_eq!(rig.http.get(at("movie", "tt0111161.json")).send().await.unwrap().status(), 200);
    assert_eq!(rig.http.get(at("movie", "tt0111161")).send().await.unwrap().status(), 404, "needs .json");
    assert_eq!(rig.http.get(at("series", "tt0111161:1.json")).send().await.unwrap().status(), 400);
    assert_eq!(rig.http.get(at("music", "tt0111161.json")).send().await.unwrap().status(), 400);
    assert_eq!(rig.http.get(at("movie", "not-a-title.json")).send().await.unwrap().status(), 400);
}

#[tokio::test]
async fn https_and_plain_http_share_the_port() {
    let rig = rig_with(true).await;
    let pw = rig.add("Sam", None, false).await;
    assert!(rig.url.starts_with("https://"));
    assert_eq!(rig.get("/v1/hello", &pw).send().await.unwrap().status(), 200);
    // The same port over plain http still answers this PC (and the home network).
    let plain = reqwest::Client::new();
    let res = plain.get(format!("{}/v1/hello", rig.plain)).bearer_auth(&pw).send().await.unwrap();
    assert_eq!(res.status(), 200);
}

#[tokio::test]
async fn links_follow_the_scheme_the_client_used() {
    let rig = rig_with(true).await;
    let pw = rig.add("Sam", None, false).await;
    // Over https: the links in the list lead back over https, and so does the redirect to the video.
    let secure = rig.http.get(rig.list_url(&pw, "debridoptions=nodownloadlinks", "tt0111161")).send().await.unwrap().text().await.unwrap();
    assert!(secure.contains(&format!("{}/resolve/realdebrid/{pw}/", rig.url)), "{secure}");
    let path = rig.media_path(&pw).await; // fails unless the redirect stays on https://...
    let seek = rig.http.get(format!("{}{path}", rig.url)).header(header::RANGE, "bytes=10-19").send().await.unwrap();
    assert_eq!(seek.status(), 206);
    // Over plain http: they stay plain.
    let plain = reqwest::Client::new();
    let list_url = rig.list_url(&pw, "debridoptions=nodownloadlinks", "tt0111161").replacen(&rig.url, &rig.plain, 1);
    let text = plain.get(list_url).send().await.unwrap().text().await.unwrap();
    assert!(text.contains(&format!("{}/resolve/realdebrid/{pw}/", rig.plain)), "{text}");
}

#[tokio::test]
async fn without_a_certificate_https_is_not_offered() {
    let rig = rig_with(false).await;
    let https = rig.url.replacen("http://", "https://", 1);
    assert!(rig.http.get(format!("{https}/v1/hello")).send().await.is_err());
    // The failed attempt doesn't disturb the plain port.
    assert_eq!(rig.http.get(format!("{}/", rig.url)).send().await.unwrap().status(), 200);
}

/// What a Vela app sends with every call so the tunnel can tell devices apart.
fn device_header(id: &str, model: &str) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(serde_json::to_vec(&json!({
        "id": id, "name": "Sam's iPhone", "model": model, "platform": "ios", "os": "iOS 26.1", "app": "1.12.0",
        "ram": 12_000_000_000u64, "screen": "1206x2622@3", "extra": { "lowPower": false }
    })).unwrap())
}

/// The recorder writes in batches twice a second.
async fn settle() {
    tokio::time::sleep(Duration::from_millis(1500)).await;
}

#[tokio::test]
async fn the_admin_page_sees_open_streams_every_second_and_any_stretch_of_time() {
    let rig = rig().await;
    let pw = rig.add("Sam", None, false).await;
    let (_, state) = rig.admin("GET", "/admin/state", None).await;
    let id = state["passwords"][0]["id"].as_str().unwrap().to_string();
    let device = device_header("8F3A9C2E-1B7D-4E55-A0C1-5D2E9B7A41F0", "iPhone18,1");
    assert_eq!(rig.get("/v1/hello", &pw).header("x-vela-device", &device).send().await.unwrap().status(), 200);
    let list: Value = rig.http.get(rig.list_url(&pw, "debridoptions=nodownloadlinks", "tt0111161")).header("x-vela-device", &device).send().await.unwrap().json().await.unwrap();
    let link = list["streams"][0]["url"].as_str().unwrap().to_string();
    let res = rig.http.get(&link).header("x-vela-device", &device).send().await.unwrap();
    let path = res.headers()[header::LOCATION].to_str().unwrap().replacen(&rig.url, "", 1);

    // Nobody is streaming yet.
    let (status, live) = rig.admin("GET", "/admin/live", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(live["openStreams"], 0, "{live}");

    // Open a video and read only the first bytes, leaving the stream open: it is listed with its file and device.
    let mut video = rig.http.get(format!("{}{path}", rig.url)).send().await.unwrap();
    let first = video.chunk().await.unwrap().expect("a first chunk");
    assert!(!first.is_empty());
    let (_, live) = rig.admin("GET", "/admin/live", None).await;
    assert_eq!(live["openStreams"], 1, "{live}");
    let open = &live["streams"][0];
    assert_eq!(open["pw"], id.as_str());
    assert_eq!(open["device"], "8F3A9C2E-1B7D-4E55-A0C1-5D2E9B7A41F0");
    assert!(open["file"].as_str().unwrap().len() > 2, "{open}");
    assert!(open["firstByteMs"].is_number() && open["bytes"].as_u64().unwrap() > 0, "{open}");

    // Reading the rest closes it, and it is no longer listed. Its timings are written down as numbers.
    while video.chunk().await.unwrap().is_some() {}
    drop(video);
    settle().await;
    let (_, live) = rig.admin("GET", "/admin/live", None).await;
    assert_eq!(live["openStreams"], 0, "{live}");

    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
    let (status, series) = rig.admin("GET", &format!("/admin/series?from={}&to={}&bucket=1000&split=true", now - 60_000, now + 2000), None).await;
    assert_eq!(status, StatusCode::OK);
    let total = |key: &str| series[key].as_array().unwrap().iter().map(|v| v.as_u64().unwrap()).sum::<u64>();
    assert!(total("requests") >= 4, "{series}");
    assert_eq!(series["bucketMs"], 1000);
    assert!(series["byPw"].is_object());

    let (status, insights) = rig.admin("GET", &format!("/admin/insights?from={}&to={}&tz=0", now - 60_000, now + 2000), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(insights["latency"]["streams"], 1, "{insights}");
    assert!(insights["files"][0]["bytes"].as_u64().unwrap() >= FILE_LEN as u64, "{insights}");

    // The log can be narrowed to the video calls, and a search is text, not part of the query.
    let (_, log) = rig.admin("GET", &format!("/admin/log?pw={id}&kind=media&limit=10"), None).await;
    assert_eq!(log["rows"].as_array().unwrap().len(), 1, "{log}");
    assert!(log["rows"][0]["firstByteMs"].is_number());
    let (status, none) = rig.admin("GET", "/admin/log?q=%27%20OR%201%3D1%20--&limit=10", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(none["rows"].as_array().unwrap().is_empty(), "{none}");

    // Like the rest of the admin calls, these need the local header.
    let bare = rig.http.get(format!("{}/admin/live", rig.url)).send().await.unwrap();
    assert_eq!(bare.status(), StatusCode::FORBIDDEN);
}
#[tokio::test]
async fn every_call_is_written_down_with_who_made_it() {
    let rig = rig().await;
    let pw = rig.add("Sam", None, false).await;
    let (_, state) = rig.admin("GET", "/admin/state", None).await;
    let id = state["passwords"][0]["id"].as_str().unwrap().to_string();
    let device = device_header("8F3A9C2E-1B7D-4E55-A0C1-5D2E9B7A41F0", "iPhone18,1");

    assert_eq!(rig.get("/v1/hello", &pw).header("x-vela-device", &device).send().await.unwrap().status(), 200);
    let list: Value = rig.http.get(rig.list_url(&pw, "debridoptions=nodownloadlinks", "tt0111161")).header("x-vela-device", &device).send().await.unwrap().json().await.unwrap();
    let link = list["streams"][0]["url"].as_str().unwrap().to_string();
    let res = rig.http.get(&link).header("x-vela-device", &device).send().await.unwrap();
    assert_eq!(res.status(), 302);
    let path = res.headers()[header::LOCATION].to_str().unwrap().replacen(&rig.url, "", 1);
    // The player fetches the video with no headers of its own: the link remembers which device it was made for.
    assert_eq!(rig.http.get(format!("{}{path}", rig.url)).send().await.unwrap().bytes().await.unwrap().len(), FILE_LEN);
    // A call with a wrong password is written down too.
    assert_eq!(rig.get("/v1/hello", "wrong-password").send().await.unwrap().status(), 401);
    settle().await;

    let (status, overview) = rig.admin("GET", "/admin/stats?range=24h", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(overview["totals"]["requests"], 4, "{overview}");
    assert_eq!(overview["totals"]["denied"], 1);
    assert_eq!(overview["totals"]["devices"], 1);

    let (_, detail) = rig.admin("GET", &format!("/admin/stats/{id}?range=24h"), None).await;
    let dev = &detail["devices"][0];
    assert_eq!(dev["id"], "8F3A9C2E-1B7D-4E55-A0C1-5D2E9B7A41F0");
    assert_eq!(dev["info"]["model"], "iPhone18,1");
    assert_eq!(dev["info"]["os"], "iOS 26.1");
    assert_eq!(dev["info"]["extra"]["lowPower"], false);
    let counted = dev["bytes"].as_i64().unwrap();
    assert!((FILE_LEN as i64..FILE_LEN as i64 + 10_000).contains(&counted), "the video's bytes (and the small file list) are counted against the device: {counted}");
    assert_eq!(detail["ips"][0]["ip"], "127.0.0.1");
    assert!(detail["titles"].to_string().contains("movie/tt0111161"), "{detail}");
    let kinds = detail["kinds"].to_string();
    assert!(kinds.contains("media") && kinds.contains("resolve") && kinds.contains("list") && kinds.contains("hello"), "{kinds}");
    let (_, recent) = rig.admin("GET", &format!("/admin/recent?pw={id}&limit=20"), None).await;
    assert!(recent.as_array().unwrap().iter().all(|r| r["device"] == "8F3A9C2E-1B7D-4E55-A0C1-5D2E9B7A41F0"), "{recent}");
}

#[tokio::test]
async fn a_device_limit_keeps_a_password_to_its_devices() {
    let rig = rig().await;
    let (status, made) = rig.admin("POST", "/admin/passwords", Some(json!({ "nickname": "Sam", "maxDevices": 1 }))).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let pw = made["password"].as_str().unwrap().to_string();
    let id = made["entry"]["id"].as_str().unwrap().to_string();
    let (a, b) = (device_header("aaaaaaaa-0000-0000-0000-000000000001", "iPhone17,1"), device_header("bbbbbbbb-0000-0000-0000-000000000002", "iPhone16,1"));
    let hello = |h: Option<&str>| {
        let mut req = rig.get("/v1/hello", &pw);
        if let Some(h) = h {
            req = req.header("x-vela-device", h.to_string());
        }
        req.send()
    };
    assert_eq!(hello(Some(&a)).await.unwrap().status(), 200);
    settle().await;
    assert_eq!(hello(Some(&a)).await.unwrap().status(), 200, "the first device keeps its place");
    let other = hello(Some(&b)).await.unwrap();
    assert_eq!(other.status(), 403);
    assert_eq!(other.json::<Value>().await.unwrap()["error"]["code"], "device_limit");
    let unknown = hello(None).await.unwrap();
    assert_eq!(unknown.status(), 403);
    assert_eq!(unknown.json::<Value>().await.unwrap()["error"]["code"], "device_required");

    // Freeing the first device's place lets the other one in.
    let (status, _) = rig.admin("DELETE", &format!("/admin/devices/{id}/aaaaaaaa-0000-0000-0000-000000000001"), None).await;
    assert_eq!(status, StatusCode::OK);
    settle().await;
    assert_eq!(hello(Some(&b)).await.unwrap().status(), 200);
    settle().await;
    assert_eq!(hello(Some(&a)).await.unwrap().status(), 403, "and now the first one is the one left out");
}

#[tokio::test]
async fn the_admin_page_is_served_safely_and_signs_in() {
    let rig = rig().await;
    let page = rig.http.get(format!("{}/admin", rig.url)).send().await.unwrap();
    assert_eq!(page.status(), 200);
    assert!(page.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap().contains("default-src 'none'"));
    assert_eq!(page.headers()[header::X_FRAME_OPTIONS], "DENY");
    assert!(page.text().await.unwrap().contains("Vela Tunnel"));
    // Another name for this PC (a web page's own domain pointed here) gets nothing.
    let rebound = rig.http.get(format!("{}/admin", rig.url)).header(header::HOST, "evil.example:8000").send().await.unwrap();
    assert_eq!(rebound.status(), 403);

    // The admin password: too short is refused, then it signs in and sets a cookie that script can't read.
    let (status, _) = rig.admin("PUT", "/admin/password", Some(json!({ "password": "short" }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = rig.admin("PUT", "/admin/password", Some(json!({ "password": "a long admin password" }))).await;
    assert_eq!(status, StatusCode::OK);
    let login = |password: &str| rig.http.post(format!("{}/admin/login", rig.url)).json(&json!({ "password": password })).send();
    assert_eq!(login("not the password").await.unwrap().status(), 401);
    let ok = login("a long admin password").await.unwrap();
    assert_eq!(ok.status(), 200);
    let cookie = ok.headers()[header::SET_COOKIE].to_str().unwrap().to_string();
    assert!(cookie.starts_with("vela_admin=") && cookie.contains("HttpOnly") && cookie.contains("SameSite=Strict"), "{cookie}");
    assert!(!cookie.contains("a long admin password"));
    // "Allow from anywhere" needs HTTPS.
    let (status, body) = rig.admin("PUT", "/admin/remote", Some(json!({ "enabled": true }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["error"]["message"].as_str().unwrap().contains("HTTPS"), "{body}");
}

#[tokio::test]
async fn deleting_a_password_deletes_what_was_recorded_about_it() {
    let rig = rig().await;
    let pw = rig.add("Gone", None, false).await;
    let (_, state) = rig.admin("GET", "/admin/state", None).await;
    let id = state["passwords"][0]["id"].as_str().unwrap().to_string();
    let device = device_header("cccccccc-0000-0000-0000-000000000003", "iPhone15,4");
    assert_eq!(rig.get("/v1/hello", &pw).header("x-vela-device", &device).send().await.unwrap().status(), 200);
    settle().await;
    let (_, before) = rig.admin("GET", &format!("/admin/stats/{id}?range=24h"), None).await;
    assert_eq!(before["devices"].as_array().unwrap().len(), 1);
    rig.admin("DELETE", &format!("/admin/passwords/{id}"), None).await;
    settle().await;
    let (_, after) = rig.admin("GET", "/admin/stats?range=24h", None).await;
    assert_eq!(after["totals"]["requests"], 0);
    assert_eq!(after["totals"]["devices"], 0);
}

// ---- updating from the admin page

/// A tunnel whose "installed program" is a copy of the one just built, in a scratch folder, trusting `trusted`.
async fn update_rig(trusted: &ed25519_dalek::SigningKey) -> (Rig, std::path::PathBuf) {
    let fake = fake_upstream().await;
    let dir = std::env::temp_dir().join(format!("vela-tunnel-e2e-{}", vela_tunnel::config::generate_password()));
    let store = Store::open(dir.clone()).unwrap();
    store.set_rd_key(KEY).unwrap();
    let folder = std::env::temp_dir().join(format!("vela-installed-{}", vela_tunnel::config::generate_password()));
    std::fs::create_dir_all(&folder).unwrap();
    let exe = folder.join("vela-tunnel.exe");
    std::fs::copy(env!("CARGO_BIN_EXE_vela-tunnel"), &exe).unwrap();
    let settings = vela_tunnel::update::UpdateSettings { public_key: trusted.verifying_key().to_bytes(), exe, restart: false };
    let state = AppState::new_with(store, Upstream::with_bases(&fake, &format!("{fake}/rest/1.0")), settings).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = listener.local_addr().unwrap();
    tokio::spawn(server::serve(listener, state));
    let rig = Rig {
        url: format!("http://{host}"), plain: format!("http://{host}"), fake,
        http: reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap(), dir,
    };
    (rig, folder)
}

impl Rig {
    async fn upload(&self, query: &str, body: Vec<u8>) -> (StatusCode, Value) {
        let res = self.http.post(format!("{}/admin/update{query}", self.url)).header("x-vela-admin", "1")
            .header(header::CONTENT_TYPE, "application/octet-stream").body(body).send().await.unwrap();
        (StatusCode::from_u16(res.status().as_u16()).unwrap(), res.json().await.unwrap_or(Value::Null))
    }
}

fn built_exe() -> Vec<u8> {
    std::fs::read(env!("CARGO_BIN_EXE_vela-tunnel")).unwrap()
}

#[tokio::test]
async fn a_signed_update_installs_keeps_the_old_version_and_rolls_back() {
    let owner = ed25519_dalek::SigningKey::from_bytes(&[7u8; 32]);
    let (rig, folder) = update_rig(&owner).await;
    let installed = folder.join("vela-tunnel.exe");
    let old = folder.join("vela-tunnel.old.exe");
    let bundle = vela_tunnel::update::sign(&built_exe(), &owner);

    // The same version as the one running isn't an update unless the viewer says so.
    let (status, body) = rig.upload("", bundle.clone()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["error"]["message"].as_str().unwrap().contains("already"), "{body}");
    assert!(!old.exists() && !folder.join("vela-tunnel.new.exe").exists(), "nothing was left behind");

    let (status, body) = rig.upload("?allowOlder=true", bundle).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(body["restarting"], false);
    assert!(old.exists(), "the program that was running is kept");
    assert_eq!(std::fs::read(&installed).unwrap(), built_exe());
    let (_, state) = rig.admin("GET", "/admin/state", None).await;
    assert_eq!(state["update"]["rollbackAvailable"], true);

    let (status, _) = rig.admin("POST", "/admin/update/rollback", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(installed.exists() && old.exists(), "rolling back swaps the two, so it can be undone");
    std::fs::remove_dir_all(folder).ok();
}

#[tokio::test]
async fn an_update_the_owner_did_not_sign_is_never_installed() {
    let owner = ed25519_dalek::SigningKey::from_bytes(&[7u8; 32]);
    let stranger = ed25519_dalek::SigningKey::from_bytes(&[9u8; 32]);
    let (rig, folder) = update_rig(&owner).await;
    let before = std::fs::read(folder.join("vela-tunnel.exe")).unwrap();

    let exe = built_exe();
    let mut tampered = vela_tunnel::update::sign(&exe, &owner);
    tampered[2000] ^= 0xff;
    let attempts: Vec<(&str, Vec<u8>)> = vec![
        ("signed by someone else", vela_tunnel::update::sign(&exe, &stranger)),
        ("changed after signing", tampered),
        ("no signature at all", exe.clone()),
        ("nothing", Vec::new()),
    ];
    for (what, file) in attempts {
        let (status, body) = rig.upload("?allowOlder=true", file).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{what}: {body}");
    }
    assert_eq!(std::fs::read(folder.join("vela-tunnel.exe")).unwrap(), before, "the installed program is untouched");
    assert!(!folder.join("vela-tunnel.old.exe").exists() && !folder.join("vela-tunnel.new.exe").exists());
    std::fs::remove_dir_all(folder).ok();
}

#[tokio::test]
async fn a_signed_program_that_cannot_run_is_not_installed() {
    let owner = ed25519_dalek::SigningKey::from_bytes(&[7u8; 32]);
    let (rig, folder) = update_rig(&owner).await;
    let before = std::fs::read(folder.join("vela-tunnel.exe")).unwrap();
    // Signed properly, but not a working program: it fails its self-test, so nothing is replaced.
    let mut junk = b"MZ".to_vec();
    junk.extend((0..5000u32).map(|i| (i % 253) as u8));
    let (status, body) = rig.upload("?allowOlder=true", vela_tunnel::update::sign(&junk, &owner)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(std::fs::read(folder.join("vela-tunnel.exe")).unwrap(), before);
    assert!(!folder.join("vela-tunnel.new.exe").exists(), "the staged copy is removed");
    std::fs::remove_dir_all(folder).ok();
}