//! In-process metrics collector for observability.
//!
//! Maintains counters and latency samples. All values are reset on process
//! restart unless persistence is enabled.

use crate::scheduler::{Clock, SystemClock};

#[cfg(test)]
use crate::scheduler::FakeClock;

/// A single settled request recorded in the recent-requests log.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentRequest {
    pub t: u64,
    pub path: String,
    pub method: String,
    pub status: u16,
    pub latency_ms: u64,
    pub retries: u32,
}

/// Snapshot of metrics for observability (derived values included).
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetricsSnapshot {
    pub attempts: u64,
    pub completions: u64,
    pub failures: u64,
    pub status429: u64,
    pub retries: u64,
    pub queue_rejections: u64,
    pub abandoned: u64,
    pub average_latency_ms: u64,
    pub recent_latency_ms: Vec<u64>,
    pub recent_requests: Vec<RecentRequest>,
    pub uptime_ms: u64,
}

/// In-process metrics collector.
///
/// Counters track request outcomes; latency samples and recent-request log
/// are rolling buffers. All values reset on process restart unless restored
/// from a persisted snapshot.
#[derive(Debug, Clone)]
pub struct Metrics<C: Clock = SystemClock> {
    clock: C,
    attempts: u64,
    completions: u64,
    failures: u64,
    status429: u64,
    retries: u64,
    queue_rejections: u64,
    abandoned: u64,
    latency_ms: Vec<u64>,
    max_latency_samples: usize,
    recent_request_log: Vec<RecentRequest>,
    max_request_samples: usize,
    start_time_ms: u64,
}

impl Default for Metrics<SystemClock> {
    fn default() -> Self {
        Self::new(SystemClock)
    }
}

impl<C: Clock> Metrics<C> {
    /// Create a new metrics collector with the given clock.
    pub fn new(clock: C) -> Self {
        let now = clock.now_ms();
        Self {
            clock,
            attempts: 0,
            completions: 0,
            failures: 0,
            status429: 0,
            retries: 0,
            queue_rejections: 0,
            abandoned: 0,
            latency_ms: Vec::new(),
            max_latency_samples: 200,
            recent_request_log: Vec::new(),
            max_request_samples: 50,
            start_time_ms: now,
        }
    }

    /// Count an upstream attempt.
    pub fn record_attempt(&mut self) {
        self.attempts += 1;
    }

    /// Count a successful completion and record its latency.
    pub fn record_completion(&mut self, latency_ms: u64) {
        self.completions += 1;
        self._add_latency(latency_ms);
    }

    /// Count a failure and record its latency.
    pub fn record_failure(&mut self, latency_ms: u64) {
        self.failures += 1;
        self._add_latency(latency_ms);
    }

    /// Count an HTTP 429 response (independent of retry budget).
    pub fn record_429(&mut self) {
        self.status429 += 1;
    }

    /// Count a retry attempt.
    pub fn record_retry(&mut self) {
        self.retries += 1;
    }

    /// Count a queue rejection (queue full → 503).
    pub fn record_queue_rejection(&mut self) {
        self.queue_rejections += 1;
    }

    /// Count a request the client walked away from after it was attempted.
    pub fn record_abandoned(&mut self) {
        self.abandoned += 1;
    }

    fn _add_latency(&mut self, ms: u64) {
        self.latency_ms.push(ms);
        if self.latency_ms.len() > self.max_latency_samples {
            let keep_from = self.latency_ms.len() - self.max_latency_samples;
            self.latency_ms = self.latency_ms.split_off(keep_from);
        }
    }

    /// Average latency over the rolling sample (0 when no samples).
    pub fn average_latency_ms(&self) -> u64 {
        if self.latency_ms.is_empty() {
            return 0;
        }
        let sum: u64 = self.latency_ms.iter().sum();
        sum / self.latency_ms.len() as u64
    }

    /// Most recent `count` latency samples (newest first).
    pub fn recent_latency_ms(&self, count: usize) -> Vec<u64> {
        let start = self.latency_ms.len().saturating_sub(count);
        self.latency_ms[start..].iter().rev().copied().collect()
    }

    /// Record one settled request for the recent-requests view.
    ///
    /// Recording never panics; on any unexpected error it degrades silently.
    pub fn record_request(
        &mut self,
        path: &str,
        method: Option<&str>,
        status: Option<u16>,
        latency_ms: Option<u64>,
        retries: Option<u32>,
    ) {
        let t = self.clock.now_ms();
        self.recent_request_log.push(RecentRequest {
            t,
            path: path.to_string(),
            method: method
                .map(|m| m.to_uppercase())
                .unwrap_or_else(|| "–".to_string()),
            status: status.unwrap_or(0),
            latency_ms: latency_ms.unwrap_or(0),
            retries: retries.unwrap_or(0),
        });
        if self.recent_request_log.len() > self.max_request_samples {
            let keep_from = self.recent_request_log.len() - self.max_request_samples;
            self.recent_request_log = self.recent_request_log.split_off(keep_from);
        }
        // Metrics recording must never crash a request; degrade silently.
    }

    /// Most recent settled requests, newest first, up to `count`.
    pub fn recent_requests(&self, count: usize) -> Vec<&RecentRequest> {
        let mut v: Vec<&RecentRequest> = self.recent_request_log.iter().rev().collect();
        v.truncate(count);
        v
    }

    /// Milliseconds since the collector was created.
    pub fn uptime_ms(&self) -> u64 {
        self.clock.now_ms().saturating_sub(self.start_time_ms)
    }

    /// Snapshot of current metrics for observability.
    pub fn snapshot(&self) -> MetricsSnapshot {
        MetricsSnapshot {
            attempts: self.attempts,
            completions: self.completions,
            failures: self.failures,
            status429: self.status429,
            retries: self.retries,
            queue_rejections: self.queue_rejections,
            abandoned: self.abandoned,
            average_latency_ms: self.average_latency_ms(),
            recent_latency_ms: self.recent_latency_ms(10),
            recent_requests: self.recent_requests(10).into_iter().cloned().collect(),
            uptime_ms: self.uptime_ms(),
        }
    }

    /// Restore counters and latency samples from a persisted snapshot.
    ///
    /// Only data fields are copied. `recent_request_log` is not restored
    /// (matches JS: restores only metrics + adaptive + dispatch timestamps,
    /// never queued/in-flight requests or active cooldown).
    pub fn restore(&mut self, snapshot: &MetricsSnapshot) {
        self.attempts = snapshot.attempts;
        self.completions = snapshot.completions;
        self.failures = snapshot.failures;
        self.status429 = snapshot.status429;
        self.retries = snapshot.retries;
        self.queue_rejections = snapshot.queue_rejections;
        self.abandoned = snapshot.abandoned;
        self.latency_ms = snapshot.recent_latency_ms.clone();
        if self.latency_ms.len() > self.max_latency_samples {
            let keep_from = self.latency_ms.len() - self.max_latency_samples;
            self.latency_ms = self.latency_ms.split_off(keep_from);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn record_attempt_and_completion() {
        let clock = FakeClock::new(1000);
        let mut m = Metrics::new(clock.clone());
        m.record_attempt();
        m.record_completion(42);
        assert_eq!(m.attempts, 1);
        assert_eq!(m.completions, 1);
        assert_eq!(m.failures, 0);
        assert_eq!(m.average_latency_ms(), 42);
    }

    #[test]
    fn record_failure_adds_latency() {
        let mut m = Metrics::new(FakeClock::new(1000));
        m.record_failure(100);
        assert_eq!(m.failures, 1);
        assert_eq!(m.average_latency_ms(), 100);
    }

    #[test]
    fn average_latency_with_no_samples_is_zero() {
        let m = Metrics::new(FakeClock::new(1000));
        assert_eq!(m.average_latency_ms(), 0);
    }

    #[test]
    fn record_429_and_retry_are_independent() {
        let mut m = Metrics::new(FakeClock::new(1000));
        m.record_429();
        m.record_429();
        m.record_retry();
        assert_eq!(m.status429, 2);
        assert_eq!(m.retries, 1);
    }

    #[test]
    fn record_queue_rejection_and_abandoned() {
        let mut m = Metrics::new(FakeClock::new(1000));
        m.record_queue_rejection();
        m.record_abandoned();
        assert_eq!(m.queue_rejections, 1);
        assert_eq!(m.abandoned, 1);
    }

    #[test]
    fn recent_requests_newest_first_with_defaults() {
        let clock = FakeClock::new(1000);
        let mut m = Metrics::new(clock.clone());
        m.record_request(
            "/v1/chat/completions",
            Some("POST"),
            Some(200),
            Some(1234),
            Some(1),
        );
        m.record_request("/_/status", Some("GET"), Some(200), Some(45), None);

        let recent = m.recent_requests(10);
        assert_eq!(recent.len(), 2);
        // newest first
        assert_eq!(recent[0].path, "/_/status");
        assert_eq!(recent[0].method, "GET");
        assert_eq!(recent[0].status, 200);
        assert_eq!(recent[0].latency_ms, 45);
        assert_eq!(recent[0].retries, 0);
        assert!(recent[0].t > 0);
        assert_eq!(recent[1].path, "/v1/chat/completions");
        assert_eq!(recent[1].retries, 1);
    }

    #[test]
    fn record_request_normalizes_missing_fields_and_caps_buffer() {
        let clock = FakeClock::new(1000);
        let mut m = Metrics::new(clock.clone());
        m.record_request("/a", None, None, None, None);

        let r = m.recent_requests(10)[0];
        assert_eq!(r.method, "–");
        assert_eq!(r.status, 0);
        assert_eq!(r.latency_ms, 0);
        assert_eq!(r.retries, 0);

        // Cap at max_request_samples (50): record 70, expect 50 newest.
        for i in 0..70u32 {
            m.record_request(&format!("/p/{i}"), None, None, None, None);
        }
        let capped = m.recent_requests(60);
        assert_eq!(capped.len(), 50);
        assert_eq!(capped[0].path, "/p/69");
        assert_eq!(capped[49].path, "/p/20");
    }

    #[test]
    fn snapshot_includes_recent_requests() {
        let clock = FakeClock::new(1000);
        let mut m = Metrics::new(clock.clone());
        m.record_request("/v1/chat/completions", None, Some(200), None, None);
        let snap = m.snapshot();
        assert!(snap.recent_requests.len() >= 1);
        assert_eq!(snap.recent_requests[0].path, "/v1/chat/completions");
        assert_eq!(snap.recent_requests[0].status, 200);
    }

    #[test]
    fn uptime_uses_clock() {
        let clock = FakeClock::new(1000);
        let m = Metrics::new(clock.clone());
        assert_eq!(m.uptime_ms(), 0);
        clock.advance(5000);
        assert_eq!(m.uptime_ms(), 5000);
    }

    #[test]
    fn latency_rolling_buffer_caps_at_max() {
        let mut m = Metrics::new(FakeClock::new(1000));
        for i in 0..250u64 {
            m.record_completion(i * 10);
        }
        assert_eq!(m.latency_ms.len(), 200);
        // oldest 50 dropped, newest 200 kept: first is 50*10=500
        assert_eq!(m.latency_ms[0], 500);
        assert_eq!(m.latency_ms[199], 2490);
    }

    #[test]
    fn recent_latency_returns_newest_first() {
        let mut m = Metrics::new(FakeClock::new(1000));
        m.record_completion(10);
        m.record_completion(20);
        m.record_completion(30);
        let recent = m.recent_latency_ms(2);
        assert_eq!(recent, vec![30, 20]);
    }

    #[test]
    fn restore_replaces_counters() {
        let clock = FakeClock::new(1000);
        let mut m = Metrics::new(clock.clone());
        m.record_attempt();
        m.record_completion(42);

        let snap = MetricsSnapshot {
            attempts: 999,
            completions: 0,
            failures: 0,
            status429: 0,
            retries: 0,
            queue_rejections: 0,
            abandoned: 0,
            average_latency_ms: 0,
            recent_latency_ms: vec![],
            recent_requests: vec![],
            uptime_ms: 0,
        };
        m.restore(&snap);
        assert_eq!(m.attempts, 999);
        assert_eq!(m.completions, 0);
    }

    #[test]
    fn default_constructor_uses_system_clock() {
        let m = Metrics::<SystemClock>::default();
        assert_eq!(m.attempts, 0);
        assert_eq!(m.completions, 0);
        assert_eq!(m.latency_ms.len(), 0);
    }

    #[test]
    fn attempts_equal_completions_plus_failures_plus_abandoned() {
        let mut m = Metrics::new(FakeClock::new(1000));
        for _ in 0..10 {
            m.record_attempt();
        }
        for _ in 0..6 {
            m.record_completion(10);
        }
        for _ in 0..3 {
            m.record_failure(10);
        }
        m.record_abandoned();
        assert_eq!(m.attempts, m.completions + m.failures + m.abandoned);
    }
}
