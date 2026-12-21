//! Bandwidth cap for one password. Every stream the password has open draws from the same bucket, so the
//! cap is for the password as a whole, not per stream.

use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

pub struct Limiter {
    /// Bytes per second; 0 means no cap.
    rate: AtomicU64,
    bucket: Mutex<Bucket>,
}

struct Bucket {
    /// Bytes that may be sent now. Negative while the password is "in debt" from a chunk just sent.
    tokens: f64,
    last: Instant,
}

impl Limiter {
    pub fn new(cap_mbps: Option<f64>) -> Limiter {
        let limiter = Limiter { rate: AtomicU64::new(0), bucket: Mutex::new(Bucket { tokens: 0.0, last: Instant::now() }) };
        limiter.set_cap_mbps(cap_mbps);
        limiter
    }

    /// Megabits per second as the viewer sees them (10 Mbps = 1,250,000 bytes a second).
    pub fn set_cap_mbps(&self, cap_mbps: Option<f64>) {
        let bytes = match cap_mbps {
            Some(mbps) if mbps.is_finite() && mbps > 0.0 => ((mbps * 1_000_000.0 / 8.0) as u64).max(1),
            _ => 0,
        };
        self.rate.store(bytes, Ordering::Relaxed);
    }

    /// Waits until `n` more bytes may go out. The bucket starts empty, so the cap holds from the first
    /// byte. Allowance that goes unused (a paused video) is saved for up to one second, so a seek right
    /// after a pause isn't slowed more than the cap says.
    pub async fn take(&self, n: usize) {
        let rate = self.rate.load(Ordering::Relaxed);
        if rate == 0 {
            return;
        }
        let wait = {
            let mut bucket = self.bucket.lock().unwrap_or_else(|e| e.into_inner());
            let now = Instant::now();
            let rate = rate as f64;
            bucket.tokens = (bucket.tokens + now.duration_since(bucket.last).as_secs_f64() * rate).min(rate);
            bucket.last = now;
            bucket.tokens -= n as f64;
            if bucket.tokens >= 0.0 { 0.0 } else { -bucket.tokens / rate }
        };
        if wait > 0.0 {
            tokio::time::sleep(Duration::from_secs_f64(wait)).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn uncapped_never_waits() {
        let limiter = Limiter::new(None);
        let start = Instant::now();
        limiter.take(100_000_000).await;
        assert!(start.elapsed() < Duration::from_millis(50));
    }

    #[tokio::test]
    async fn capped_holds_the_average_rate() {
        // 8 Mbps = 1 MB/s, and a new bucket starts empty, so 2 MB takes about 2 s.
        let limiter = Limiter::new(Some(8.0));
        let start = Instant::now();
        for _ in 0..20 {
            limiter.take(100_000).await;
        }
        let took = start.elapsed().as_secs_f64();
        assert!((1.8..2.5).contains(&took), "took {took}s");
    }

    #[tokio::test]
    async fn unused_allowance_is_saved_for_up_to_a_second() {
        let limiter = Limiter::new(Some(8.0));
        tokio::time::sleep(Duration::from_millis(1300)).await;
        let start = Instant::now();
        limiter.take(1_000_000).await; // one second's worth, saved while idle
        assert!(start.elapsed() < Duration::from_millis(100), "{:?}", start.elapsed());
        limiter.take(500_000).await; // nothing is saved now
        assert!(start.elapsed() >= Duration::from_millis(400), "{:?}", start.elapsed());
    }

    #[tokio::test]
    async fn cap_changes_apply_to_a_running_limiter() {
        let limiter = Limiter::new(Some(0.008)); // 1 KB/s
        limiter.set_cap_mbps(None);
        let start = Instant::now();
        limiter.take(10_000_000).await;
        assert!(start.elapsed() < Duration::from_millis(50));
    }
}
