//! Central request scheduler.
//!
//! Combines three coordinated mechanisms:
//! 1. Rolling-window rate limiter — governs how often requests may dispatch
//!    (target RPM, bounded by an assumed upstream ceiling).
//! 2. Concurrency gate — governs how many requests may be in flight at once.
//! 3. Bounded FIFO queue — holds requests that cannot dispatch immediately.
//!
//! All clients through one proxy instance share this scheduler instance, so the
//! rate budget is never bypassed by parallel workers.
//!
//! Time is abstracted behind a [`Clock`] trait so tests can use a deterministic
//! fake clock instead of real time.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{oneshot, Notify};

/// A source of milliseconds-since-epoch time.
pub trait Clock: Send + Sync {
    fn now_ms(&self) -> u64;
}

/// System clock backed by `SystemTime`.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    }
}

/// Deterministic fake clock for tests.
#[derive(Debug, Clone, Default)]
pub struct FakeClock {
    now: Arc<AtomicU64>,
}

impl FakeClock {
    pub fn new(start_ms: u64) -> Self {
        Self {
            now: Arc::new(AtomicU64::new(start_ms)),
        }
    }

    pub fn advance(&self, ms: u64) {
        self.now.fetch_add(ms, Ordering::SeqCst);
    }

    pub fn set(&self, ms: u64) {
        self.now.store(ms, Ordering::SeqCst);
    }
}

impl Clock for FakeClock {
    fn now_ms(&self) -> u64 {
        self.now.load(Ordering::SeqCst)
    }
}

/// Error returned by the scheduler when a request cannot be accepted.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum SchedulerError {
    #[error("Request queue is full")]
    QueueFull,
    #[error("Client disconnected while the request was queued")]
    ClientGone,
    #[error("No dispatch slot available right now, retry after {0} ms")]
    WouldBlock(u64),
    #[error("Scheduler is closed")]
    Closed,
}

impl SchedulerError {
    pub fn status_code(&self) -> u16 {
        match self {
            SchedulerError::QueueFull => 503,
            SchedulerError::ClientGone => 499,
            SchedulerError::WouldBlock(_) => 503,
            SchedulerError::Closed => 503,
        }
    }

    pub fn retry_after_ms(&self) -> Option<u64> {
        match self {
            SchedulerError::WouldBlock(ms) => Some(*ms),
            _ => None,
        }
    }
}

/// Statistics tracked by the scheduler.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerStats {
    pub dispatched: usize,
    pub dequeued: usize,
    pub rejected: usize,
    pub completed: usize,
    pub failed: usize,
    pub cooldowns: usize,
    pub cancelled: usize,
}

/// Snapshot of current scheduler state for observability.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerSnapshot {
    pub target_rpm: u32,
    pub target_rate_per_window: usize,
    pub target_interval_ms: f64,
    pub max_in_flight: usize,
    pub max_queued: usize,
    pub in_flight: usize,
    pub queue_depth: usize,
    pub available_rate_slots: usize,
    pub cooldown_remaining_ms: u64,
    pub in_cooldown: bool,
    pub window_ms: u64,
    pub stats: SchedulerStats,
}

/// A dispatch slot guard. Call [`release`](SlotGuard::release) to free the slot
/// and attempt to dispatch queued requests.
pub struct SlotGuard {
    inner: Arc<SchedulerInner>,
    slot_id: u64,
}

impl SlotGuard {
    /// Release the concurrency slot and attempt to dispatch queued requests.
    pub fn release(self) {
        let inner = Arc::clone(&self.inner);
        let slot_id = self.slot_id;
        std::mem::forget(self);
        inner.release(&inner, slot_id);
    }
}

impl std::fmt::Debug for SlotGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SlotGuard")
            .field("slot_id", &self.slot_id)
            .finish()
    }
}

/// A queue entry waiting for a dispatch slot.
///
/// Each entry carries a unique `id` so that a disconnected client can remove
/// *its own* entry from the queue instead of matching on the request string
/// (which could match a different, duplicate request).
struct QueueEntry {
    id: u64,
    tx: oneshot::Sender<SlotGuard>,
}

/// Internal scheduler state (pure data, no `Arc` back-reference).
struct SchedulerState {
    clock: Box<dyn Clock>,
    window_ms: u64,
    target_rate_per_window: usize,
    target_interval_ms: f64,
    max_in_flight: usize,
    max_queued: usize,
    timestamps: VecDeque<u64>,
    in_flight: usize,
    queue: VecDeque<QueueEntry>,
    cooldown_until: u64,
    next_slot_id: u64,
    stats: SchedulerStats,
    /// Deadline (ms) after which a drain should be retried; `None` when none
    /// is pending. Set when pacing/cooldown blocks the queue.
    pending_drain_deadline: Option<u64>,
}

impl SchedulerState {
    fn now_ms(&self) -> u64 {
        self.clock.now_ms()
    }

    /// Remove timestamps that have fallen out of the rolling window.
    fn _evict_stale(&mut self) {
        let now = self.now_ms();
        let cutoff = now.saturating_sub(self.window_ms);
        let keep = self
            .timestamps
            .iter()
            .position(|&ts| ts >= cutoff)
            .unwrap_or(self.timestamps.len());
        if keep > 0 {
            self.timestamps.drain(..keep);
        }
    }

    /// Whether a dispatch slot is available right now (rate + concurrency).
    fn _slot_available(&mut self) -> bool {
        self._evict_stale();
        if self.in_flight >= self.max_in_flight {
            return false;
        }
        if self.now_ms() < self.cooldown_until {
            return false;
        }
        if self.timestamps.len() >= self.target_rate_per_window {
            return false;
        }
        // Smooth bursts: enforce minimum interval between dispatches.
        if !self.timestamps.is_empty() {
            let last = self.timestamps[self.timestamps.len() - 1];
            if self.now_ms() - last < self.target_interval_ms as u64 {
                return false;
            }
        }
        true
    }

    /// Milliseconds until the next dispatch could start: the longest of
    /// interval pacing, rolling-window capacity, and cooldown — 0 when a
    /// dispatch would be allowed right now.
    fn ms_until_next_slot(&mut self) -> u64 {
        self._evict_stale();
        let now = self.now_ms();
        let mut wait = 0u64;
        if self.timestamps.len() >= self.target_rate_per_window {
            const OLDEST_BUFFER: u64 = 1;
            let oldest = self.timestamps[0];
            wait = wait.max(
                oldest
                    .saturating_add(self.window_ms)
                    .saturating_add(OLDEST_BUFFER)
                    .saturating_sub(now),
            );
        }
        if !self.timestamps.is_empty() {
            let last = self.timestamps[self.timestamps.len() - 1];
            let elapsed = now.saturating_sub(last);
            if elapsed < self.target_interval_ms as u64 {
                wait = wait.max(self.target_interval_ms as u64 - elapsed);
            }
        }
        if now < self.cooldown_until {
            wait = wait.max(self.cooldown_until - now);
        }
        wait
    }

    /// Take a concurrency slot and record a dispatch timestamp.
    fn _take_slot(&mut self) {
        self.in_flight += 1;
        self._record_dispatch();
    }

    fn _record_dispatch(&mut self) {
        self.timestamps.push_back(self.now_ms());
    }
}

/// Internal shared state, behind an `Arc` so `SlotGuard` can reference it.
struct SchedulerInner {
    state: Mutex<SchedulerState>,
    slot_notify: Notify,
}

impl SchedulerInner {
    fn new(
        clock: Box<dyn Clock>,
        target_rpm: u32,
        max_in_flight: usize,
        max_queued: usize,
        window_ms: u64,
    ) -> Arc<Self> {
        let target_rate_per_window =
            usize::max(1, ((target_rpm as u64) * window_ms / 60000) as usize);
        let target_interval_ms = window_ms as f64 / target_rate_per_window as f64;
        let state = SchedulerState {
            clock,
            window_ms,
            target_rate_per_window,
            target_interval_ms,
            max_in_flight: usize::max(1, max_in_flight),
            max_queued: usize::max(0, max_queued),
            timestamps: VecDeque::new(),
            in_flight: 0,
            queue: VecDeque::new(),
            cooldown_until: 0,
            next_slot_id: 0,
            stats: SchedulerStats::default(),
            pending_drain_deadline: None,
        };
        Arc::new(Self {
            state: Mutex::new(state),
            slot_notify: Notify::new(),
        })
    }

    /// Release a concurrency slot and attempt to dispatch queued requests.
    /// Returns the delay (in ms) until the next possible dispatch, or None.
    fn release(&self, arc_self: &Arc<SchedulerInner>, slot_id: u64) -> Option<u64> {
        let _ = slot_id; // slot_id is tracked by SlotGuard; we just free one slot
        {
            let mut state = self.state.lock().unwrap();
            if state.in_flight > 0 {
                state.in_flight -= 1;
            }
            let _delay = drain_locked(arc_self, &mut state);
        }
        self.slot_notify.notify_waiters();
        None
    }
}

/// Try to dispatch queued requests while slots are available.
/// Sends `SlotGuard`s to queued waiters via their oneshot channels.
/// Returns the delay (in ms) until the next possible dispatch, or None.
///
/// If a queued receiver has already dropped (client disconnected), the slot
/// taken for it is reverted so no concurrency slot is leaked.
fn drain_locked(inner: &Arc<SchedulerInner>, state: &mut SchedulerState) -> Option<u64> {
    let mut delay = None;
    while !state.queue.is_empty() && state._slot_available() {
        let entry = state.queue.pop_front().unwrap();
        state._take_slot();
        state.stats.dispatched += 1;
        state.stats.dequeued += 1;
        let guard = SlotGuard {
            inner: Arc::clone(inner),
            slot_id: state.next_slot_id,
        };
        state.next_slot_id += 1;
        match entry.tx.send(guard) {
            Ok(()) => {} // slot delivered; the receiver now owns it
            Err(_guard) => {
                // Receiver is gone: the client disconnected before receiving
                // the slot. Revert the slot/dispatch accounting so we do not
                // leak a concurrency slot or inflate the dispatched stat.
                if state.in_flight > 0 {
                    state.in_flight -= 1;
                }
                state.stats.dispatched = state.stats.dispatched.saturating_sub(1);
                state.stats.dequeued = state.stats.dequeued.saturating_sub(1);
                state.timestamps.pop_back();
                continue;
            }
        }
    }
    if !state.queue.is_empty() {
        let d = state.ms_until_next_slot();
        if d > 0 || state.in_flight == 0 {
            delay = Some(d.max(1));
        }
    }
    delay
}

/// Central request scheduler.
pub struct Scheduler {
    inner: Arc<SchedulerInner>,
}

impl Clone for Scheduler {
    fn clone(&self) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
        }
    }
}

impl Scheduler {
    /// Create a new scheduler.
    pub fn new(
        clock: impl Clock + 'static,
        target_rpm: u32,
        max_in_flight: usize,
        max_queued: usize,
        window_ms: u64,
    ) -> Self {
        let inner = SchedulerInner::new(
            Box::new(clock),
            target_rpm,
            max_in_flight,
            max_queued,
            window_ms,
        );
        Self { inner }
    }

    /// Attempt to acquire a dispatch slot asynchronously.
    ///
    /// Returns `Ok(SlotGuard)` when a slot is available. If no slot is
    /// available and the queue has room, the request is queued and the future
    /// resolves when a slot frees up. Returns `Err(SchedulerError::QueueFull)`
    /// if the queue is full.
    pub async fn acquire(&self) -> Result<SlotGuard, SchedulerError> {
        let inner = Arc::clone(&self.inner);

        // Fast path: try synchronously under the lock.
        {
            let mut state = inner.state.lock().unwrap();
            if state._slot_available() {
                state._take_slot();
                state.stats.dispatched += 1;
                let guard = SlotGuard {
                    inner: Arc::clone(&inner),
                    slot_id: state.next_slot_id,
                };
                state.next_slot_id += 1;
                return Ok(guard);
            }
            if state.queue.len() >= state.max_queued {
                state.stats.rejected += 1;
                return Err(SchedulerError::QueueFull);
            }
        }

        // Slow path: queue and wait.
        loop {
            let (tx, rx) = oneshot::channel();
            let entry_id = {
                let mut state = inner.state.lock().unwrap();
                // Re-check after locking: a release may have drained the queue.
                if state._slot_available() {
                    state._take_slot();
                    state.stats.dispatched += 1;
                    let guard = SlotGuard {
                        inner: Arc::clone(&inner),
                        slot_id: state.next_slot_id,
                    };
                    state.next_slot_id += 1;
                    return Ok(guard);
                }
                if state.queue.len() >= state.max_queued {
                    state.stats.rejected += 1;
                    return Err(SchedulerError::QueueFull);
                }
                let entry_id = state.next_slot_id;
                state.next_slot_id += 1;
                state.queue.push_back(QueueEntry { id: entry_id, tx });
                let delay = state.ms_until_next_slot().max(1);
                state.pending_drain_deadline = Some(state.now_ms() + delay);
                entry_id
            };
            inner.slot_notify.notify_waiters();

            let wait_ms = {
                let mut state = inner.state.lock().unwrap();
                state.ms_until_next_slot().max(1)
            };

            tokio::select! {
                result = rx => {
                    match result {
                        Ok(guard) => return Ok(guard),
                        Err(_) => {
                            // Channel closed; remove our entry from the queue if still there.
                            // Match by unique entry id so a duplicate request string
                            // cannot cause us to remove the wrong queue entry.
                            let mut state = inner.state.lock().unwrap();
                            if let Some(pos) = state.queue.iter().position(|e| e.id == entry_id)
                            {
                                state.queue.remove(pos);
                                state.stats.cancelled += 1;
                            }
                            continue;
                        }
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {
                    // Timeout: re-check slot availability on next loop iteration.
                    continue;
                }
            }
        }
    }

    /// Release a concurrency slot and attempt to dispatch queued requests.
    pub fn release(&self, slot_id: u64) {
        self.inner.release(&self.inner, slot_id);
    }

    /// Spend one rate-budget token now, without taking a concurrency slot.
    /// Used by the retry loop: every upstream attempt must be accounted
    /// against the rolling window.
    pub fn consume_rate_token(&self) {
        let mut state = self.inner.state.lock().unwrap();
        state._evict_stale();
        state._record_dispatch();
    }

    /// Milliseconds until the next dispatch could start.
    pub fn ms_until_next_slot(&self) -> u64 {
        let mut state = self.inner.state.lock().unwrap();
        state.ms_until_next_slot()
    }

    /// Pause dispatching for a cooldown period (e.g. after HTTP 429).
    /// Successive pauses extend rather than replace an existing cooldown.
    pub fn pause(&self, ms: u64) {
        let mut state = self.inner.state.lock().unwrap();
        let ms_num = ms;
        if ms_num > 0 {
            state.cooldown_until = state.cooldown_until.max(state.now_ms() + ms_num);
            state.stats.cooldowns += 1;
        }
    }

    /// Clear any active cooldown immediately.
    pub fn clear_cooldown(&self) {
        let mut state = self.inner.state.lock().unwrap();
        state.cooldown_until = 0;
    }

    /// Change the target dispatch rate at runtime.
    ///
    /// Recomputes the rolling-window token budget and minimum interval from
    /// the new RPM while preserving the window size. In-flight and queued
    /// requests are unaffected; only future dispatches use the new rate.
    pub fn set_target_rpm(&self, rpm: u32) {
        let rpm = rpm.max(1);
        let mut state = self.inner.state.lock().unwrap();
        state.target_rate_per_window =
            usize::max(1, ((rpm as u64) * state.window_ms / 60000) as usize);
        state.target_interval_ms = state.window_ms as f64 / state.target_rate_per_window as f64;
    }

    /// Milliseconds remaining in the current cooldown (0 if none).
    pub fn cooldown_remaining(&self) -> u64 {
        let state = self.inner.state.lock().unwrap();
        state.cooldown_until.saturating_sub(state.now_ms())
    }

    /// Whether a cooldown is currently blocking dispatch.
    pub fn in_cooldown(&self) -> bool {
        self.cooldown_remaining() > 0
    }

    /// Current number of requests in flight.
    pub fn in_flight_count(&self) -> usize {
        let state = self.inner.state.lock().unwrap();
        state.in_flight
    }

    /// Current queue depth.
    pub fn queue_depth(&self) -> usize {
        let state = self.inner.state.lock().unwrap();
        state.queue.len()
    }

    /// Dispatch slots remaining in the current rolling window.
    pub fn available_rate_slots(&self) -> usize {
        let mut state = self.inner.state.lock().unwrap();
        state._evict_stale();
        usize::max(
            0,
            state
                .target_rate_per_window
                .saturating_sub(state.timestamps.len()),
        )
    }

    /// Record the outcome of a completed request for metrics.
    pub fn record_outcome(&self, success: bool) {
        let mut state = self.inner.state.lock().unwrap();
        if success {
            state.stats.completed += 1;
        } else {
            state.stats.failed += 1;
        }
    }

    /// Snapshot of current scheduler state for observability.
    pub fn snapshot(&self) -> SchedulerSnapshot {
        let mut state = self.inner.state.lock().unwrap();
        state._evict_stale();
        let target_rpm = ((state.target_rate_per_window as u64) * 60000 / state.window_ms) as u32;
        SchedulerSnapshot {
            target_rpm,
            target_rate_per_window: state.target_rate_per_window,
            target_interval_ms: state.target_interval_ms,
            max_in_flight: state.max_in_flight,
            max_queued: state.max_queued,
            in_flight: state.in_flight,
            queue_depth: state.queue.len(),
            available_rate_slots: usize::max(
                0,
                state
                    .target_rate_per_window
                    .saturating_sub(state.timestamps.len()),
            ),
            cooldown_remaining_ms: state.cooldown_until.saturating_sub(state.now_ms()),
            in_cooldown: state.cooldown_until > state.now_ms(),
            window_ms: state.window_ms,
            stats: state.stats.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn dispatches_first_request_immediately() {
        let clock = FakeClock::new(0);
        let sched = Scheduler::new(clock.clone(), 60, 1, 10, 60000);
        let slot = sched.acquire().await.unwrap();
        assert_eq!(sched.in_flight_count(), 1);
        slot.release();
    }

    #[tokio::test]
    async fn paces_requests_according_to_target_rpm() {
        let clock = FakeClock::new(0);
        // 60 RPM => one slot per 1000 ms
        let sched = Scheduler::new(clock.clone(), 60, 100, 10, 60000);

        let s1 = sched.acquire().await.unwrap();
        let snap = sched.snapshot();
        assert_eq!(
            sched.available_rate_slots(),
            snap.target_rate_per_window - 1
        );

        // Second request immediately: interval not elapsed, should queue.
        // Spawn so the future runs concurrently and can be resolved by release().
        let sched_clone = sched.clone();
        let p2_task = tokio::spawn(async move { sched_clone.acquire().await });
        tokio::task::yield_now().await; // let p2_task run and queue
        assert_eq!(sched.queue_depth(), 1);

        // Advance just under the interval: still queued
        clock.advance(999);
        assert_eq!(sched.queue_depth(), 1);

        // Release s1 after advancing to the interval: drains
        clock.advance(1);
        s1.release();
        // p2 should now have a slot
        let s2 = p2_task.await.unwrap().unwrap();
        assert_eq!(sched.queue_depth(), 0);
        assert_eq!(sched.in_flight_count(), 1);
        s2.release();
    }

    #[tokio::test]
    async fn rolling_window_evicts_old_timestamps() {
        let clock = FakeClock::new(0);
        // 60 RPM in 60s window => 60 slots per window, 1000 ms interval
        let sched = Scheduler::new(clock.clone(), 60, 100, 100, 60000);

        let mut slots = Vec::new();
        let slots_needed = sched.snapshot().target_rate_per_window as usize;
        for i in 0..slots_needed {
            let s = sched.acquire().await.unwrap();
            slots.push(s);
            clock.advance(sched.snapshot().target_interval_ms as u64);
        }
        assert_eq!(sched.available_rate_slots(), 0);

        // Release all (in-flight doesn't affect rate slots, just concurrency)
        for s in slots {
            s.release();
        }

        // Advance beyond the window: timestamps evict, slots free
        clock.advance(60001);
        assert!(sched.available_rate_slots() > 0);
    }

    #[tokio::test]
    async fn concurrency_ceiling_is_respected() {
        let clock = FakeClock::new(0);
        let sched = Scheduler::new(clock.clone(), 1000, 2, 10, 60000);

        let s1 = sched.acquire().await.unwrap();
        clock.advance(sched.snapshot().target_interval_ms as u64);
        let s2 = sched.acquire().await.unwrap();
        assert_eq!(sched.in_flight_count(), 2);

        // Third should queue (concurrency full). Spawn so it runs concurrently.
        let sched_clone = sched.clone();
        let p3_task = tokio::spawn(async move { sched_clone.acquire().await });
        tokio::task::yield_now().await;
        assert_eq!(sched.queue_depth(), 1);

        // Free a concurrency slot once the pacing interval has elapsed
        clock.advance(sched.snapshot().target_interval_ms as u64);
        s1.release();
        let s3 = p3_task.await.unwrap().unwrap();
        assert_eq!(sched.queue_depth(), 0);
        assert_eq!(sched.in_flight_count(), 2);
        s2.release();
        s3.release();
    }

    #[tokio::test]
    async fn queue_overflow_throws_queue_full() {
        let clock = FakeClock::new(0);
        let sched = Scheduler::new(clock.clone(), 1000, 1, 2, 60000);

        let s1 = sched.acquire().await.unwrap();
        // Spawn queued acquires so they run concurrently.
        let sched_clone = sched.clone();
        let p2_task = tokio::spawn(async move { sched_clone.acquire().await }); // queues
        let sched_clone = sched.clone();
        let p3_task = tokio::spawn(async move { sched_clone.acquire().await }); // queues (queue now full at 2)
        tokio::task::yield_now().await;
        assert_eq!(sched.queue_depth(), 2);

        // Fourth should be rejected
        let err = sched.acquire().await.unwrap_err();
        assert!(matches!(err, SchedulerError::QueueFull));
        assert_eq!(err.status_code(), 503);

        // Releasing the in-flight request dispatches the queue in FIFO order
        clock.advance(sched.snapshot().target_interval_ms as u64);
        s1.release();
        let s2 = p2_task.await.unwrap().unwrap();
        clock.advance(sched.snapshot().target_interval_ms as u64);
        s2.release();
        let s3 = p3_task.await.unwrap().unwrap();
        assert_eq!(sched.queue_depth(), 0);
        assert_eq!(sched.snapshot().stats.dequeued, 2);
        s3.release();
    }

    #[tokio::test]
    async fn cooldown_pauses_dispatching() {
        let clock = FakeClock::new(0);
        let sched = Scheduler::new(clock.clone(), 1000, 10, 10, 60000);

        let s1 = sched.acquire().await.unwrap();
        sched.pause(5000);

        // Even though rate slots are available, cooldown blocks dispatch.
        // Spawn so the future runs concurrently.
        let sched_clone = sched.clone();
        let p2_task = tokio::spawn(async move { sched_clone.acquire().await });
        tokio::task::yield_now().await;
        assert_eq!(sched.queue_depth(), 1);
        assert!(sched.in_cooldown());
        assert_eq!(sched.cooldown_remaining(), 5000);

        clock.advance(5000);
        assert_eq!(sched.cooldown_remaining(), 0);
        assert!(!sched.in_cooldown());

        clock.advance(sched.snapshot().target_interval_ms as u64);
        s1.release();
        let s2 = p2_task.await.unwrap().unwrap();
        assert_eq!(sched.queue_depth(), 0);
        s2.release();
    }

    #[test]
    fn pause_extends_existing_cooldown() {
        let clock = FakeClock::new(0);
        let sched = Scheduler::new(clock.clone(), 1000, 10, 10, 60000);

        sched.pause(5000); // cooldownUntil = 5000
        assert_eq!(sched.cooldown_remaining(), 5000);
        assert_eq!(sched.snapshot().stats.cooldowns, 1);

        clock.advance(2000); // t = 2000, 3000 ms remain
                             // A longer pause must extend, not replace: max(5000, 2000 + 10000) = 12000.
        sched.pause(10000);
        assert_eq!(sched.cooldown_remaining(), 10000);
        assert_eq!(sched.snapshot().stats.cooldowns, 2);

        // A shorter subsequent pause must not shorten the cooldown.
        clock.advance(1000); // t = 3000
        sched.pause(1000); // now + 1000 = 4000 < 12000, ignored
        assert_eq!(sched.cooldown_remaining(), 9000);
        assert_eq!(sched.snapshot().stats.cooldowns, 3);

        clock.advance(9000); // t = 12000, cooldown elapsed
        assert_eq!(sched.cooldown_remaining(), 0);
        assert!(!sched.in_cooldown());
    }

    #[tokio::test]
    async fn acquire_tracks_stats() {
        let clock = FakeClock::new(0);
        let sched = Scheduler::new(clock.clone(), 1000, 10, 10, 60000);

        let s1 = sched.acquire().await.unwrap();
        assert_eq!(sched.snapshot().stats.dispatched, 1);
        s1.release();
        sched.record_outcome(true);
        assert_eq!(sched.snapshot().stats.completed, 1);

        let snap = sched.snapshot();
        assert!(snap.target_rpm > 0);
    }

    #[tokio::test]
    async fn max_queued_zero_disables_queueing() {
        let clock = FakeClock::new(0);
        let sched = Scheduler::new(clock.clone(), 60, 1, 0, 60000);

        let s1 = sched.acquire().await.unwrap();
        assert_eq!(sched.queue_depth(), 0);

        // With no queue configured, the second request is rejected immediately
        let err = sched.acquire().await.unwrap_err();
        assert!(matches!(err, SchedulerError::QueueFull));
        assert_eq!(err.status_code(), 503);
        assert_eq!(sched.queue_depth(), 0);
        assert_eq!(sched.snapshot().stats.rejected, 1);

        // A free slot after the pacing interval makes it accept again
        s1.release();
        clock.advance(1000);
        let s2 = sched.acquire().await.unwrap();
        s2.release();
    }

    #[tokio::test]
    async fn consume_rate_token_spends_window_token_without_slot() {
        let clock = FakeClock::new(0);
        let sched = Scheduler::new(clock.clone(), 60, 2, 10, 60000);

        assert_eq!(sched.available_rate_slots(), 60);
        sched.consume_rate_token();
        assert_eq!(sched.available_rate_slots(), 59);
        // Not a dispatch: no concurrency slot, no stats.dispatched bump.
        assert_eq!(sched.in_flight_count(), 0);
        assert_eq!(sched.snapshot().stats.dispatched, 0);

        for _ in 0..59 {
            sched.consume_rate_token();
        }
        assert_eq!(sched.available_rate_slots(), 0);

        // Tokens return once they fall out of the rolling window
        clock.advance(60001);
        assert!(sched.available_rate_slots() > 0);
    }

    #[test]
    fn ms_until_next_slot_covers_pacing_full_windows_and_cooldown() {
        let clock = FakeClock::new(0);
        let sched = Scheduler::new(clock.clone(), 60, 2, 10, 60000);

        // Nothing dispatched: a slot is available immediately.
        assert_eq!(sched.ms_until_next_slot(), 0);

        // Interval pacing after a dispatch (60 RPM => 1000 ms interval).
        sched.consume_rate_token();
        assert_eq!(sched.ms_until_next_slot(), 1000);
        clock.advance(400);
        assert_eq!(sched.ms_until_next_slot(), 600);
        clock.advance(600);
        assert_eq!(sched.ms_until_next_slot(), 0);

        // Window full: even though the interval has elapsed, the oldest token
        // must fall out of the window first.
        for _ in 0..59 {
            sched.consume_rate_token(); // 60 tokens total
        }
        clock.advance(1000); // t=2000
                             // The t=0 token is evicted only when now > 0 + 60000.
        assert_eq!(sched.ms_until_next_slot(), 60001 - 2000);
        clock.advance(58001); // t=60001: the t=0 token has just left the window
        assert_eq!(sched.ms_until_next_slot(), 0);
    }

    #[test]
    fn ms_until_next_slot_includes_active_cooldown() {
        let clock = FakeClock::new(0);
        let sched = Scheduler::new(clock.clone(), 60, 2, 10, 60000);

        sched.pause(5000);
        assert_eq!(sched.ms_until_next_slot(), 5000);
        clock.advance(2000);
        assert_eq!(sched.ms_until_next_slot(), 3000);
        clock.advance(3000);
        assert_eq!(sched.ms_until_next_slot(), 0);
    }

    #[test]
    fn snapshot_is_observable() {
        let clock = FakeClock::new(0);
        let sched = Scheduler::new(clock.clone(), 60, 2, 10, 60000);
        let snap = sched.snapshot();
        assert!(snap.target_rpm > 0);
        assert_eq!(snap.max_in_flight, 2);
        assert_eq!(snap.max_queued, 10);
        assert_eq!(snap.window_ms, 60000);
    }

    #[test]
    fn set_target_rpm_recomputes_window_budget() {
        let clock = FakeClock::new(0);
        let sched = Scheduler::new(clock.clone(), 30, 2, 10, 60000);
        // 30 RPM over 60s => 30 tokens per window, 2000 ms interval.
        assert_eq!(sched.snapshot().target_rate_per_window, 30);
        assert_eq!(sched.snapshot().target_interval_ms, 2000.0);

        sched.set_target_rpm(60);
        let snap = sched.snapshot();
        assert_eq!(snap.target_rate_per_window, 60);
        assert_eq!(snap.target_interval_ms, 1000.0);

        // Clamped to at least 1 token per window.
        sched.set_target_rpm(1);
        let snap = sched.snapshot();
        assert_eq!(snap.target_rate_per_window, 1);
        assert_eq!(snap.target_interval_ms, 60000.0);
    }
}
