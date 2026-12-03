//! Request pipeline for proxied API calls.
//!
//! One proxied request is one [`RequestRun`]. The run owns the three things a
//! request can leak — its concurrency slot, its metrics outcome, and its
//! client-disconnect watcher — and settles each exactly once, so the
//! accounting holds no matter which path the request takes (success, upstream
//! error, exhausted retries, client gone before/during/after the response):
//!
//!   attempts = completions + failures + abandoned
//!   the scheduler slot is released exactly once, in [`RequestRun::finish`],
//!   which the handler calls from a finally — including when the pipeline
//!   throws

use crate::adaptive::AdaptiveRateController;
use crate::metrics::Metrics;
use crate::response::{error_envelope, JsonResponse};
use crate::retry::{decide_retry, is_retryable_error, is_retryable_status};
use crate::scheduler::{Clock, Scheduler, SchedulerError, SlotGuard};

#[cfg(test)]
use crate::scheduler::FakeClock;
use crate::upstream::{UpstreamClient, UpstreamResponse};
use serde::Serialize;
use std::time::Duration;

const DEFAULT_MAX_REQUEST_BODY_BYTES: u64 = 1024 * 1024; // 1 MiB

#[allow(dead_code)]
fn max_request_body_bytes() -> u64 {
    std::env::var("MAX_REQUEST_BODY_BYTES")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|&n| n > 0)
        .unwrap_or(DEFAULT_MAX_REQUEST_BODY_BYTES)
}

/// Error raised when the client request body exceeds the configured limit.
#[derive(Debug, thiserror::Error)]
#[error("Request body too large")]
pub struct RequestBodyTooLargeError;

impl RequestBodyTooLargeError {
    pub fn status_code(&self) -> u16 {
        413
    }
}

/// Outcome of a settled attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettleOutcome {
    Completed,
    Failed,
    Abandoned,
}

/// Complete HTTP response produced by the pipeline, ready for the proxy to
/// write to the client.
#[derive(Debug, Clone)]
pub struct ProxyResponse {
    pub status_code: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl ProxyResponse {
    pub fn json(status_code: u16, payload: &impl Serialize) -> serde_json::Result<Self> {
        let body = serde_json::to_vec(payload)?;
        Ok(Self {
            status_code,
            headers: vec![
                ("content-type".to_string(), "application/json".to_string()),
                ("content-length".to_string(), body.len().to_string()),
            ],
            body,
        })
    }

    pub fn error(
        status_code: u16,
        message: &str,
        r#type: &str,
        code: &str,
    ) -> serde_json::Result<Self> {
        let envelope = error_envelope(message, Some(r#type), Some(code), None);
        let json = JsonResponse::new(status_code, &envelope)?;
        Ok(Self {
            status_code,
            headers: vec![
                ("content-type".to_string(), "application/json".to_string()),
                (
                    "content-length".to_string(),
                    json.content_length.to_string(),
                ),
            ],
            body: json.body,
        })
    }

    pub fn upstream(status_code: u16, upstream: &UpstreamResponse) -> Self {
        let mut headers = upstream.headers.clone();
        headers.push((
            "content-length".to_string(),
            upstream.body.len().to_string(),
        ));
        Self {
            status_code,
            headers,
            body: upstream.body.clone(),
        }
    }
}

/// Exactly-once bookkeeping for one proxied request.
pub struct RequestRun<C: Clock + Default = crate::scheduler::SystemClock> {
    method: String,
    path: String,
    started_at: u64,
    slot: Option<SlotGuard>,
    attempt_started: bool,
    settled: bool,
    released: bool,
    retries: u32,
    clock: C,
}

impl Default for RequestRun<crate::scheduler::SystemClock> {
    fn default() -> Self {
        Self::new("GET", "/")
    }
}

impl<C: Clock + Default> RequestRun<C> {
    pub fn new(method: &str, path: &str) -> Self {
        let clock = C::default();
        Self {
            method: method.to_string(),
            path: path.to_string(),
            started_at: clock.now_ms(),
            slot: None,
            attempt_started: false,
            settled: false,
            released: false,
            retries: 0,
            clock,
        }
    }

    pub fn with_clock(method: &str, path: &str, clock: C) -> Self {
        Self {
            method: method.to_string(),
            path: path.to_string(),
            started_at: clock.now_ms(),
            slot: None,
            attempt_started: false,
            settled: false,
            released: false,
            retries: 0,
            clock,
        }
    }

    /// Latency so far, measured from arrival (queue wait included).
    pub fn latency_ms(&self) -> u64 {
        self.clock.now_ms().saturating_sub(self.started_at)
    }

    /// Mark that this request consumed an attempt (records it once).
    pub fn begin_attempt(&mut self, metrics: &mut Metrics<C>) {
        if self.attempt_started {
            return;
        }
        self.attempt_started = true;
        metrics.record_attempt();
    }

    /// Record the outcome of the attempt exactly once.
    /// Returns `true` if this call performed the settlement.
    pub fn settle(
        &mut self,
        outcome: SettleOutcome,
        metrics: &mut Metrics<C>,
        scheduler: &Scheduler,
        adaptive: &mut AdaptiveRateController,
    ) -> bool {
        if self.settled {
            return false;
        }
        self.settled = true;
        if !self.attempt_started {
            return true; // never attempted: nothing to settle
        }

        let latency = self.latency_ms();
        match outcome {
            SettleOutcome::Completed => {
                metrics.record_completion(latency);
                scheduler.record_outcome(true);
                adaptive.on_success();
            }
            SettleOutcome::Failed => {
                metrics.record_failure(latency);
                scheduler.record_outcome(false);
            }
            SettleOutcome::Abandoned => {
                metrics.record_abandoned();
            }
        }
        true
    }

    /// Release the dispatch slot, exactly once.
    pub fn finish(&mut self, metrics: &mut Metrics<C>, scheduler: &Scheduler) {
        if self.released {
            return;
        }
        self.released = true;
        if self.attempt_started && !self.settled {
            self.settle(
                SettleOutcome::Failed,
                metrics,
                scheduler,
                &mut AdaptiveRateController::default(),
            );
        }

        if let Some(slot) = self.slot.take() {
            slot.release();
        }
    }

    pub fn retries(&self) -> u32 {
        self.retries
    }

    pub fn set_slot(&mut self, slot: SlotGuard) {
        self.slot = Some(slot);
    }

    pub fn is_settled(&self) -> bool {
        self.settled
    }

    pub fn is_attempt_started(&self) -> bool {
        self.attempt_started
    }
}

/// Complete HTTP response produced by the pipeline, ready for the proxy to
/// write to the client.
pub enum PipelineResult {
    /// A full response ready to send to the client.
    Response(ProxyResponse),
    /// The client disconnected while queued; no response should be sent.
    ClientGone,
}

/// Handle one API request end to end (simplified, no HTTP I/O).
///
/// This is the core pipeline logic: schedule → dispatch with retries → settle
/// → return a `ProxyResponse`. HTTP reading/writing is handled by the proxy
/// layer (`core::proxy`).
pub async fn handle_api_request<C: Clock + Default>(
    scheduler: &Scheduler,
    adaptive: &mut AdaptiveRateController,
    metrics: &mut Metrics<C>,
    upstream: &UpstreamClient,
    max_retries: u32,
    method: &str,
    path: &str,
    body: Option<Vec<u8>>,
) -> PipelineResult {
    let clock = C::default();
    let mut run = RequestRun::with_clock(method, path, clock);

    // --- 1. Schedule: rate limiter + concurrency gate + bounded FIFO queue ---
    let slot = match scheduler.acquire().await {
        Ok(slot) => slot,
        Err(SchedulerError::QueueFull) => {
            metrics.record_queue_rejection();
            let response = ProxyResponse::error(
                503,
                "Request queue is full; retry after 5 seconds.",
                "server_error",
                "queue_full",
            );
            return match response {
                Ok(resp) => PipelineResult::Response(resp),
                Err(_) => PipelineResult::Response(ProxyResponse {
                    status_code: 503,
                    headers: vec![
                        ("content-type".to_string(), "application/json".to_string()),
                        ("content-length".to_string(), "47".to_string()),
                    ],
                    body: br#"{"error":{"message":"Request queue is full; retry after 5 seconds.","type":"server_error","code":"queue_full"}}"#.to_vec(),
                }),
            };
        }
        Err(SchedulerError::ClientGone) => {
            return PipelineResult::ClientGone;
        }
        Err(err) => {
            return match ProxyResponse::error(
                500,
                &format!("Scheduler error: {err}"),
                "server_error",
                "scheduler_error",
            ) {
                Ok(resp) => PipelineResult::Response(resp),
                // Serialize cannot fail for this payload; fall back to a minimal
                // body if it ever does.
                Err(_) => PipelineResult::Response(ProxyResponse {
                    status_code: 500,
                    headers: vec![
                        ("content-type".to_string(), "application/json".to_string()),
                        ("content-length".to_string(), "2".to_string()),
                    ],
                    body: b"{}".to_vec(),
                }),
            };
        }
    };
    run.set_slot(slot);
    run.begin_attempt(metrics);

    // --- 2. Dispatch upstream, retrying per policy ---
    let result = dispatch(
        scheduler,
        adaptive,
        metrics,
        upstream,
        max_retries,
        &mut run,
        body,
    )
    .await;

    // --- 3. Settle and build response ---
    let response = match &result {
        PipelineResult::Response(resp) => {
            match resp.status_code {
                200..=299 => {
                    run.settle(SettleOutcome::Completed, metrics, scheduler, adaptive);
                }
                _ => {
                    run.settle(SettleOutcome::Failed, metrics, scheduler, adaptive);
                }
            }
            resp.clone()
        }
        PipelineResult::ClientGone => {
            run.settle(SettleOutcome::Abandoned, metrics, scheduler, adaptive);
            return PipelineResult::ClientGone;
        }
    };

    run.finish(metrics, scheduler);
    PipelineResult::Response(response)
}

/// Send the request upstream, retrying per policy.
async fn dispatch<C: Clock + Default>(
    scheduler: &Scheduler,
    adaptive: &mut AdaptiveRateController,
    metrics: &mut Metrics<C>,
    upstream: &UpstreamClient,
    max_retries: u32,
    run: &mut RequestRun<C>,
    body: Option<Vec<u8>>,
) -> PipelineResult {
    let mut attempt = 0u32;

    loop {
        match upstream
            .request(&run.method, &run.path, &[], body.clone())
            .await
        {
            Ok(upstream_response) => {
                if upstream_response.status_code == 429 {
                    metrics.record_429();
                }

                let retryable = is_retryable_status(upstream_response.status_code);
                if !upstream_response.ok && retryable && attempt < max_retries {
                    let decision = decide_retry(
                        attempt,
                        max_retries,
                        Some(upstream_response.status_code),
                        Some(&upstream_response.headers),
                        None,
                        1000,
                        30000,
                    );

                    if !decision.retryable {
                        // Exhausted retries on a retryable status
                        adaptive.on_throttle(None);
                        run.retries = attempt;
                        return PipelineResult::Response(ProxyResponse::upstream(
                            upstream_response.status_code,
                            &upstream_response,
                        ));
                    }

                    metrics.record_retry();
                    attempt += 1;
                    tracing::warn!(
                        attempt,
                        delay_ms = decision.delay_ms,
                        status = upstream_response.status_code,
                        reason = %decision.reason,
                        "upstream retry scheduled"
                    );
                    scheduler.pause(decision.delay_ms);
                    adaptive.on_throttle(None);

                    // Wait for rate slot, then consume token (back-to-back)
                    wait_for_rate_slot(scheduler).await;
                    scheduler.consume_rate_token();
                    continue;
                }

                if retryable && attempt >= max_retries {
                    adaptive.on_throttle(None);
                }
                run.retries = attempt;
                return PipelineResult::Response(ProxyResponse::upstream(
                    upstream_response.status_code,
                    &upstream_response,
                ));
            }
            Err(err) => {
                let retryable = is_retryable_error(err.code().as_deref(), None);
                if !retryable {
                    run.retries = attempt;
                    return PipelineResult::Response(ProxyResponse {
                        status_code: 502,
                        headers: vec![
                            ("content-type".to_string(), "application/json".to_string()),
                        ],
                        body: format!(
                            r#"{{"error":{{"message":"Upstream request failed: {}","type":"upstream_error"}}}}"#,
                            err
                        )
                        .into_bytes(),
                    });
                }

                let decision = decide_retry(
                    attempt,
                    max_retries,
                    None,
                    None,
                    err.code().as_deref(),
                    1000,
                    30000,
                );

                if !decision.retryable {
                    // Exhausted retries on a transport error (respects max_retries).
                    run.retries = attempt;
                    return PipelineResult::Response(ProxyResponse {
                        status_code: 502,
                        headers: vec![
                            ("content-type".to_string(), "application/json".to_string()),
                        ],
                        body: format!(
                            r#"{{"error":{{"message":"Upstream request failed: {}","type":"upstream_error"}}}}"#,
                            err
                        )
                        .into_bytes(),
                    });
                }

                metrics.record_retry();
                attempt += 1;
                tracing::warn!(
                    attempt,
                    delay_ms = decision.delay_ms,
                    error = %err,
                    reason = %decision.reason,
                    "upstream retry scheduled"
                );
                scheduler.pause(decision.delay_ms);
                adaptive.on_throttle(None);

                wait_for_rate_slot(scheduler).await;
                scheduler.consume_rate_token();
            }
        }
    }
}

/// Wait until the scheduler can spend another rate-budget token.
async fn wait_for_rate_slot(scheduler: &Scheduler) {
    let mut wait_ms = scheduler.ms_until_next_slot();
    while wait_ms > 0 {
        tokio::time::sleep(Duration::from_millis(wait_ms)).await;
        wait_ms = scheduler.ms_until_next_slot();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::SystemClock;

    #[tokio::test]
    async fn request_run_settle_completed() {
        let clock = FakeClock::new(1000);
        let scheduler = Scheduler::new(clock.clone(), 60, 100, 10, 60000);
        let mut adaptive = AdaptiveRateController::new(30, Some(40), None, None, None, None);
        let mut metrics = Metrics::new(clock.clone());

        let mut run = RequestRun::with_clock("GET", "/test", clock.clone());
        run.begin_attempt(&mut metrics);
        assert_eq!(
            run.settle(
                SettleOutcome::Completed,
                &mut metrics,
                &scheduler,
                &mut adaptive,
            ),
            true
        );
        assert!(run.is_settled());
        assert_eq!(metrics.snapshot().completions, 1);
        assert_eq!(metrics.snapshot().attempts, 1);
    }

    #[tokio::test]
    async fn request_run_settle_is_idempotent() {
        let clock = FakeClock::new(1000);
        let scheduler = Scheduler::new(clock.clone(), 60, 100, 10, 60000);
        let mut adaptive = AdaptiveRateController::new(30, Some(40), None, None, None, None);
        let mut metrics = Metrics::new(clock.clone());

        let mut run = RequestRun::with_clock("GET", "/test", clock.clone());
        run.begin_attempt(&mut metrics);
        run.settle(
            SettleOutcome::Completed,
            &mut metrics,
            &scheduler,
            &mut adaptive,
        );
        assert!(!run.settle(
            SettleOutcome::Failed,
            &mut metrics,
            &scheduler,
            &mut adaptive,
        ));
        assert_eq!(metrics.snapshot().completions, 1);
        assert_eq!(metrics.snapshot().failures, 0);
    }

    #[tokio::test]
    async fn request_run_finish_settles_failed_if_not_settled() {
        let clock = FakeClock::new(1000);
        let scheduler = Scheduler::new(clock.clone(), 60, 100, 10, 60000);
        let mut metrics = Metrics::new(clock.clone());

        let mut run = RequestRun::with_clock("GET", "/test", clock.clone());
        run.begin_attempt(&mut metrics);
        // Don't settle, just finish — should auto-settle as failed
        run.finish(&mut metrics, &scheduler);
        assert!(run.released);
        assert_eq!(metrics.snapshot().failures, 1);
        assert_eq!(metrics.snapshot().attempts, 1);
    }

    #[tokio::test]
    async fn request_run_accounting_identity() {
        let clock = FakeClock::new(1000);
        let scheduler = Scheduler::new(clock.clone(), 60, 100, 10, 60000);
        let mut adaptive = AdaptiveRateController::new(30, Some(40), None, None, None, None);
        let mut metrics = Metrics::new(clock.clone());

        let mut run = RequestRun::with_clock("GET", "/test", clock.clone());
        run.begin_attempt(&mut metrics);
        for _ in 0..5 {
            run.begin_attempt(&mut metrics); // only first counts
        }
        run.settle(
            SettleOutcome::Completed,
            &mut metrics,
            &scheduler,
            &mut adaptive,
        );
        for _ in 0..3 {
            run.settle(
                SettleOutcome::Failed,
                &mut metrics,
                &scheduler,
                &mut adaptive,
            ); // only first counts
        }
        run.finish(&mut metrics, &scheduler);
        let snap = metrics.snapshot();
        assert_eq!(
            snap.attempts,
            snap.completions + snap.failures + snap.abandoned
        );
    }

    #[tokio::test]
    async fn handle_api_request_retries_truncated_body_then_succeeds() {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for attempt in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0; 4096];
                let _ = stream.read(&mut request);
                if attempt == 0 {
                    // Force reqwest's "error decoding response body" path.
                    stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 64\r\nConnection: close\r\n\r\n{}",
                        )
                        .unwrap();
                } else {
                    stream
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}")
                        .unwrap();
                }
            }
        });

        let scheduler = Scheduler::new(SystemClock, 60000, 2, 2, 60000);
        let mut adaptive = AdaptiveRateController::new(60000, Some(60000), None, None, None, None);
        let mut metrics = Metrics::new(SystemClock);
        let upstream = UpstreamClient::new(&format!("http://{addr}/v1"), "test-key", 5000).unwrap();

        let result = handle_api_request(
            &scheduler,
            &mut adaptive,
            &mut metrics,
            &upstream,
            1,
            "POST",
            "/v1/chat/completions",
            Some(br#"{"model":"test"}"#.to_vec()),
        )
        .await;

        let response = match result {
            PipelineResult::Response(response) => response,
            PipelineResult::ClientGone => panic!("client unexpectedly disconnected"),
        };
        assert_eq!(response.status_code, 200);
        assert_eq!(response.body, br#"{"ok":true}"#);
        let snapshot = metrics.snapshot();
        assert_eq!(snapshot.retries, 1);
        assert_eq!(snapshot.completions, 1);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn proxy_response_json_constructor() {
        #[derive(Serialize)]
        struct Payload {
            ok: bool,
        }
        let payload = Payload { ok: true };
        let resp = ProxyResponse::json(200, &payload).unwrap();
        assert_eq!(resp.status_code, 200);
        assert_eq!(resp.headers[0].0, "content-type");
        assert_eq!(resp.headers[0].1, "application/json");
        let body: serde_json::Value = serde_json::from_slice(&resp.body).unwrap();
        assert_eq!(body["ok"], true);
    }

    #[tokio::test]
    async fn proxy_response_error_constructor() {
        let resp = ProxyResponse::error(
            413,
            "Request body too large.",
            "server_error",
            "request_body_too_large",
        )
        .unwrap();
        assert_eq!(resp.status_code, 413);
        let body: serde_json::Value = serde_json::from_slice(&resp.body).unwrap();
        assert_eq!(body["error"]["message"], "Request body too large.");
        assert_eq!(body["error"]["code"], "request_body_too_large");
    }

    #[tokio::test]
    async fn proxy_response_upstream_constructor() {
        let upstream = UpstreamResponse {
            status_code: 200,
            headers: vec![("content-type".to_string(), "application/json".to_string())],
            body: br#"{"ok":true}"#.to_vec(),
            ok: true,
        };
        let resp = ProxyResponse::upstream(200, &upstream);
        assert_eq!(resp.status_code, 200);
        assert_eq!(resp.body, br#"{"ok":true}"#);
    }
}
