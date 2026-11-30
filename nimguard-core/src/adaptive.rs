//! Conservative adaptive rate control.
//!
//! Hybrid policy:
//! - Begin at the configured target RPM.
//! - Maintain a hard local ceiling at or below the assumed upstream quota.
//! - Lower the effective rate after repeated 429s.
//! - Increase gradually after sustained successful operation.
//! - Never exceed the configured maximum.
//!
//! This is a best-effort estimate; it cannot guarantee avoidance of provider
//! throttling. The adjustment strategy is observable via [`snapshot`](AdaptiveRateController::snapshot).

/// Conservative adaptive rate controller (AIMD-style).
#[derive(Debug, Clone)]
pub struct AdaptiveRateController {
    max_rpm: u32,
    min_rpm: u32,
    decrease_factor: f64,
    increase_step: u32,
    success_window: u32,
    effective_rpm: u32,
    consecutive_successes: u32,
    consecutive_throttles: u32,
    last_change_reason: String,
}

impl AdaptiveRateController {
    /// Create a new adaptive rate controller.
    ///
    /// - `target_rpm` — starting effective rate (RPM).
    /// - `max_rpm` — hard ceiling (RPM), defaults to `target_rpm`.
    /// - `decrease_factor` — multiplier applied on each 429 (clamped to 0.1..=0.99).
    /// - `increase_step` — RPM added per success window (min 1).
    /// - `success_window` — consecutive successes before raising (min 1).
    /// - `min_rpm` — floor (min 1, clamped to `max_rpm`).
    pub fn new(
        target_rpm: u32,
        max_rpm: Option<u32>,
        decrease_factor: Option<f64>,
        increase_step: Option<u32>,
        success_window: Option<u32>,
        min_rpm: Option<u32>,
    ) -> Self {
        let max_rpm = std::cmp::max(1, max_rpm.unwrap_or(target_rpm));
        let min_rpm = std::cmp::max(1, std::cmp::min(
            min_rpm.unwrap_or(1),
            max_rpm,
        ));
        let decrease_factor = decrease_factor
            .map(|f| f.clamp(0.1, 0.99))
            .unwrap_or(0.7);
        let increase_step = std::cmp::max(1, increase_step.unwrap_or(2));
        let success_window = std::cmp::max(1, success_window.unwrap_or(10));

        let effective_rpm = std::cmp::max(
            min_rpm,
            std::cmp::min(max_rpm, target_rpm),
        );

        Self {
            max_rpm,
            min_rpm,
            decrease_factor,
            increase_step,
            success_window,
            effective_rpm,
            consecutive_successes: 0,
            consecutive_throttles: 0,
            last_change_reason: "initialized".to_string(),
        }
    }

    /// Called after a successful upstream response. May gradually raise the rate.
    /// Returns the new effective RPM.
    pub fn on_success(&mut self) -> u32 {
        self.consecutive_successes += 1;
        self.consecutive_throttles = 0;
        if self.consecutive_successes >= self.success_window && self.effective_rpm < self.max_rpm {
            let previous = self.effective_rpm;
            self.effective_rpm = std::cmp::min(
                self.max_rpm,
                self.effective_rpm + self.increase_step,
            );
            self.consecutive_successes = 0;
            if self.effective_rpm != previous {
                self.last_change_reason = format!(
                    "increased {} -> {} RPM after sustained success",
                    previous, self.effective_rpm
                );
            }
        }
        self.effective_rpm
    }

    /// Called after an HTTP 429 / throttle. Lowers the rate conservatively.
    ///
    /// `rpm_observed` is an optional provider-reported RPM; if lower than the
    /// computed next rate, it is respected.
    /// Returns the new effective RPM.
    pub fn on_throttle(&mut self, rpm_observed: Option<u32>) -> u32 {
        self.consecutive_throttles += 1;
        self.consecutive_successes = 0;
        let previous = self.effective_rpm;
        let next = std::cmp::max(
            self.min_rpm,
            ((self.effective_rpm as f64) * self.decrease_factor).floor() as u32,
        );
        self.effective_rpm = match rpm_observed {
            Some(observed) if observed < next => std::cmp::max(self.min_rpm, observed),
            _ => next,
        };
        self.last_change_reason = format!(
            "decreased {} -> {} RPM after throttle (consecutive={})",
            previous, self.effective_rpm, self.consecutive_throttles
        );
        self.effective_rpm
    }

    /// Apply the current effective RPM to a scheduler-like target.
    ///
    /// Recomputes `target_rate_per_window` from the effective RPM while
    /// preserving the target's own `window_ms`. Returns the new RPM.
    pub fn apply_to(
        &self,
        target_rate_per_window: &mut u32,
        target_interval_ms: &mut f64,
        window_ms: u64,
    ) -> u32 {
        *target_rate_per_window = std::cmp::max(
            1,
            ((self.effective_rpm as u64) * window_ms / 60000) as u32,
        );
        *target_interval_ms = window_ms as f64 / (*target_rate_per_window as f64);
        self.effective_rpm
    }

    /// Snapshot of current adaptive state for observability.
    pub fn snapshot(&self) -> AdaptiveSnapshot {
        AdaptiveSnapshot {
            effective_rpm: self.effective_rpm,
            max_rpm: self.max_rpm,
            min_rpm: self.min_rpm,
            decrease_factor: self.decrease_factor,
            increase_step: self.increase_step,
            success_window: self.success_window,
            consecutive_successes: self.consecutive_successes,
            consecutive_throttles: self.consecutive_throttles,
            last_change_reason: self.last_change_reason.clone(),
        }
    }

    /// Restore persisted adaptive state, re-clamping invariants so a corrupted
    /// or hand-edited state cannot program the scheduler with an invalid rate.
    pub fn restore(&mut self, snapshot: &AdaptiveSnapshot) {
        if snapshot.max_rpm > 0 {
            self.max_rpm = snapshot.max_rpm;
        }
        if snapshot.min_rpm > 0 {
            self.min_rpm = std::cmp::min(snapshot.min_rpm, self.max_rpm);
        }
        if (0.1..=0.99).contains(&snapshot.decrease_factor) {
            self.decrease_factor = snapshot.decrease_factor;
        }
        if snapshot.increase_step > 0 {
            self.increase_step = snapshot.increase_step;
        }
        if snapshot.success_window > 0 {
            self.success_window = snapshot.success_window;
        }
        self.effective_rpm = std::cmp::max(
            self.min_rpm,
            std::cmp::min(self.max_rpm, snapshot.effective_rpm),
        );
        self.consecutive_successes = snapshot.consecutive_successes;
        self.consecutive_throttles = snapshot.consecutive_throttles;
        if !snapshot.last_change_reason.is_empty() {
            self.last_change_reason = snapshot.last_change_reason.clone();
        }
    }
}

/// Snapshot of adaptive rate controller state.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdaptiveSnapshot {
    pub effective_rpm: u32,
    pub max_rpm: u32,
    pub min_rpm: u32,
    pub decrease_factor: f64,
    pub increase_step: u32,
    pub success_window: u32,
    pub consecutive_successes: u32,
    pub consecutive_throttles: u32,
    pub last_change_reason: String,
}

impl Default for AdaptiveRateController {
    fn default() -> Self {
        Self::new(30, Some(40), None, None, None, None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starts_at_configured_target_rpm() {
        let c = AdaptiveRateController::new(30, Some(40), None, None, None, None);
        assert_eq!(c.effective_rpm, 30);
    }

    #[test]
    fn never_exceeds_configured_maximum() {
        let mut c = AdaptiveRateController::new(30, Some(40), None, None, None, None);
        // Many successes should not push beyond maxRpm
        for _ in 0..100 {
            c.on_success();
        }
        assert!(c.effective_rpm <= 40);
        assert_eq!(c.effective_rpm, 40);
    }

    #[test]
    fn lowers_rate_after_throttle() {
        let mut c = AdaptiveRateController::new(30, Some(40), Some(0.5), None, None, None);
        c.on_throttle(None);
        assert_eq!(c.effective_rpm, 15); // 30 * 0.5
        assert_eq!(c.consecutive_throttles, 1);
    }

    #[test]
    fn respects_the_min_rpm_floor() {
        let mut c = AdaptiveRateController::new(30, Some(40), Some(0.1), None, None, Some(5));
        for _ in 0..10 {
            c.on_throttle(None);
        }
        assert!(c.effective_rpm >= 5);
    }

    #[test]
    fn increases_gradually_after_sustained_success() {
        let mut c = AdaptiveRateController::new(10, Some(40), None, Some(2), Some(5), None);
        let before = c.effective_rpm;
        // fewer than successWindow successes: no increase yet
        for _ in 0..4 {
            c.on_success();
        }
        assert_eq!(c.effective_rpm, before);
        // 5th success triggers increase
        c.on_success();
        assert_eq!(c.effective_rpm, before + 2);
    }

    #[test]
    fn throttle_resets_success_counter() {
        let mut c = AdaptiveRateController::new(20, Some(40), None, None, Some(3), None);
        c.on_success();
        c.on_success();
        c.on_throttle(None);
        assert_eq!(c.consecutive_successes, 0);
        assert!(c.effective_rpm < 20);
    }

    #[test]
    fn applies_to_scheduler_recomputing_interval() {
        let c = AdaptiveRateController::new(30, Some(40), None, None, None, None);
        // Minimal scheduler-like target
        let mut target_rate_per_window = 0u32;
        let mut target_interval_ms = 0.0f64;
        let rpm = c.apply_to(&mut target_rate_per_window, &mut target_interval_ms, 60000);
        assert_eq!(rpm, 30);
        assert_eq!(target_rate_per_window, 30); // 30 * 60000 / 60000
        assert!(target_interval_ms > 0.0);
    }

    #[test]
    fn applies_to_scheduler_respecting_non_default_window() {
        let c = AdaptiveRateController::new(30, Some(40), None, None, None, None);
        // A hardcoded 60000 here used to overwrite targetRatePerWindow with a
        // value computed for the wrong window, discarding the window budget.
        let mut target_rate_per_window = 0u32;
        let mut target_interval_ms = 0.0f64;
        c.apply_to(&mut target_rate_per_window, &mut target_interval_ms, 1000);
        assert_eq!(target_rate_per_window, 1); // 30 RPM over 1 s → round(0.5) = 1 (max(1, ...))
        assert_eq!(target_interval_ms, 1000.0);
    }

    #[test]
    fn snapshot_is_observable() {
        let c = AdaptiveRateController::new(30, Some(40), None, None, None, None);
        let snap = c.snapshot();
        assert_eq!(snap.effective_rpm, 30);
        assert_eq!(snap.max_rpm, 40);
        assert!(!snap.last_change_reason.is_empty());
    }

    #[test]
    fn restore_clamps_invariants() {
        let mut c = AdaptiveRateController::new(30, Some(40), None, None, None, None);
        // Corrupted state: effectiveRpm above maxRpm
        let snap = AdaptiveSnapshot {
            effective_rpm: 999,
            max_rpm: 40,
            min_rpm: 1,
            decrease_factor: 0.7,
            increase_step: 2,
            success_window: 10,
            consecutive_successes: 0,
            consecutive_throttles: 0,
            last_change_reason: "restored".to_string(),
        };
        c.restore(&snap);
        assert!(c.effective_rpm <= c.max_rpm);
        assert_eq!(c.last_change_reason, "restored");
    }

    #[test]
    fn default_constructor() {
        let c = AdaptiveRateController::default();
        assert_eq!(c.effective_rpm, 30);
        assert_eq!(c.max_rpm, 40);
    }
}
