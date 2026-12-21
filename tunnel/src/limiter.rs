//! The tunnel's overall bandwidth limit: every stream of every password draws from one bucket, so all of them
//! together stay within it. (A password's own "max file bitrate" doesn't slow anything: it only decides which
//! files the apps offer.)

use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

/// Seconds of the limit that can go out at once: a seek or a player filling its buffer isn't slowed by the
/// limit unless the tunnel has been busy for this long.
pub const BURST_SECS: f64 = 3.0;

pub struct Limiter {
    /// Bytes per second; 0 means no limit.
    rate: AtomicU64,
    bucket: Mutex<Bucket>,
}

struct Bucket {
    /// Bytes that may be sent now. Negative while the tunnel is "in debt" from a chunk just sent.
    tokens: f64,
    last: Instant,
}

impl Limiter {
    pub fn new(limit_mbps: Option<f64>) -> Limiter {
        // Starts full: the first few seconds go out at once.
        let limiter = Limiter { rate: AtomicU64::new(0), bucket: Mutex::new(Bucket { tokens: f64::MAX, last: Instant::now() }) };
        limiter.set_mbps(limit_mbps);
        limiter
    }

    /// Megabits per second (10 Mbps = 1,250,000 bytes a second). `None` is no limit.
    pub fn set_mbps(&self, limit_mbps: Option<f64>) {
        let bytes = match limit_mbps {
            Some(mbps) if mbps.is_finite() && mbps > 0.0 => ((mbps * 1_000_000.0 / 8.0) as u64).max(1),
            _ => 0,
        };
        self.rate.store(bytes, Ordering::Relaxed);
    }

    /// Waits until `n` more bytes may go out. Unused allowance is saved for up to `BURST_SECS`.
    pub async fn take(&self, n: usize) {
        let rate = self.rate.load(Ordering::Relaxed);
        if rate == 0 {
            return;
        }
        let wait = {
            let mut bucket = self.bucket.lock().unwrap_or_else(|e| e.into_inner());
            let now = Instant::now();
            let rate = rate as f64;
            let saved = now.duration_since(bucket.last).as_secs_f64() * rate;
            bucket.tokens = (bucket.tokens + saved).min(rate * BURST_SECS);
            bucket.last = now;
            bucket.tokens -= n as f64;
            if bucket.tokens >= 0.0 { 0.0 } else { -bucket.tokens / rate }
        };
        // Waits in short steps, so a limit that is raised or removed applies at once, not after this wait.
        let until = Instant::now() + Duration::from_secs_f64(wait);
        while self.rate.load(Ordering::Relaxed) == rate {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            tokio::time::sleep(left.min(Duration::from_millis(100))).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn no_limit_never_waits() {
        let limiter = Limiter::new(None);
        let start = Instant::now();
        limiter.take(100_000_000).await;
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
}
