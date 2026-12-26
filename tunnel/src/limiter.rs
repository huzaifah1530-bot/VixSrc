//! The tunnel's overall bandwidth limit, shared by every password. (A password's own "max file bitrate" doesn't
//! slow anything: it only decides which files the apps offer.)
//!
//! Two kinds of traffic draw from it:
//!
//! - **Streams** (anything being played) come first. They share one bucket, as they always have.
//! - **Downloads** (files being saved on a device) get what streams leave, and never less than a reserve
//!   (`DOWNLOAD_RESERVE_MBPS`) while any download is running, so a busy evening can't stop them altogether. What
//!   the downloads don't use of the reserve, streams may use.
//!
//! What downloads get is shared fairly: first equally between the passwords downloading, then equally between each
//! password's own downloads. A download that can't use its whole share (a slow phone, a slow Real-Debrid server)
//! leaves the rest to the others, and gets its share back as soon as it pushes for more.
//!
//! Nothing runs in the background: the shares are worked out again, at most every `PLAN_EVERY`, by whichever
//! stream or download asks for bytes next.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// Seconds of the limit that streams can send at once: a seek or a player filling its buffer isn't slowed by the
/// limit unless the tunnel has been busy for this long.
pub const BURST_SECS: f64 = 3.0;
/// Kept for downloads while any is running, whatever streams want.
pub const DOWNLOAD_RESERVE_MBPS: f64 = 50.0;
/// Below this tunnel limit the reserve is half the limit, so streams are never left with nothing.
const SMALL_LIMIT_MBPS: f64 = 2.0 * DOWNLOAD_RESERVE_MBPS;
/// A download's own bucket holds this many seconds of its share.
const DOWNLOAD_BURST_SECS: f64 = 0.5;
/// How often the shares are worked out again.
const PLAN_EVERY: Duration = Duration::from_millis(100);
/// How quickly measured speeds follow what is really sent (the time constant of the moving average).
const SMOOTHING_SECS: f64 = 0.5;
/// A download that used less than this part of what it was given is taken to want no more than it used…
const SATISFIED: f64 = 0.9;
/// …plus this much, so it can speed up again.
const HEADROOM: f64 = 1.5;
/// The longest a waiting stream or download sleeps before looking at its share again.
const STEP: Duration = Duration::from_millis(100);

fn bytes_per_sec(mbps: f64) -> f64 {
    mbps * 1_000_000.0 / 8.0
}

pub struct Limiter {
    /// Bytes per second for the whole tunnel; 0 means no limit.
    rate: AtomicU64,
    inner: Mutex<Inner>,
}

struct Inner {
    /// Streams' bucket. Its rate is the limit, less what downloads are using of their reserve.
    stream: Bucket,
    stream_rate: f64,
    /// Bytes streams took since the last plan, and their smoothed speed.
    stream_used: u64,
    stream_speed: f64,
    downloads: HashMap<u64, Download>,
    next_id: u64,
    planned: Instant,
    /// Set when something changed that the next request must not wait for a plan to see.
    replan: bool,
}

struct Bucket {
    /// Bytes that may be sent now. Negative while in debt from a chunk just sent.
    tokens: f64,
    last: Instant,
}

impl Bucket {
    fn refill(&mut self, now: Instant, rate: f64, burst_secs: f64) {
        let saved = now.duration_since(self.last).as_secs_f64() * rate;
        self.tokens = (self.tokens + saved).min(rate * burst_secs);
        self.last = now;
    }
}

struct Download {
    pw: String,
    bucket: Bucket,
    /// Bytes a second this download may take now.
    share: f64,
    used: u64,
    speed: f64,
    /// Not planned for yet: it wants as much as it can get.
    fresh: bool,
}

/// One download's place in the limiter. Dropping it gives its share back.
pub struct DownloadLane {
    limiter: Arc<Limiter>,
    id: u64,
}

impl Drop for DownloadLane {
    fn drop(&mut self) {
        self.limiter.lock().downloads.remove(&self.id);
    }
}

impl DownloadLane {
    /// Waits until `n` more bytes of this download may go out.
    pub async fn take(&self, n: usize) {
        self.limiter.take_download(self.id, n).await
    }
}

impl Limiter {
    pub fn new(limit_mbps: Option<f64>) -> Limiter {
        let now = Instant::now();
        let limiter = Limiter {
            rate: AtomicU64::new(0),
            inner: Mutex::new(Inner {
                // Starts full: the first few seconds go out at once.
                stream: Bucket { tokens: f64::MAX, last: now }, stream_rate: 0.0, stream_used: 0, stream_speed: 0.0,
                downloads: HashMap::new(), next_id: 1, planned: now, replan: true,
            }),
        };
        limiter.set_mbps(limit_mbps);
        limiter
    }

    /// Megabits per second (10 Mbps = 1,250,000 bytes a second). `None` is no limit.
    pub fn set_mbps(&self, limit_mbps: Option<f64>) {
        let bytes = match limit_mbps {
            Some(mbps) if mbps.is_finite() && mbps > 0.0 => (bytes_per_sec(mbps) as u64).max(1),
            _ => 0,
        };
        self.rate.store(bytes, Ordering::Relaxed);
        // Applies now, not at the next plan.
        let mut inner = self.lock();
        inner.replan = true;
        self.plan(&mut inner, Instant::now());
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Starts a download for a password.
    pub fn download(self: &Arc<Self>, pw: &str) -> DownloadLane {
        let now = Instant::now();
        let mut inner = self.lock();
        let id = inner.next_id;
        inner.next_id += 1;
        inner.downloads.insert(id, Download { pw: pw.to_string(), bucket: Bucket { tokens: 0.0, last: now }, share: 0.0, used: 0, speed: 0.0, fresh: true });
        // The new download gets its share at once.
        inner.replan = true;
        self.plan(&mut inner, now);
        DownloadLane { limiter: self.clone(), id }
    }

    /// Waits until `n` more bytes of a stream may go out.
    pub async fn take(&self, n: usize) {
        {
            let mut inner = self.lock();
            let now = Instant::now();
            self.plan(&mut inner, now);
            inner.stream_used += n as u64;
            if self.rate.load(Ordering::Relaxed) == 0 {
                return;
            }
            let rate = inner.stream_rate;
            inner.stream.refill(now, rate, BURST_SECS);
            inner.stream.tokens -= n as f64;
        }
        loop {
            let wait = {
                let mut inner = self.lock();
                let now = Instant::now();
                self.plan(&mut inner, now);
                if self.rate.load(Ordering::Relaxed) == 0 {
                    return;
                }
                let rate = inner.stream_rate;
                inner.stream.refill(now, rate, BURST_SECS);
                if inner.stream.tokens >= 0.0 {
                    return;
                }
                -inner.stream.tokens / rate.max(1.0)
            };
            tokio::time::sleep(Duration::from_secs_f64(wait).min(STEP)).await;
        }
    }

    async fn take_download(&self, id: u64, n: usize) {
        {
            let mut inner = self.lock();
            let now = Instant::now();
            self.plan(&mut inner, now);
            let unlimited = self.rate.load(Ordering::Relaxed) == 0;
            let Some(d) = inner.downloads.get_mut(&id) else { return };
            d.used += n as u64;
            if unlimited {
                return;
            }
            let share = d.share;
            d.bucket.refill(now, share, DOWNLOAD_BURST_SECS);
            d.bucket.tokens -= n as f64;
        }
        loop {
            let wait = {
                let mut inner = self.lock();
                let now = Instant::now();
                self.plan(&mut inner, now);
                let unlimited = self.rate.load(Ordering::Relaxed) == 0;
                let Some(d) = inner.downloads.get_mut(&id) else { return };
                if unlimited {
                    return;
                }
                let share = d.share;
                d.bucket.refill(now, share, DOWNLOAD_BURST_SECS);
                if d.bucket.tokens >= 0.0 {
                    return;
                }
                -d.bucket.tokens / share.max(1.0)
            };
            tokio::time::sleep(Duration::from_secs_f64(wait).min(STEP)).await;
        }
    }

    /// Works out the streams' rate and each download's share again, when the last plan is old enough.
    fn plan(&self, inner: &mut Inner, now: Instant) {
        let dt = now.duration_since(inner.planned);
        if dt < PLAN_EVERY && !inner.replan {
            return;
        }
        inner.planned = now;
        inner.replan = false;
        let dt = dt.as_secs_f64().max(0.001);
        let blend = 1.0 - (-dt / SMOOTHING_SECS).exp();
        let measured = inner.stream_used as f64 / dt;
        inner.stream_speed += (measured - inner.stream_speed) * blend;
        inner.stream_used = 0;
        for d in inner.downloads.values_mut() {
            let measured = d.used as f64 / dt;
            d.speed += (measured - d.speed) * blend;
            d.used = 0;
        }

        let limit = self.rate.load(Ordering::Relaxed) as f64;
        if limit == 0.0 {
            inner.stream_rate = 0.0;
            for d in inner.downloads.values_mut() {
                d.share = f64::INFINITY;
                d.fresh = false;
            }
            return;
        }
        if inner.downloads.is_empty() {
            inner.stream_rate = limit;
            return;
        }
        let reserve = if limit <= bytes_per_sec(SMALL_LIMIT_MBPS) { limit / 2.0 } else { bytes_per_sec(DOWNLOAD_RESERVE_MBPS) };
        let downloading: f64 = inner.downloads.values().map(|d| d.speed).sum();
        // Streams may use whatever of the reserve downloads leave.
        inner.stream_rate = (limit - reserve.min(downloading)).max(1.0);
        let pool = (limit - inner.stream_speed).max(reserve);
        let shares = shares(pool, inner.downloads.iter().map(|(id, d)| (*id, d.pw.as_str(), demand(d))));
        for (id, share) in shares {
            if let Some(d) = inner.downloads.get_mut(&id) {
                d.share = share.max(1.0);
                d.fresh = false;
            }
        }
    }
}

/// What a download is taken to want: everything, unless it used clearly less than it was given last time.
fn demand(d: &Download) -> f64 {
    if d.fresh || !d.share.is_finite() || d.speed >= d.share * SATISFIED {
        f64::INFINITY
    } else {
        (d.speed * HEADROOM).max(1.0)
    }
}

/// Splits `amount` between those who want `wants`: nobody gets more than they want, everyone else gets the same,
/// and what is left once everyone has what they want is split evenly too (so a download that speeds up isn't held
/// back until the next plan).
fn split(amount: f64, wants: &[f64]) -> Vec<f64> {
    let mut given = vec![0.0; wants.len()];
    let mut order: Vec<usize> = (0..wants.len()).collect();
    order.sort_by(|&a, &b| wants[a].total_cmp(&wants[b]));
    let mut left = amount;
    for (i, &k) in order.iter().enumerate() {
        let even = left / (order.len() - i) as f64;
        given[k] = wants[k].min(even);
        left -= given[k];
    }
    if left > 0.0 && !given.is_empty() {
        let extra = left / given.len() as f64;
        for g in &mut given {
            *g += extra;
        }
    }
    given
}

/// Each download's share of `pool`: split between the passwords first, then between each password's downloads.
fn shares<'a>(pool: f64, downloads: impl Iterator<Item = (u64, &'a str, f64)>) -> Vec<(u64, f64)> {
    let mut by_pw: HashMap<&str, Vec<(u64, f64)>> = HashMap::new();
    for (id, pw, want) in downloads {
        by_pw.entry(pw).or_default().push((id, want));
    }
    let groups: Vec<Vec<(u64, f64)>> = by_pw.into_values().collect();
    let pw_wants: Vec<f64> = groups.iter().map(|g| g.iter().map(|(_, w)| w).sum()).collect();
    let pw_given = split(pool, &pw_wants);
    let mut out = Vec::new();
    for (group, amount) in groups.iter().zip(pw_given) {
        let wants: Vec<f64> = group.iter().map(|(_, w)| *w).collect();
        for ((id, _), share) in group.iter().zip(split(amount, &wants)) {
            out.push((*id, share));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn no_limit_never_waits() {
        let limiter = Arc::new(Limiter::new(None));
        let start = Instant::now();
        limiter.take(100_000_000).await;
        limiter.download("a").take(100_000_000).await;
        assert!(start.elapsed() < Duration::from_millis(50));
    }

    #[tokio::test]
    async fn a_burst_goes_at_once_then_the_rate_holds() {
        // 8 Mbps = 1 MB/s: the first 3 MB (the burst) go at once, the next 2 MB take about 2 s.
        let limiter = Limiter::new(Some(8.0));
        let start = Instant::now();
        for _ in 0..30 {
            limiter.take(100_000).await;
        }
        assert!(start.elapsed() < Duration::from_millis(100), "the burst waited {:?}", start.elapsed());
        for _ in 0..20 {
            limiter.take(100_000).await;
        }
        let took = start.elapsed().as_secs_f64();
        assert!((1.8..2.6).contains(&took), "took {took}s");
    }

    #[tokio::test]
    async fn a_changed_limit_applies_to_a_running_limiter() {
        let limiter = Limiter::new(Some(0.008)); // 1 KB/s
        limiter.take(3_000).await; // uses up the burst
        limiter.set_mbps(None);
        let start = Instant::now();
        limiter.take(10_000_000).await;
        assert!(start.elapsed() < Duration::from_millis(50));
    }

    #[test]
    fn split_is_max_min_fair() {
        let close = |a: &[f64], b: &[f64]| a.iter().zip(b).all(|(x, y)| (x - y).abs() < 1e-6);
        assert!(close(&split(90.0, &[f64::INFINITY, f64::INFINITY, f64::INFINITY]), &[30.0, 30.0, 30.0]));
        // One wants 10: the other two share the 80 it leaves.
        assert!(close(&split(90.0, &[10.0, f64::INFINITY, f64::INFINITY]), &[10.0, 40.0, 40.0]));
        // Everyone wants little: the rest is spread evenly.
        assert!(close(&split(90.0, &[10.0, 20.0]), &[40.0, 50.0]));
    }

    #[test]
    fn passwords_share_first_then_their_downloads() {
        // Alice has two downloads, Bob one: Alice and Bob get 45 each, Alice's two 22.5 each.
        let got: HashMap<u64, f64> = shares(90.0, [(1, "alice", f64::INFINITY), (2, "alice", f64::INFINITY), (3, "bob", f64::INFINITY)].into_iter()).into_iter().collect();
        assert!((got[&1] - 22.5).abs() < 1e-6 && (got[&2] - 22.5).abs() < 1e-6 && (got[&3] - 45.0).abs() < 1e-6, "{got:?}");
        // Bob only manages 10: Alice's downloads take what he leaves.
        let got: HashMap<u64, f64> = shares(90.0, [(1, "alice", f64::INFINITY), (2, "alice", f64::INFINITY), (3, "bob", 10.0)].into_iter()).into_iter().collect();
        assert!((got[&1] - 40.0).abs() < 1e-6 && (got[&3] - 10.0).abs() < 1e-6, "{got:?}");
    }

    /// Pushes as hard as it can (or at most `pace` bytes a second) for `secs`, and returns the bytes it got
    /// through in the last part of that time, once the shares have settled.
    async fn push(limiter: Arc<Limiter>, lane: Option<DownloadLane>, secs: f64, pace: Option<f64>) -> f64 {
        const CHUNK: usize = 16_384;
        let start = Instant::now();
        let settle = 1.0;
        let mut counted = 0usize;
        while start.elapsed().as_secs_f64() < secs {
            match &lane {
                Some(l) => l.take(CHUNK).await,
                None => limiter.take(CHUNK).await,
            }
            if start.elapsed().as_secs_f64() >= settle {
                counted += CHUNK;
            }
            if let Some(pace) = pace {
                tokio::time::sleep(Duration::from_secs_f64(CHUNK as f64 / pace)).await;
            }
        }
        counted as f64 / (secs - settle)
    }

    /// A limiter whose streams have used their starting burst.
    async fn busy(mbps: f64) -> Arc<Limiter> {
        let limiter = Arc::new(Limiter::new(Some(mbps)));
        limiter.lock().stream.tokens = 0.0;
        limiter
    }

    fn near(got: f64, want: f64, slack: f64) -> bool {
        (got - want).abs() <= want * slack
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn two_downloads_split_evenly() {
        let limiter = busy(8.0).await; // 1 MB/s
        let (a, b) = (limiter.download("pw"), limiter.download("pw"));
        let (x, y) = tokio::join!(push(limiter.clone(), Some(a), 3.0, None), push(limiter.clone(), Some(b), 3.0, None));
        assert!(near(x, 500_000.0, 0.2) && near(y, 500_000.0, 0.2), "{x} {y}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_password_with_two_downloads_gets_the_same_as_one_with_one() {
        let limiter = busy(8.0).await;
        let (a1, a2, b) = (limiter.download("alice"), limiter.download("alice"), limiter.download("bob"));
        let (x, y, z) = tokio::join!(
            push(limiter.clone(), Some(a1), 3.0, None), push(limiter.clone(), Some(a2), 3.0, None), push(limiter.clone(), Some(b), 3.0, None));
        assert!(near(x, 250_000.0, 0.25) && near(y, 250_000.0, 0.25) && near(z, 500_000.0, 0.2), "{x} {y} {z}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_slow_download_leaves_its_share_to_the_other() {
        let limiter = busy(8.0).await;
        let (slow, fast) = (limiter.download("a"), limiter.download("b"));
        let (s, f) = tokio::join!(push(limiter.clone(), Some(slow), 3.0, Some(100_000.0)), push(limiter.clone(), Some(fast), 3.0, None));
        assert!(s < 130_000.0, "slow got {s}");
        assert!(f > 780_000.0, "fast got {f}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_slow_download_that_speeds_up_gets_its_share_back() {
        let limiter = busy(8.0).await;
        let (late, fast) = (limiter.download("a"), limiter.download("b"));
        let sped_up = async move {
            // Slow for 1.5 s, then as fast as it can until 4 s; what counts is the last 1.5 s.
            let start = Instant::now();
            while start.elapsed().as_secs_f64() < 1.5 {
                late.take(16_384).await;
                tokio::time::sleep(Duration::from_secs_f64(16_384.0 / 100_000.0)).await;
            }
            let mut counted = 0.0;
            while start.elapsed().as_secs_f64() < 4.0 {
                late.take(16_384).await;
                if start.elapsed().as_secs_f64() >= 2.5 {
                    counted += 16_384.0;
                }
            }
            counted / 1.5
        };
        let other = async move {
            let start = Instant::now();
            let mut counted = 0.0;
            while start.elapsed().as_secs_f64() < 4.0 {
                fast.take(16_384).await;
                if start.elapsed().as_secs_f64() >= 2.5 {
                    counted += 16_384.0;
                }
            }
            counted / 1.5
        };
        let (l, f) = tokio::join!(sped_up, other);
        assert!(near(l, 500_000.0, 0.2) && near(f, 500_000.0, 0.2), "{l} {f}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn streams_come_first_down_to_the_download_reserve() {
        // 200 Mbps = 25 MB/s, with 50 Mbps (6.25 MB/s) kept for downloads.
        let limiter = busy(200.0).await;
        let lane = limiter.download("a");
        let (s, d) = tokio::join!(push(limiter.clone(), None, 3.0, None), push(limiter.clone(), Some(lane), 3.0, None));
        assert!(near(s, 18_750_000.0, 0.15), "stream got {s}");
        assert!(near(d, 6_250_000.0, 0.2), "download got {d}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_small_limit_keeps_half_for_downloads() {
        let limiter = busy(8.0).await;
        let lane = limiter.download("a");
        let (s, d) = tokio::join!(push(limiter.clone(), None, 3.0, None), push(limiter.clone(), Some(lane), 3.0, None));
        assert!(near(s, 500_000.0, 0.2) && near(d, 500_000.0, 0.2), "{s} {d}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn streams_use_what_downloads_leave_of_the_reserve() {
        let limiter = busy(8.0).await;
        let lane = limiter.download("a");
        let (s, d) = tokio::join!(push(limiter.clone(), None, 3.0, None), push(limiter.clone(), Some(lane), 3.0, Some(100_000.0)));
        assert!(d < 130_000.0, "download got {d}");
        assert!(s > 780_000.0, "stream got {s}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn downloads_get_what_streams_leave() {
        // A quiet stream (100 KB/s of 1 MB/s): the download takes the rest.
        let limiter = busy(8.0).await;
        let lane = limiter.download("a");
        let (s, d) = tokio::join!(push(limiter.clone(), None, 3.0, Some(100_000.0)), push(limiter.clone(), Some(lane), 3.0, None));
        assert!(s < 130_000.0, "stream got {s}");
        assert!(d > 780_000.0, "download got {d}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_stream_alone_gets_the_whole_limit_again_once_downloads_end() {
        let limiter = busy(8.0).await;
        drop(limiter.download("a"));
        let s = push(limiter.clone(), None, 2.5, None).await;
        assert!(near(s, 1_000_000.0, 0.15), "stream got {s}");
    }
}
