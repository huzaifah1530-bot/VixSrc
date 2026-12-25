//! Everything the tunnel records about how it is used, and the questions the admin page asks of it.
//!
//! One SQLite file (`analytics.db`) next to the settings. Writes go through a channel to a thread that stores
//! them in batches, so a request never waits for the disk. What is kept:
//!   - `requests`: one row per call (time, password, device, IP address, what it was, result, bytes, duration).
//!     Kept 30 days.
//!   - `samples`: every second, how many bytes each password sent and how many streams it had open (only seconds
//!     with something going on). The bandwidth graphs come from these, so they are right while a stream is still
//!     running. After two days a minute is kept as one row (`secs` = 60), and everything is kept a year.
//!   - `devices` and `ips`: for each password, every device and address it has been used from, with when it was
//!     first and last seen.

use crate::device::DeviceInfo;
use anyhow::{Context, Result};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const KEEP_REQUESTS_DAYS: i64 = 30;
const KEEP_SAMPLES_DAYS: i64 = 400;
/// Samples older than this are merged into one row a minute.
const COMPACT_AFTER_MS: i64 = 2 * 86_400_000;
const COMPACT_BUCKET_MS: i64 = 60_000;
/// No chart asks for more bars than this.
const MAX_BARS: i64 = 2000;
/// At most this many refused calls per address per minute are written down, so a flood can't fill the disk.
const DENIED_PER_MINUTE: u32 = 20;

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// One call to the tunnel.
#[derive(Default)]
pub struct Request {
    pub ts: i64,
    /// The password's id, or "-" when it wasn't a known one.
    pub pw: String,
    pub device: Option<String>,
    pub ip: String,
    /// hello, list, resolve, media, rd or denied.
    pub kind: &'static str,
    /// What it was for: a title, a file name, a Real-Debrid call.
    pub detail: Option<String>,
    pub status: u16,
    pub bytes: u64,
    pub ms: u64,
    /// Video only: how long Real-Debrid took to start answering, and how long the stream then spent waiting for
    /// Real-Debrid and for the client. Together they say where a slow stream loses its time.
    pub first_byte_ms: u64,
    pub up_wait_ms: u64,
    pub client_wait_ms: u64,
    /// Video only: the `Range` the client asked for and the `Content-Range` Real-Debrid answered with, so repeated
    /// bytes can be found.
    pub range: Option<String>,
    pub content_range: Option<String>,
    /// The stream's number while it was open (the admin page's "Streaming now" id).
    pub req_id: u64,
    /// What the client says the request is for (`X-Vela-Purpose`), e.g. which part of the app reads the file.
    pub purpose: Option<String>,
    /// Video only: who ended the stream (`client`, `upstream`, `tunnel` or `complete`) and why.
    pub closed_by: Option<&'static str>,
    pub close_reason: Option<String>,
}

enum Event {
    Request(Request),
    Device { pw: String, ts: i64, info: DeviceInfo },
    Sample { ts: i64, pw: String, bytes: u64, streams: u32, secs: i64 },
    Purge(String),
    Forget { pw: String, device: String },
}

pub struct Analytics {
    db: Arc<Mutex<Connection>>,
    tx: Sender<Event>,
    denied: Mutex<HashMap<String, (i64, u32)>>,
}

/// The stretch of time a graph covers and how wide each bar is.
#[derive(Clone, Copy)]
pub struct Span {
    pub since: i64,
    pub until: i64,
    pub bucket: i64,
}

impl Span {
    pub fn parse(range: &str) -> Span {
        // How far back, and how wide each bar is, in seconds. Bandwidth is sampled every second.
        let (back, bucket): (i64, i64) = match range {
            "1m" => (60, 1),
            "5m" => (5 * 60, 1),
            "10m" => (10 * 60, 2),
            "15m" => (15 * 60, 3),
            "30m" => (30 * 60, 5),
            "1h" => (3600, 10),
            "6h" => (6 * 3600, 60),
            "7d" => (7 * 86_400, 1800),
            "30d" => (30 * 86_400, 7200),
            _ => (86_400, 300), // 24h
        };
        let until = now_ms();
        Span { since: until - back * 1000, until, bucket: bucket * 1000 }
    }

    /// An arbitrary window (what the timeline asks for while it is dragged around). The bars are never narrower
    /// than what was recorded for that time, and there are never more than `MAX_BARS` of them.
    pub fn window(from: i64, to: i64, bucket: i64) -> Span {
        let now = now_ms();
        let until = to.min(now).max(1);
        let since = from.min(until - 1000).max(0);
        let mut bucket = bucket.max(1000) / 1000 * 1000;
        // Old samples were merged into minutes, so a narrower bar than that would be mostly empty.
        if since < now - COMPACT_AFTER_MS {
            bucket = bucket.max(COMPACT_BUCKET_MS);
        }
        let needed = (until - since + MAX_BARS - 1) / MAX_BARS;
        if bucket < needed {
            bucket = (needed + 999) / 1000 * 1000;
        }
        Span { since, until, bucket }
    }

    fn first(&self) -> i64 {
        self.since / self.bucket * self.bucket
    }

    fn len(&self) -> usize {
        ((self.until - self.first()) / self.bucket + 1).max(1) as usize
    }
}
impl Analytics {
    pub fn open(path: &Path) -> Result<Arc<Analytics>> {
        let conn = Connection::open(path).with_context(|| format!("opening {}", path.display()))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             CREATE TABLE IF NOT EXISTS requests (
               ts INTEGER NOT NULL, pw TEXT NOT NULL, device TEXT, ip TEXT NOT NULL, kind TEXT NOT NULL,
               detail TEXT, status INTEGER NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, ms INTEGER NOT NULL DEFAULT 0,
               first_byte_ms INTEGER NOT NULL DEFAULT 0, up_wait_ms INTEGER NOT NULL DEFAULT 0, client_wait_ms INTEGER NOT NULL DEFAULT 0,
               range TEXT, content_range TEXT, req_id INTEGER NOT NULL DEFAULT 0, purpose TEXT, closed_by TEXT, close_reason TEXT);
             CREATE INDEX IF NOT EXISTS requests_ts ON requests(ts);
             CREATE INDEX IF NOT EXISTS requests_pw_ts ON requests(pw, ts);
             CREATE TABLE IF NOT EXISTS samples (ts INTEGER NOT NULL, pw TEXT NOT NULL, bytes INTEGER NOT NULL, streams INTEGER NOT NULL, secs INTEGER NOT NULL DEFAULT 10);
             CREATE INDEX IF NOT EXISTS samples_ts ON samples(ts, pw);
             CREATE TABLE IF NOT EXISTS devices (
               pw TEXT NOT NULL, id TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL,
               info TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (pw, id));
             CREATE TABLE IF NOT EXISTS ips (
               pw TEXT NOT NULL, ip TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL,
               requests INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (pw, ip));",
        )?;
        // Databases made by earlier versions get the newer columns. (Samples then were taken every 10 seconds.)
        for alter in [
            "ALTER TABLE requests ADD COLUMN first_byte_ms INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE requests ADD COLUMN up_wait_ms INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE requests ADD COLUMN client_wait_ms INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE samples ADD COLUMN secs INTEGER NOT NULL DEFAULT 10",
            "ALTER TABLE requests ADD COLUMN range TEXT",
            "ALTER TABLE requests ADD COLUMN content_range TEXT",
            "ALTER TABLE requests ADD COLUMN req_id INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE requests ADD COLUMN purpose TEXT",
            "ALTER TABLE requests ADD COLUMN closed_by TEXT",
            "ALTER TABLE requests ADD COLUMN close_reason TEXT",
        ] {
            let _ = conn.execute(alter, []); // "duplicate column" when it is already there
        }
        let db = Arc::new(Mutex::new(conn));
        let (tx, rx) = channel();
        let writer_db = db.clone();
        std::thread::Builder::new().name("analytics-writer".into()).spawn(move || writer(writer_db, rx)).context("starting the recorder")?;
        Ok(Arc::new(Analytics { db, tx, denied: Mutex::new(HashMap::new()) }))
    }

    // ---- recording (never blocks)

    pub fn request(&self, r: Request) {
        if r.kind == "denied" && !self.allow_denied(&r.ip, r.ts) {
            return;
        }
        let _ = self.tx.send(Event::Request(r));
    }

    fn allow_denied(&self, ip: &str, ts: i64) -> bool {
        let minute = ts / 60_000;
        let mut map = self.denied.lock().unwrap();
        if map.len() > 5000 {
            map.retain(|_, (m, _)| *m == minute);
        }
        let slot = map.entry(ip.to_string()).or_insert((minute, 0));
        if slot.0 != minute {
            *slot = (minute, 0);
        }
        slot.1 += 1;
        slot.1 <= DENIED_PER_MINUTE
    }

    /// A password was used from this device (also keeps the device's details up to date).
    pub fn device_seen(&self, pw: &str, info: &DeviceInfo) {
        let _ = self.tx.send(Event::Device { pw: pw.to_string(), ts: now_ms(), info: info.clone() });
    }

    /// One second of one password's traffic, as of now.
    pub fn sample(&self, pw: &str, bytes: u64, streams: u32) {
        self.sample_at(now_ms(), pw, bytes, streams);
    }

    /// One second of one password's traffic. Every password sampled in the same second shares `ts`, so they add up.
    pub fn sample_at(&self, ts: i64, pw: &str, bytes: u64, streams: u32) {
        let _ = self.tx.send(Event::Sample { ts, pw: pw.to_string(), bytes, streams, secs: 1 });
    }

    /// Forgets everything recorded for a deleted password.
    pub fn purge(&self, pw: &str) {
        let _ = self.tx.send(Event::Purge(pw.to_string()));
    }

    /// Frees a device's place on a password.
    pub fn forget_device(&self, pw: &str, device: &str) {
        let _ = self.tx.send(Event::Forget { pw: pw.to_string(), device: device.to_string() });
    }

    // ---- device limit

    /// Whether this device may use the password: it already has, or there is a place left.
    pub fn device_allowed(&self, pw: &str, device: &str, max: u32) -> bool {
        let db = self.db.lock().unwrap();
        let known: i64 = db.query_row("SELECT COUNT(*) FROM devices WHERE pw = ?1 AND id = ?2", params![pw, device], |r| r.get(0)).unwrap_or(0);
        if known > 0 {
            return true;
        }
        let used: i64 = db.query_row("SELECT COUNT(*) FROM devices WHERE pw = ?1", params![pw], |r| r.get(0)).unwrap_or(0);
        used < max as i64
    }

    // ---- questions

    /// Requests, bandwidth and counts for the whole tunnel (`pw` None) or one password.
    pub fn series(&self, span: Span, pw: Option<&str>) -> Value {
        self.series_split(span, pw, false)
    }

    /// As `series`, and with `split` also one bandwidth line per password (`byPw`). Every list has one entry per
    /// bar from `from` on, `bucketMs` apart:
    ///   requests, denied, errors   calls answered, refused, and answered with an error (status 400 and up)
    ///   bytes, streams             what was sent, and the most streams open at once
    ///   firstByteMs                video: how long Real-Debrid took to start answering, on average
    ///   upWaitMs, clientWaitMs     video: time spent waiting for Real-Debrid and for the client, added up
    pub fn series_split(&self, span: Span, pw: Option<&str>, split: bool) -> Value {
        let db = self.db.lock().unwrap();
        let n = span.len();
        let first = span.first();
        let slot = |ts: i64| ((ts - first) / span.bucket).clamp(0, n as i64 - 1) as usize;
        let zeros = || vec![0u64; n];
        let (mut requests, mut denied, mut errors, mut bytes, mut streams) = (zeros(), zeros(), zeros(), zeros(), zeros());
        let (mut fb_sum, mut fb_n, mut up_wait, mut client_wait) = (zeros(), zeros(), zeros(), zeros());
        let mut by_pw: HashMap<String, Vec<u64>> = HashMap::new();
        let pw_sql = if pw.is_some() { " AND pw = ?3" } else { "" };
        let args = || -> Vec<rusqlite::types::Value> {
            let mut v = vec![rusqlite::types::Value::Integer(span.since), rusqlite::types::Value::Integer(span.until)];
            if let Some(p) = pw {
                v.push(rusqlite::types::Value::Text(p.to_string()));
            }
            v
        };
        if let Ok(mut q) = db.prepare(&format!("SELECT ts, kind, status, first_byte_ms, up_wait_ms, client_wait_ms FROM requests WHERE ts >= ?1 AND ts <= ?2{pw_sql}")) {
            if let Ok(rows) = q.query_map(rusqlite::params_from_iter(args()), |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, i64>(4)?, r.get::<_, i64>(5)?))
            }) {
                for (ts, kind, status, first_byte, up, client) in rows.flatten() {
                    let i = slot(ts);
                    if kind == "denied" {
                        denied[i] += 1;
                        continue;
                    }
                    requests[i] += 1;
                    if status >= 400 {
                        errors[i] += 1;
                    }
                    if kind == "media" && first_byte > 0 {
                        fb_sum[i] += first_byte as u64;
                        fb_n[i] += 1;
                    }
                    up_wait[i] += up.max(0) as u64;
                    client_wait[i] += client.max(0) as u64;
                }
            }
        }
        if let Ok(mut q) = db.prepare(&format!("SELECT ts, pw, bytes, streams FROM samples WHERE ts >= ?1 AND ts <= ?2{pw_sql}")) {
            if let Ok(rows) = q.query_map(rusqlite::params_from_iter(args()), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?))) {
                // Streams add up across passwords sampled in the same second; a bar shows the busiest second in it.
                let mut at_once: HashMap<i64, i64> = HashMap::new();
                for (ts, who, b, s) in rows.flatten() {
                    let i = slot(ts);
                    bytes[i] += b.max(0) as u64;
                    *at_once.entry(ts).or_default() += s.max(0);
                    if split {
                        by_pw.entry(who).or_insert_with(zeros)[i] += b.max(0) as u64;
                    }
                }
                for (ts, s) in at_once {
                    let i = slot(ts);
                    streams[i] = streams[i].max(s as u64);
                }
            }
        }
        let first_byte: Vec<u64> = fb_sum.iter().zip(&fb_n).map(|(s, c)| if *c > 0 { s / c } else { 0 }).collect();
        let mut out = json!({
            "from": first, "bucketMs": span.bucket, "to": span.until,
            "requests": requests, "denied": denied, "errors": errors, "bytes": bytes, "streams": streams,
            "firstByteMs": first_byte, "upWaitMs": up_wait, "clientWaitMs": client_wait,
        });
        if split {
            out["byPw"] = json!(by_pw);
        }
        out
    }
    /// The whole tunnel: totals and one line per password.
    pub fn overview(&self, span: Span) -> Value {
        let series = self.series(span, None);
        let db = self.db.lock().unwrap();
        let one = |sql: &str| -> i64 { db.query_row(sql, params![span.since], |r| r.get(0)).unwrap_or(0) };
        let totals = json!({
            "requests": one("SELECT COUNT(*) FROM requests WHERE ts >= ?1 AND kind != 'denied'"),
            "denied": one("SELECT COUNT(*) FROM requests WHERE ts >= ?1 AND kind = 'denied'"),
            "bytes": one("SELECT COALESCE(SUM(bytes), 0) FROM samples WHERE ts >= ?1"),
            "devices": one("SELECT COUNT(DISTINCT id) FROM devices WHERE last >= ?1"),
            "ips": one("SELECT COUNT(DISTINCT ip) FROM requests WHERE ts >= ?1 AND kind != 'denied'"),
        });
        let mut per: HashMap<String, (i64, i64, i64, i64, i64)> = HashMap::new(); // requests, bytes, devices, ips, last
        if let Ok(mut q) = db.prepare("SELECT pw, COUNT(*), COUNT(DISTINCT device), COUNT(DISTINCT ip), MAX(ts) FROM requests WHERE ts >= ?1 AND kind != 'denied' GROUP BY pw") {
            if let Ok(rows) = q.query_map(params![span.since], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, i64>(4)?))) {
                for (pw, n, d, i, last) in rows.flatten() {
                    let e = per.entry(pw).or_default();
                    e.0 = n;
                    e.2 = d;
                    e.3 = i;
                    e.4 = last;
                }
            }
        }
        if let Ok(mut q) = db.prepare("SELECT pw, SUM(bytes) FROM samples WHERE ts >= ?1 GROUP BY pw") {
            if let Ok(rows) = q.query_map(params![span.since], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))) {
                for (pw, b) in rows.flatten() {
                    per.entry(pw).or_default().1 = b;
                }
            }
        }
        let passwords: Vec<Value> = per.into_iter().filter(|(pw, _)| pw != "-")
            .map(|(pw, (n, b, d, i, last))| json!({ "id": pw, "requests": n, "bytes": b, "devices": d, "ips": i, "last": last })).collect();
        json!({ "series": series, "totals": totals, "passwords": passwords })
    }

    /// Everything about one password.
    pub fn password(&self, span: Span, pw: &str) -> Value {
        let series = self.series(span, Some(pw));
        let db = self.db.lock().unwrap();
        let mut by_kind = Vec::new();
        if let Ok(mut q) = db.prepare("SELECT kind, COUNT(*), COALESCE(SUM(bytes), 0) FROM requests WHERE pw = ?1 AND ts >= ?2 GROUP BY kind ORDER BY 2 DESC") {
            if let Ok(rows) = q.query_map(params![pw, span.since], |r| Ok(json!({ "kind": r.get::<_, String>(0)?, "requests": r.get::<_, i64>(1)?, "bytes": r.get::<_, i64>(2)? }))) {
                by_kind.extend(rows.flatten());
            }
        }
        let mut by_status = Vec::new();
        if let Ok(mut q) = db.prepare("SELECT status, COUNT(*) FROM requests WHERE pw = ?1 AND ts >= ?2 GROUP BY status ORDER BY 2 DESC") {
            if let Ok(rows) = q.query_map(params![pw, span.since], |r| Ok(json!({ "status": r.get::<_, i64>(0)?, "requests": r.get::<_, i64>(1)? }))) {
                by_status.extend(rows.flatten());
            }
        }
        let bytes_by_device: HashMap<String, i64> = db.prepare("SELECT device, COALESCE(SUM(bytes), 0) FROM requests WHERE pw = ?1 AND ts >= ?2 AND device IS NOT NULL GROUP BY device")
            .and_then(|mut q| q.query_map(params![pw, span.since], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))).map(|rows| rows.flatten().collect()))
            .unwrap_or_default();
        let mut devices = Vec::new();
        if let Ok(mut q) = db.prepare("SELECT id, first, last, requests, info FROM devices WHERE pw = ?1 ORDER BY last DESC") {
            if let Ok(rows) = q.query_map(params![pw], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, String>(4)?))) {
                for (id, first, last, requests, info) in rows.flatten() {
                    let bytes = bytes_by_device.get(&id).copied().unwrap_or(0);
                    devices.push(json!({ "id": id, "first": first, "last": last, "requests": requests, "bytes": bytes,
                        "info": serde_json::from_str::<Value>(&info).unwrap_or(Value::Null) }));
                }
            }
        }
        let mut ips = Vec::new();
        if let Ok(mut q) = db.prepare("SELECT ip, first, last, requests FROM ips WHERE pw = ?1 ORDER BY last DESC LIMIT 200") {
            if let Ok(rows) = q.query_map(params![pw], |r| Ok(json!({ "ip": r.get::<_, String>(0)?, "first": r.get::<_, i64>(1)?, "last": r.get::<_, i64>(2)?, "requests": r.get::<_, i64>(3)? }))) {
                ips.extend(rows.flatten());
            }
        }
        let mut titles = Vec::new();
        if let Ok(mut q) = db.prepare("SELECT detail, COUNT(*), MAX(ts) FROM requests WHERE pw = ?1 AND kind = 'list' AND ts >= ?2 AND detail IS NOT NULL GROUP BY detail ORDER BY 3 DESC LIMIT 40") {
            if let Ok(rows) = q.query_map(params![pw, span.since], |r| Ok(json!({ "title": r.get::<_, String>(0)?, "requests": r.get::<_, i64>(1)?, "last": r.get::<_, i64>(2)? }))) {
                titles.extend(rows.flatten());
            }
        }
        let totals = json!({
            "requests": db.query_row("SELECT COUNT(*) FROM requests WHERE pw = ?1 AND ts >= ?2", params![pw, span.since], |r| r.get::<_, i64>(0)).unwrap_or(0),
            "bytes": db.query_row("SELECT COALESCE(SUM(bytes), 0) FROM samples WHERE pw = ?1 AND ts >= ?2", params![pw, span.since], |r| r.get::<_, i64>(0)).unwrap_or(0),
            "firstSeen": db.query_row("SELECT MIN(first) FROM devices WHERE pw = ?1", params![pw], |r| r.get::<_, Option<i64>>(0)).ok().flatten(),
            "lastSeen": db.query_row("SELECT MAX(ts) FROM requests WHERE pw = ?1", params![pw], |r| r.get::<_, Option<i64>>(0)).ok().flatten(),
            "peakStreams": db.query_row("SELECT COALESCE(MAX(streams), 0) FROM samples WHERE pw = ?1 AND ts >= ?2", params![pw, span.since], |r| r.get::<_, i64>(0)).unwrap_or(0),
        });
        let flags = flags(&db, pw);
        json!({ "series": series, "totals": totals, "kinds": by_kind, "statuses": by_status, "devices": devices, "ips": ips, "titles": titles, "flags": flags })
    }

    /// The latest calls, newest first.
    pub fn recent(&self, pw: Option<&str>, limit: usize) -> Value {
        let filter = LogFilter { pw: pw.map(str::to_string), limit: limit.min(500), ..Default::default() };
        self.log(&filter)["rows"].clone()
    }

    /// Calls that match `filter`, newest first, with where to continue from (`next`) when there are more.
    pub fn log(&self, f: &LogFilter) -> Value {
        let db = self.db.lock().unwrap();
        let mut sql = String::from("SELECT rowid, ts, pw, device, ip, kind, detail, status, bytes, ms, first_byte_ms, up_wait_ms, client_wait_ms, range, content_range, req_id, purpose, closed_by, close_reason FROM requests WHERE 1 = 1");
        let mut args: Vec<rusqlite::types::Value> = Vec::new();
        let mut add = |clause: &str, value: rusqlite::types::Value| {
            args.push(value);
            sql.push_str(&clause.replace('?', &format!("?{}", args.len())));
        };
        if let Some(v) = f.before { add(" AND rowid < ?", v.into()); }
        if let Some(v) = f.from { add(" AND ts >= ?", v.into()); }
        if let Some(v) = f.to { add(" AND ts <= ?", v.into()); }
        if let Some(v) = &f.pw { add(" AND pw = ?", v.clone().into()); }
        if let Some(v) = &f.device { add(" AND device = ?", v.clone().into()); }
        if let Some(v) = &f.ip { add(" AND ip = ?", v.clone().into()); }
        if let Some(v) = &f.kind { add(" AND kind = ?", v.clone().into()); }
        let mut status_clause: Option<&str> = None;
        match f.status.as_deref() {
            Some("ok") => status_clause = Some(" AND status < 300"),
            Some("redirect") => status_clause = Some(" AND status >= 300 AND status < 400"),
            Some("error") => status_clause = Some(" AND status >= 400"),
            Some(n) => {
                if let Ok(n) = n.parse::<i64>() { add(" AND status = ?", n.into()); }
            }
            None => {}
        }
        if let Some(q) = f.q.as_deref().map(str::trim).filter(|q| !q.is_empty()) {
            // Typed text is matched as text, never as part of the query (and % and _ stay themselves).
            let like = format!("%{}%", q.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"));
            add(" AND (COALESCE(detail, '') LIKE ? ESCAPE '\\' OR ip LIKE ? ESCAPE '\\')", like.into());
        }
        drop(add);
        if let Some(clause) = status_clause {
            sql.push_str(clause);
        }
        let limit = f.limit.clamp(1, 500);
        sql.push_str(&format!(" ORDER BY rowid DESC LIMIT {}", limit + 1));
        let mut rows = Vec::new();
        if let Ok(mut q) = db.prepare(&sql) {
            if let Ok(found) = q.query_map(rusqlite::params_from_iter(args), |r| Ok(json!({
                "id": r.get::<_, i64>(0)?, "ts": r.get::<_, i64>(1)?, "pw": r.get::<_, String>(2)?, "device": r.get::<_, Option<String>>(3)?, "ip": r.get::<_, String>(4)?,
                "kind": r.get::<_, String>(5)?, "detail": r.get::<_, Option<String>>(6)?, "status": r.get::<_, i64>(7)?, "bytes": r.get::<_, i64>(8)?, "ms": r.get::<_, i64>(9)?,
                "firstByteMs": r.get::<_, i64>(10)?, "upWaitMs": r.get::<_, i64>(11)?, "clientWaitMs": r.get::<_, i64>(12)?,
                "range": r.get::<_, Option<String>>(13)?, "contentRange": r.get::<_, Option<String>>(14)?, "reqId": r.get::<_, i64>(15)?,
                "purpose": r.get::<_, Option<String>>(16)?, "closedBy": r.get::<_, Option<String>>(17)?, "closeReason": r.get::<_, Option<String>>(18)?,
            }))) {
                rows.extend(found.flatten());
            }
        }
        let more = rows.len() > limit;
        rows.truncate(limit);
        let next = if more { rows.last().and_then(|r| r["id"].as_i64()) } else { None };
        json!({ "rows": rows, "more": more, "next": next })
    }

    /// A short name for a device (its own name, else its model), for lists of what is streaming now.
    pub fn device_label(&self, pw: &str, device: &str) -> Option<String> {
        let db = self.db.lock().unwrap();
        let info: String = db.query_row("SELECT info FROM devices WHERE pw = ?1 AND id = ?2", params![pw, device], |r| r.get(0)).ok()?;
        let v: Value = serde_json::from_str(&info).ok()?;
        v["name"].as_str().or_else(|| v["model"].as_str()).map(str::to_string)
    }

    /// Numbers and top lists for a stretch of time, for the whole tunnel or one password.
    /// `tz_offset_min` is what the browser reports (minutes UTC is ahead of local time), to sort busy hours by local time.
    pub fn insights(&self, span: Span, pw: Option<&str>, tz_offset_min: i64) -> Value {
        let db = self.db.lock().unwrap();
        let pw_sql = if pw.is_some() { " AND pw = ?3" } else { "" };
        let args = || -> Vec<rusqlite::types::Value> {
            let mut v = vec![rusqlite::types::Value::Integer(span.since), rusqlite::types::Value::Integer(span.until)];
            if let Some(p) = pw {
                v.push(rusqlite::types::Value::Text(p.to_string()));
            }
            v
        };
        // Speed: one figure per sampled second (or per minute, for old samples).
        let mut rates: Vec<f64> = Vec::new();
        let (mut total_bytes, mut active_secs, mut peak_streams) = (0u64, 0u64, 0i64);
        let mut by_hour = vec![0u64; 24];
        if let Ok(mut q) = db.prepare(&format!("SELECT ts, SUM(bytes), SUM(streams), MAX(secs) FROM samples WHERE ts >= ?1 AND ts <= ?2{pw_sql} GROUP BY ts")) {
            if let Ok(rows) = q.query_map(rusqlite::params_from_iter(args()), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?))) {
                for (ts, bytes, streams, secs) in rows.flatten() {
                    peak_streams = peak_streams.max(streams);
                    if bytes <= 0 {
                        continue;
                    }
                    let secs = secs.max(1);
                    total_bytes += bytes as u64;
                    active_secs += secs as u64;
                    rates.push(bytes as f64 * 8.0 / 1e6 / secs as f64);
                    let local = ts - tz_offset_min * 60_000;
                    by_hour[((local / 3_600_000).rem_euclid(24)) as usize] += bytes as u64;
                }
            }
        }
        rates.sort_by(|a, b| a.total_cmp(b));
        let pick = |p: f64| -> f64 { if rates.is_empty() { 0.0 } else { rates[(((rates.len() - 1) as f64) * p).round() as usize] } };
        let speed = json!({
            "peakMbps": rates.last().copied().unwrap_or(0.0), "p95Mbps": pick(0.95), "medianMbps": pick(0.5),
            "avgMbps": if active_secs > 0 { total_bytes as f64 * 8.0 / 1e6 / active_secs as f64 } else { 0.0 },
            "activeSeconds": active_secs, "bytes": total_bytes, "peakStreams": peak_streams,
        });

        // Video requests: how long Real-Debrid took to answer, and where the rest of the time went.
        let mut first_bytes: Vec<i64> = Vec::new();
        let (mut up, mut client, mut stream_ms, mut stream_bytes, mut streams_n) = (0i64, 0i64, 0i64, 0i64, 0i64);
        if let Ok(mut q) = db.prepare(&format!("SELECT first_byte_ms, up_wait_ms, client_wait_ms, ms, bytes FROM requests WHERE kind = 'media' AND status < 400 AND ts >= ?1 AND ts <= ?2{pw_sql}")) {
            if let Ok(rows) = q.query_map(rusqlite::params_from_iter(args()), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, i64>(4)?))) {
                for (fb, u, c, ms, bytes) in rows.flatten() {
                    streams_n += 1;
                    if fb > 0 { first_bytes.push(fb); }
                    up += u;
                    client += c;
                    stream_ms += ms;
                    stream_bytes += bytes;
                }
            }
        }
        first_bytes.sort_unstable();
        let fb_pick = |p: f64| -> i64 { if first_bytes.is_empty() { 0 } else { first_bytes[(((first_bytes.len() - 1) as f64) * p).round() as usize] } };
        let latency = json!({
            "count": first_bytes.len(), "avgMs": if first_bytes.is_empty() { 0 } else { first_bytes.iter().sum::<i64>() / first_bytes.len() as i64 },
            "p50Ms": fb_pick(0.5), "p95Ms": fb_pick(0.95), "maxMs": first_bytes.last().copied().unwrap_or(0),
            "slow": first_bytes.iter().filter(|&&v| v > 2000).count(),
            "upWaitMs": up, "clientWaitMs": client,
            "streams": streams_n, "avgStreamSeconds": if streams_n > 0 { stream_ms / streams_n / 1000 } else { 0 }, "avgStreamBytes": if streams_n > 0 { stream_bytes / streams_n } else { 0 },
        });

        let count = |sql: &str| -> i64 { db.query_row(sql, rusqlite::params_from_iter(args()), |r| r.get(0)).unwrap_or(0) };
        let requests = count(&format!("SELECT COUNT(*) FROM requests WHERE kind != 'denied' AND ts >= ?1 AND ts <= ?2{pw_sql}"));
        let errors = count(&format!("SELECT COUNT(*) FROM requests WHERE kind != 'denied' AND status >= 400 AND ts >= ?1 AND ts <= ?2{pw_sql}"));
        let denied = count(&format!("SELECT COUNT(*) FROM requests WHERE kind = 'denied' AND ts >= ?1 AND ts <= ?2{pw_sql}"));
        let top = |sql: String, map: &dyn Fn(&rusqlite::Row) -> rusqlite::Result<Value>| -> Vec<Value> {
            let mut out = Vec::new();
            if let Ok(mut q) = db.prepare(&sql) {
                if let Ok(rows) = q.query_map(rusqlite::params_from_iter(args()), |r| map(r)) {
                    out.extend(rows.flatten());
                }
            }
            out
        };
        let titles = top(format!("SELECT detail, COUNT(*), MAX(ts) FROM requests WHERE kind = 'list' AND detail IS NOT NULL AND ts >= ?1 AND ts <= ?2{pw_sql} GROUP BY detail ORDER BY 2 DESC, 3 DESC LIMIT 15"),
            &|r| Ok(json!({ "title": r.get::<_, String>(0)?, "requests": r.get::<_, i64>(1)?, "last": r.get::<_, i64>(2)? })));
        let files = top(format!("SELECT detail, COUNT(*), COALESCE(SUM(bytes), 0), COALESCE(AVG(NULLIF(first_byte_ms, 0)), 0), MAX(ts) FROM requests WHERE kind = 'media' AND detail IS NOT NULL AND ts >= ?1 AND ts <= ?2{pw_sql} GROUP BY detail ORDER BY 3 DESC LIMIT 15"),
            &|r| Ok(json!({ "file": r.get::<_, String>(0)?, "streams": r.get::<_, i64>(1)?, "bytes": r.get::<_, i64>(2)?, "firstByteMs": r.get::<_, f64>(3)?.round(), "last": r.get::<_, i64>(4)? })));
        let devices = top(format!("SELECT device, pw, COUNT(*), COALESCE(SUM(bytes), 0), MAX(ts) FROM requests WHERE device IS NOT NULL AND kind != 'denied' AND ts >= ?1 AND ts <= ?2{pw_sql} GROUP BY device, pw ORDER BY 4 DESC LIMIT 15"),
            &|r| Ok(json!({ "device": r.get::<_, String>(0)?, "pw": r.get::<_, String>(1)?, "requests": r.get::<_, i64>(2)?, "bytes": r.get::<_, i64>(3)?, "last": r.get::<_, i64>(4)? })));
        let ips = top(format!("SELECT ip, COUNT(*), COALESCE(SUM(bytes), 0), MAX(ts) FROM requests WHERE kind != 'denied' AND ts >= ?1 AND ts <= ?2{pw_sql} GROUP BY ip ORDER BY 3 DESC, 2 DESC LIMIT 15"),
            &|r| Ok(json!({ "ip": r.get::<_, String>(0)?, "requests": r.get::<_, i64>(1)?, "bytes": r.get::<_, i64>(2)?, "last": r.get::<_, i64>(3)? })));
        let statuses = top(format!("SELECT status, COUNT(*) FROM requests WHERE ts >= ?1 AND ts <= ?2{pw_sql} GROUP BY status ORDER BY 2 DESC"),
            &|r| Ok(json!({ "status": r.get::<_, i64>(0)?, "requests": r.get::<_, i64>(1)? })));
        let kinds = top(format!("SELECT kind, COUNT(*), COALESCE(SUM(bytes), 0) FROM requests WHERE ts >= ?1 AND ts <= ?2{pw_sql} GROUP BY kind ORDER BY 2 DESC"),
            &|r| Ok(json!({ "kind": r.get::<_, String>(0)?, "requests": r.get::<_, i64>(1)?, "bytes": r.get::<_, i64>(2)? })));
        json!({
            "from": span.since, "to": span.until, "speed": speed, "latency": latency,
            "requests": requests, "errors": errors, "denied": denied, "byHour": by_hour,
            "titles": titles, "files": files, "devices": devices, "ips": ips, "statuses": statuses, "kinds": kinds,
        })
    }
}

/// What the request log is narrowed to. Everything is optional.
#[derive(Default)]
pub struct LogFilter {
    /// Only calls older than this one (its `id`), to continue a list.
    pub before: Option<i64>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub pw: Option<String>,
    pub device: Option<String>,
    pub ip: Option<String>,
    pub kind: Option<String>,
    /// "ok", "redirect", "error", or one status number.
    pub status: Option<String>,
    /// Text in the detail or the IP address.
    pub q: Option<String>,
    pub limit: usize,
}

/// Signs of a password being passed around. Each has a `level` ("warn" or "alert") and a plain sentence.
fn flags(db: &Connection, pw: &str) -> Vec<Value> {
    let day = 86_400_000i64;
    let now = now_ms();
    let count = |sql: &str, since: i64| -> i64 { db.query_row(sql, params![pw, since], |r| r.get(0)).unwrap_or(0) };
    let mut out = Vec::new();
    let devices = count("SELECT COUNT(*) FROM devices WHERE pw = ?1 AND last >= ?2", now - 30 * day);
    if devices >= 4 {
        out.push(json!({ "level": "alert", "text": format!("Used on {devices} different devices in the last 30 days.") }));
    } else if devices == 3 {
        out.push(json!({ "level": "warn", "text": "Used on 3 different devices in the last 30 days." }));
    }
    let ips = count("SELECT COUNT(DISTINCT ip) FROM requests WHERE pw = ?1 AND ts >= ?2 AND kind != 'denied'", now - 7 * day);
    if ips >= 8 {
        out.push(json!({ "level": "alert", "text": format!("Seen from {ips} different IP addresses in the last 7 days.") }));
    } else if ips >= 5 {
        out.push(json!({ "level": "warn", "text": format!("Seen from {ips} different IP addresses in the last 7 days.") }));
    }
    // Two devices streaming in the same ten minutes is the clearest sign of two people.
    let together: i64 = db.query_row(
        "SELECT COUNT(*) FROM (SELECT ts / 600000 AS w FROM requests WHERE pw = ?1 AND ts >= ?2 AND kind IN ('media', 'resolve') AND device IS NOT NULL GROUP BY w HAVING COUNT(DISTINCT device) >= 2)",
        params![pw, now - 7 * day], |r| r.get(0)).unwrap_or(0);
    if together > 0 {
        out.push(json!({ "level": "alert", "text": format!("Two or more devices were streaming at the same time ({together} times in the last 7 days).") }));
    }
    let unknown: i64 = count("SELECT COUNT(*) FROM requests WHERE pw = ?1 AND ts >= ?2 AND device IS NULL AND kind IN ('list', 'resolve')", now - 7 * day);
    if unknown > 0 {
        out.push(json!({ "level": "warn", "text": format!("{unknown} calls in the last 7 days came from an app that didn’t say which device it was.") }));
    }
    out
}

fn writer(db: Arc<Mutex<Connection>>, rx: Receiver<Event>) {
    let mut last_prune: Option<Instant> = None;
    loop {
        let mut batch = Vec::new();
        match rx.recv_timeout(Duration::from_millis(500)) {
            Ok(event) => batch.push(event),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
        while batch.len() < 2000 {
            match rx.try_recv() {
                Ok(event) => batch.push(event),
                Err(_) => break,
            }
        }
        let mut conn = db.lock().unwrap();
        if !batch.is_empty() {
            if let Err(e) = apply(&mut conn, batch) {
                eprintln!("Couldn’t record usage: {e}");
            }
        }
        if last_prune.is_none_or(|t| t.elapsed() > Duration::from_secs(6 * 3600)) {
            last_prune = Some(Instant::now());
            let _ = conn.execute("DELETE FROM requests WHERE ts < ?1", params![now_ms() - KEEP_REQUESTS_DAYS * 86_400_000]);
            let _ = conn.execute("DELETE FROM samples WHERE ts < ?1", params![now_ms() - KEEP_SAMPLES_DAYS * 86_400_000]);
            if let Err(e) = compact(&mut conn, now_ms() - COMPACT_AFTER_MS) {
                eprintln!("Couldn't tidy old samples: {e}");
            }
        }
    }
}

/// Merges samples older than `before` into one row a minute per password (`secs` = 60 marks those). Running it again
/// changes nothing.
fn compact(conn: &mut Connection, before: i64) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    let merged: Vec<(i64, String, i64, i64)> = {
        let mut q = tx.prepare("SELECT ts / ?2 * ?2, pw, SUM(bytes), MAX(streams) FROM samples WHERE ts < ?1 AND secs < 60 GROUP BY ts / ?2, pw")?;
        let rows = q.query_map(params![before, COMPACT_BUCKET_MS], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    if merged.is_empty() {
        return Ok(());
    }
    tx.execute("DELETE FROM samples WHERE ts < ?1 AND secs < 60", params![before])?;
    for (ts, pw, bytes, streams) in merged {
        tx.execute("INSERT INTO samples (ts, pw, bytes, streams, secs) VALUES (?1, ?2, ?3, ?4, 60)", params![ts, pw, bytes, streams])?;
    }
    tx.commit()
}

fn apply(conn: &mut Connection, batch: Vec<Event>) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    for event in batch {
        match event {
            Event::Request(r) => {
                tx.execute(
                    "INSERT INTO requests (ts, pw, device, ip, kind, detail, status, bytes, ms, first_byte_ms, up_wait_ms, client_wait_ms, range, content_range, req_id, purpose, closed_by, close_reason)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
                    params![r.ts, r.pw, r.device, r.ip, r.kind, r.detail, r.status as i64, r.bytes as i64, r.ms as i64, r.first_byte_ms as i64, r.up_wait_ms as i64, r.client_wait_ms as i64,
                        r.range, r.content_range, r.req_id as i64, r.purpose, r.closed_by, r.close_reason],
                )?;
                if r.pw != "-" {
                    tx.execute(
                        "INSERT INTO ips (pw, ip, first, last, requests) VALUES (?1, ?2, ?3, ?3, 1)
                         ON CONFLICT(pw, ip) DO UPDATE SET last = MAX(last, excluded.last), requests = requests + 1",
                        params![r.pw, r.ip, r.ts],
                    )?;
                }
            }
            Event::Device { pw, ts, info } => {
                let json = serde_json::to_string(&info).unwrap_or_else(|_| "{}".into());
                tx.execute(
                    "INSERT INTO devices (pw, id, first, last, info, requests) VALUES (?1, ?2, ?3, ?3, ?4, 1)
                     ON CONFLICT(pw, id) DO UPDATE SET last = MAX(last, excluded.last), info = excluded.info, requests = requests + 1",
                    params![pw, info.id, ts, json],
                )?;
            }
            Event::Sample { ts, pw, bytes, streams, secs } => {
                tx.execute("INSERT INTO samples (ts, pw, bytes, streams, secs) VALUES (?1, ?2, ?3, ?4, ?5)", params![ts, pw, bytes as i64, streams as i64, secs])?;
            }
            Event::Purge(pw) => {
                for table in ["requests", "samples", "devices", "ips"] {
                    tx.execute(&format!("DELETE FROM {table} WHERE pw = ?1"), params![pw])?;
                }
            }
            Event::Forget { pw, device } => {
                tx.execute("DELETE FROM devices WHERE pw = ?1 AND id = ?2", params![pw, device])?;
            }
        }
    }
    tx.commit()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open() -> (Arc<Analytics>, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("vela-analytics-{}", crate::config::generate_password()));
        std::fs::create_dir_all(&dir).unwrap();
        (Analytics::open(&dir.join("a.db")).unwrap(), dir)
    }

    fn settle() {
        std::thread::sleep(Duration::from_millis(1300));
    }

    fn call(pw: &str, device: &str, ip: &str, kind: &'static str, bytes: u64) -> Request {
        Request { ts: now_ms(), pw: pw.into(), device: Some(device.into()), ip: ip.into(), kind, detail: Some("movie/tt0111161".into()), status: 200, bytes, ms: 5, ..Default::default() }
    }

    fn device(id: &str) -> DeviceInfo {
        DeviceInfo { id: id.into(), name: Some("Sam’s iPhone".into()), model: Some("iPhone18,1".into()), ..Default::default() }
    }

    #[test]
    fn short_ranges() {
        for (range, back_s, bucket_s) in [("1m", 60, 1), ("5m", 300, 1), ("15m", 900, 3), ("1h", 3600, 10), ("6h", 21_600, 60), ("24h", 86_400, 300), ("7d", 604_800, 1800), ("nonsense", 86_400, 300)] {
            let span = Span::parse(range);
            assert_eq!(span.bucket, bucket_s * 1000, "{range}");
            let back = span.until - span.since;
            assert!((back - back_s * 1000).abs() < 2000, "{range}: {back}");
            // Every range is drawn with a few hundred bars at most.
            assert!(span.len() <= 400, "{range}: {}", span.len());
        }
    }

    #[test]
    fn records_and_answers() {
        let (a, dir) = open();
        for i in 0..3 {
            a.request(call("pw1", "dev-aaaa-1111", "81.1.1.1", "list", 0));
            a.request(call("pw1", "dev-aaaa-1111", "81.1.1.1", "media", 1000 * (i + 1)));
        }
        a.request(call("pw2", "dev-bbbb-2222", "82.2.2.2", "list", 0));
        a.device_seen("pw1", &device("dev-aaaa-1111"));
        a.sample("pw1", 5_000_000, 1);
        settle();

        let o = a.overview(Span::parse("24h"));
        assert_eq!(o["totals"]["requests"], 7);
        assert_eq!(o["totals"]["bytes"], 5_000_000);
        assert_eq!(o["totals"]["devices"], 1);
        let pw1 = o["passwords"].as_array().unwrap().iter().find(|p| p["id"] == "pw1").unwrap();
        assert_eq!(pw1["requests"], 6);
        assert_eq!(pw1["bytes"], 5_000_000);

        let p = a.password(Span::parse("24h"), "pw1");
        assert_eq!(p["devices"][0]["info"]["model"], "iPhone18,1");
        assert_eq!(p["devices"][0]["bytes"], 6000);
        assert_eq!(p["ips"][0]["ip"], "81.1.1.1");
        assert_eq!(p["titles"][0]["title"], "movie/tt0111161");
        let series = &p["series"];
        assert_eq!(series["requests"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap()).sum::<u64>(), 6);
        assert_eq!(series["bytes"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap()).sum::<u64>(), 5_000_000);
        assert_eq!(a.recent(Some("pw2"), 10).as_array().unwrap().len(), 1);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn sharing_signs_and_the_device_limit() {
        let (a, dir) = open();
        for (i, d) in ["dev-0000-aaaa", "dev-0000-bbbb", "dev-0000-cccc"].iter().enumerate() {
            a.device_seen("pw1", &device(d));
            a.request(call("pw1", d, &format!("90.0.0.{i}"), "media", 10));
        }
        settle();
        // Three devices, all streaming in the same ten minutes.
        let flags = a.password(Span::parse("24h"), "pw1")["flags"].clone();
        let text = flags.to_string();
        assert!(text.contains("3 different devices"), "{text}");
        assert!(text.contains("at the same time"), "{text}");

        // A limit of 3: those three may carry on, a fourth may not, and forgetting one frees its place.
        assert!(a.device_allowed("pw1", "dev-0000-aaaa", 3));
        assert!(!a.device_allowed("pw1", "dev-0000-dddd", 3));
        assert!(a.device_allowed("pw1", "dev-0000-dddd", 4));
        a.forget_device("pw1", "dev-0000-aaaa");
        settle();
        assert!(a.device_allowed("pw1", "dev-0000-dddd", 3));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn purge_and_denied_flood_limit() {
        let (a, dir) = open();
        a.request(call("gone", "dev-gone-0001", "1.1.1.1", "list", 0));
        a.device_seen("gone", &device("dev-gone-0001"));
        for _ in 0..100 {
            a.request(Request { ts: now_ms(), pw: "-".into(), device: None, ip: "6.6.6.6".into(), kind: "denied", status: 401, ..Default::default() });
        }
        a.purge("gone");
        settle();
        let o = a.overview(Span::parse("24h"));
        assert_eq!(o["totals"]["denied"], DENIED_PER_MINUTE as i64);
        assert_eq!(o["totals"]["requests"], 0);
        assert!(a.password(Span::parse("24h"), "gone")["devices"].as_array().unwrap().is_empty());
        std::fs::remove_dir_all(dir).ok();
    }

    fn timed(pw: &str, device: &str, detail: &str, status: u16, bytes: u64, first_byte: u64, up: u64, client: u64) -> Request {
        Request { ts: now_ms(), pw: pw.into(), device: Some(device.into()), ip: "81.1.1.1".into(), kind: "media", detail: Some(detail.into()), status, bytes, ms: 4000,
            first_byte_ms: first_byte, up_wait_ms: up, client_wait_ms: client, ..Default::default() }
    }

    #[test]
    fn a_window_is_drawn_second_by_second_and_split_by_password() {
        let (a, dir) = open();
        let base = now_ms() / 1000 * 1000 - 20_000;
        for i in 0..10 {
            a.sample_at(base + i * 1000, "pw1", 1_000_000, 1);
            a.sample_at(base + i * 1000, "pw2", 500_000, 2);
        }
        a.request(timed("pw1", "dev-aaaa-1111", "Movie.mkv", 200, 9_000_000, 300, 1200, 800));
        a.request(timed("pw1", "dev-aaaa-1111", "Movie.mkv", 502, 0, 0, 0, 0));
        settle();

        let span = Span::window(base, base + 10_000, 1000);
        assert_eq!(span.bucket, 1000);
        let v = a.series_split(span, None, true);
        let sum = |key: &str| v[key].as_array().unwrap().iter().map(|x| x.as_u64().unwrap()).sum::<u64>();
        assert_eq!(sum("bytes"), 15_000_000);
        // Two passwords sampled in the same second: their streams add up.
        assert_eq!(v["streams"].as_array().unwrap().iter().map(|x| x.as_u64().unwrap()).max(), Some(3));
        assert_eq!(v["byPw"]["pw1"].as_array().unwrap().iter().map(|x| x.as_u64().unwrap()).sum::<u64>(), 10_000_000);
        assert_eq!(v["byPw"]["pw2"].as_array().unwrap().iter().map(|x| x.as_u64().unwrap()).sum::<u64>(), 5_000_000);

        // The requests were made a moment ago, so they are in a window that reaches to now.
        let now = Span::window(now_ms() - 60_000, now_ms() + 5000, 1000);
        let v = a.series_split(now, Some("pw1"), false);
        let total = |key: &str| v[key].as_array().unwrap().iter().map(|x| x.as_u64().unwrap()).sum::<u64>();
        assert_eq!(total("requests"), 2);
        assert_eq!(total("errors"), 1);
        assert_eq!(total("upWaitMs"), 1200);
        assert_eq!(total("clientWaitMs"), 800);
        assert_eq!(v["firstByteMs"].as_array().unwrap().iter().map(|x| x.as_u64().unwrap()).max(), Some(300));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn windows_never_ask_for_too_many_bars_or_finer_than_was_kept() {
        let now = now_ms();
        // Three days is far too many seconds to draw: the bars widen.
        let wide = Span::window(now - 3 * 86_400_000, now, 1000);
        assert!(wide.len() as i64 <= MAX_BARS + 1, "{}", wide.len());
        // Old samples were merged into minutes.
        let old = Span::window(now - 5 * 86_400_000, now - 5 * 86_400_000 + 600_000, 1000);
        assert_eq!(old.bucket, COMPACT_BUCKET_MS);
        // Recent ones are kept second by second.
        let recent = Span::window(now - 300_000, now, 1000);
        assert_eq!(recent.bucket, 1000);
    }

    #[test]
    fn old_samples_are_merged_into_minutes_once() {
        let (a, dir) = open();
        let old = (now_ms() - 5 * 86_400_000) / 60_000 * 60_000;
        for i in 0..30 {
            a.sample_at(old + i * 1000, "pw1", 1000, 1);
        }
        a.sample_at(now_ms() / 1000 * 1000, "pw1", 7, 1);
        settle();
        {
            let mut db = a.db.lock().unwrap();
            compact(&mut db, now_ms() - COMPACT_AFTER_MS).unwrap();
            compact(&mut db, now_ms() - COMPACT_AFTER_MS).unwrap();
            let (rows, bytes): (i64, i64) = db.query_row("SELECT COUNT(*), SUM(bytes) FROM samples WHERE ts < ?1", params![now_ms() - COMPACT_AFTER_MS], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
            assert_eq!((rows, bytes), (1, 30_000));
            let secs: i64 = db.query_row("SELECT secs FROM samples WHERE ts < ?1", params![now_ms() - COMPACT_AFTER_MS], |r| r.get(0)).unwrap();
            assert_eq!(secs, 60);
            // Today's sample is left alone.
            let recent: i64 = db.query_row("SELECT COUNT(*) FROM samples WHERE ts >= ?1", params![now_ms() - COMPACT_AFTER_MS], |r| r.get(0)).unwrap();
            assert_eq!(recent, 1);
        }
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn the_log_can_be_narrowed_and_paged() {
        let (a, dir) = open();
        for i in 0..7 {
            a.request(timed("pw1", "dev-aaaa-1111", &format!("Show.S01E0{i}.mkv"), if i == 3 { 502 } else { 200 }, 1000, 100, 0, 0));
        }
        a.request(call("pw2", "dev-bbbb-2222", "82.2.2.2", "list", 0));
        settle();

        let page = a.log(&LogFilter { pw: Some("pw1".into()), limit: 3, ..Default::default() });
        assert_eq!(page["rows"].as_array().unwrap().len(), 3);
        assert_eq!(page["more"], true);
        let next = page["next"].as_i64().unwrap();
        let rest = a.log(&LogFilter { pw: Some("pw1".into()), limit: 10, before: Some(next), ..Default::default() });
        // Newest first: the first page ended at the third-newest call, so four are left.
        assert_eq!(rest["rows"].as_array().unwrap().len(), 4);
        assert_eq!(rest["more"], false);

        let errors = a.log(&LogFilter { status: Some("error".into()), limit: 10, ..Default::default() });
        assert_eq!(errors["rows"].as_array().unwrap().len(), 1);
        assert_eq!(errors["rows"][0]["detail"], "Show.S01E03.mkv");
        assert_eq!(a.log(&LogFilter { kind: Some("list".into()), limit: 10, ..Default::default() })["rows"].as_array().unwrap().len(), 1);
        assert_eq!(a.log(&LogFilter { q: Some("s01e05".into()), limit: 10, ..Default::default() })["rows"].as_array().unwrap().len(), 1);
        // A search for text is text: % and quotes don't turn into anything else.
        assert_eq!(a.log(&LogFilter { q: Some("%".into()), limit: 10, ..Default::default() })["rows"].as_array().unwrap().len(), 0);
        assert_eq!(a.log(&LogFilter { q: Some("x' OR '1'='1".into()), limit: 10, ..Default::default() })["rows"].as_array().unwrap().len(), 0);
        assert_eq!(a.recent(Some("pw2"), 10).as_array().unwrap().len(), 1);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn insights_summarise_speed_waits_and_top_lists() {
        let (a, dir) = open();
        let base = now_ms() / 1000 * 1000 - 30_000;
        for (i, bytes) in [1_250_000u64, 2_500_000, 625_000, 0, 5_000_000].iter().enumerate() {
            a.sample_at(base + i as i64 * 1000, "pw1", *bytes, 1);
        }
        a.request(timed("pw1", "dev-aaaa-1111", "Big.mkv", 200, 8_000_000, 400, 1000, 3000));
        a.request(timed("pw1", "dev-aaaa-1111", "Big.mkv", 200, 2_000_000, 6000, 500, 100));
        a.request(call("pw1", "dev-aaaa-1111", "81.1.1.1", "list", 0));
        settle();
        let v = a.insights(Span::window(base - 1000, base + 60_000, 1000), None, 0);
        // 1.25 MB in a second is 10 Mbps; the 5 MB second is 40.
        assert_eq!(v["speed"]["peakMbps"].as_f64().unwrap().round(), 40.0);
        assert_eq!(v["speed"]["activeSeconds"], 4);
        assert_eq!(v["latency"]["count"], 2);
        assert_eq!(v["latency"]["slow"], 1);
        assert_eq!(v["latency"]["upWaitMs"], 1500);
        assert_eq!(v["latency"]["clientWaitMs"], 3100);
        assert_eq!(v["files"][0]["file"], "Big.mkv");
        assert_eq!(v["files"][0]["streams"], 2);
        assert_eq!(v["titles"][0]["title"], "movie/tt0111161");
        assert_eq!(v["byHour"].as_array().unwrap().iter().map(|x| x.as_u64().unwrap()).sum::<u64>(), 9_375_000);
        std::fs::remove_dir_all(dir).ok();
    }
}
