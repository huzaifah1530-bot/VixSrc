//! Everything the tunnel records about how it is used, and the questions the admin page asks of it.
//!
//! One SQLite file (`analytics.db`) next to the settings. Writes go through a channel to a thread that stores
//! them in batches, so a request never waits for the disk. What is kept:
//!   - `requests`: one row per call (time, password, device, IP address, what it was, result, bytes, duration).
//!     Kept 30 days.
//!   - `samples`: every 10 seconds, how many bytes each password sent and how many streams it had open. The
//!     bandwidth graphs come from these, so they are right while a stream is still running. Kept a year.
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
/// At most this many refused calls per address per minute are written down, so a flood can't fill the disk.
const DENIED_PER_MINUTE: u32 = 20;

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// One call to the tunnel.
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
}

enum Event {
    Request(Request),
    Device { pw: String, ts: i64, info: DeviceInfo },
    Sample { ts: i64, pw: String, bytes: u64, streams: u32 },
    Purge(String),
    Forget { pw: String, device: String },
}

pub struct Analytics {
    db: Arc<Mutex<Connection>>,
    tx: Sender<Event>,
    denied: Mutex<HashMap<String, (i64, u32)>>,
}

/// How far back a graph looks and how wide each bar is.
#[derive(Clone, Copy)]
pub struct Span {
    pub since: i64,
    pub bucket: i64,
}

impl Span {
    pub fn parse(range: &str) -> Span {
        // How far back, and how wide each bar is, in seconds. Bandwidth is sampled every 10 seconds, so no bar is
        // narrower than that.
        let (back, bucket): (i64, i64) = match range {
            "5m" => (5 * 60, 10),
            "10m" => (10 * 60, 20),
            "30m" => (30 * 60, 60),
            "1h" => (3600, 60),
            "6h" => (6 * 3600, 5 * 60),
            "7d" => (7 * 86_400, 3600),
            "30d" => (30 * 86_400, 6 * 3600),
            _ => (86_400, 15 * 60), // 24h
        };
        Span { since: now_ms() - back * 1000, bucket: bucket * 1000 }
    }

    fn first(&self) -> i64 {
        self.since / self.bucket * self.bucket
    }

    fn len(&self) -> usize {
        ((now_ms() - self.first()) / self.bucket + 1).max(1) as usize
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
               detail TEXT, status INTEGER NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, ms INTEGER NOT NULL DEFAULT 0);
             CREATE INDEX IF NOT EXISTS requests_ts ON requests(ts);
             CREATE INDEX IF NOT EXISTS requests_pw_ts ON requests(pw, ts);
             CREATE TABLE IF NOT EXISTS samples (ts INTEGER NOT NULL, pw TEXT NOT NULL, bytes INTEGER NOT NULL, streams INTEGER NOT NULL);
             CREATE INDEX IF NOT EXISTS samples_ts ON samples(ts, pw);
             CREATE TABLE IF NOT EXISTS devices (
               pw TEXT NOT NULL, id TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL,
               info TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (pw, id));
             CREATE TABLE IF NOT EXISTS ips (
               pw TEXT NOT NULL, ip TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL,
               requests INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (pw, ip));",
        )?;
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

    pub fn sample(&self, pw: &str, bytes: u64, streams: u32) {
        let _ = self.tx.send(Event::Sample { ts: now_ms(), pw: pw.to_string(), bytes, streams });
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
        let db = self.db.lock().unwrap();
        let n = span.len();
        let first = span.first();
        let slot = |ts: i64| ((ts - first) / span.bucket).clamp(0, n as i64 - 1) as usize;
        let (mut requests, mut denied, mut bytes, mut streams) = (vec![0u64; n], vec![0u64; n], vec![0u64; n], vec![0u64; n]);
        let pw_sql = if pw.is_some() { " AND pw = ?2" } else { "" };
        let args = |extra: Option<&str>| -> Vec<rusqlite::types::Value> {
            let mut v = vec![rusqlite::types::Value::Integer(span.since)];
            if let Some(p) = extra {
                v.push(rusqlite::types::Value::Text(p.to_string()));
            }
            v
        };
        if let Ok(mut q) = db.prepare(&format!("SELECT ts, kind FROM requests WHERE ts >= ?1{pw_sql}")) {
            if let Ok(rows) = q.query_map(rusqlite::params_from_iter(args(pw)), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))) {
                for (ts, kind) in rows.flatten() {
                    if kind == "denied" { denied[slot(ts)] += 1 } else { requests[slot(ts)] += 1 }
                }
            }
        }
        if let Ok(mut q) = db.prepare(&format!("SELECT ts, SUM(bytes), SUM(streams) FROM samples WHERE ts >= ?1{pw_sql} GROUP BY ts")) {
            if let Ok(rows) = q.query_map(rusqlite::params_from_iter(args(pw)), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))) {
                for (ts, b, s) in rows.flatten() {
                    let i = slot(ts);
                    bytes[i] += b.max(0) as u64;
                    // The most streams open at once in this bar.
                    streams[i] = streams[i].max(s.max(0) as u64);
                }
            }
        }
        json!({ "from": first, "bucketMs": span.bucket, "requests": requests, "denied": denied, "bytes": bytes, "streams": streams })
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
        let db = self.db.lock().unwrap();
        let sql = format!("SELECT ts, pw, device, ip, kind, detail, status, bytes, ms FROM requests {} ORDER BY ts DESC LIMIT {}", if pw.is_some() { "WHERE pw = ?1" } else { "WHERE ?1 IS NULL" }, limit.min(500));
        let mut out = Vec::new();
        if let Ok(mut q) = db.prepare(&sql) {
            if let Ok(rows) = q.query_map(params![pw], |r| Ok(json!({
                "ts": r.get::<_, i64>(0)?, "pw": r.get::<_, String>(1)?, "device": r.get::<_, Option<String>>(2)?, "ip": r.get::<_, String>(3)?,
                "kind": r.get::<_, String>(4)?, "detail": r.get::<_, Option<String>>(5)?, "status": r.get::<_, i64>(6)?, "bytes": r.get::<_, i64>(7)?, "ms": r.get::<_, i64>(8)?,
            }))) {
                out.extend(rows.flatten());
            }
        }
        Value::Array(out)
    }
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
        }
    }
}

fn apply(conn: &mut Connection, batch: Vec<Event>) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    for event in batch {
        match event {
            Event::Request(r) => {
                tx.execute(
                    "INSERT INTO requests (ts, pw, device, ip, kind, detail, status, bytes, ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![r.ts, r.pw, r.device, r.ip, r.kind, r.detail, r.status as i64, r.bytes as i64, r.ms as i64],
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
            Event::Sample { ts, pw, bytes, streams } => {
                tx.execute("INSERT INTO samples (ts, pw, bytes, streams) VALUES (?1, ?2, ?3, ?4)", params![ts, pw, bytes as i64, streams as i64])?;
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
        Request { ts: now_ms(), pw: pw.into(), device: Some(device.into()), ip: ip.into(), kind, detail: Some("movie/tt0111161".into()), status: 200, bytes, ms: 5 }
    }

    fn device(id: &str) -> DeviceInfo {
        DeviceInfo { id: id.into(), name: Some("Sam’s iPhone".into()), model: Some("iPhone18,1".into()), ..Default::default() }
    }

    #[test]
    fn short_ranges() {
        for (range, back_s, bucket_s) in [("5m", 300, 10), ("10m", 600, 20), ("30m", 1800, 60), ("1h", 3600, 60), ("24h", 86_400, 900), ("nonsense", 86_400, 900)] {
            let span = Span::parse(range);
            assert_eq!(span.bucket, bucket_s * 1000, "{range}");
            let back = now_ms() - span.since;
            assert!((back - back_s * 1000).abs() < 2000, "{range}: {back}");
            // About 30 bars for each of the short ranges.
            if range.ends_with('m') {
                assert!(span.len() <= 32, "{range}: {}", span.len());
            }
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
            a.request(Request { ts: now_ms(), pw: "-".into(), device: None, ip: "6.6.6.6".into(), kind: "denied", detail: None, status: 401, bytes: 0, ms: 0 });
        }
        a.purge("gone");
        settle();
        let o = a.overview(Span::parse("24h"));
        assert_eq!(o["totals"]["denied"], DENIED_PER_MINUTE as i64);
        assert_eq!(o["totals"]["requests"], 0);
        assert!(a.password(Span::parse("24h"), "gone")["devices"].as_array().unwrap().is_empty());
        std::fs::remove_dir_all(dir).ok();
    }
}
