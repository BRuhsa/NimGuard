/**
 * Conservative adaptive rate control.
 *
 * Hybrid policy:
 * - Begin at the configured target RPM.
 * - Maintain a hard local ceiling at or below the assumed upstream quota.
 * - Lower the effective rate after repeated 429s.
 * - Increase gradually after sustained successful operation.
 * - Never exceed the configured maximum.
 *
 * This is a best-effort estimate; it cannot guarantee avoidance of provider
 * throttling. The adjustment strategy is observable via snapshot().
 */

export class AdaptiveRateController {
  /**
   * @param {object} opts
   * @param {number} opts.targetRpm - starting effective rate (RPM)
   * @param {number} opts.maxRpm - hard ceiling (RPM), defaults to assumed ceiling
   * @param {number} [opts.decreaseFactor=0.7] - multiplier applied on each 429
   * @param {number} [opts.increaseStep=2] - RPM added per success window
   * @param {number} [opts.successWindow=10] - consecutive successes before raising
   * @param {number} [opts.minRpm=1] - floor
   */
  constructor({
    targetRpm,
    maxRpm,
    decreaseFactor = 0.7,
    increaseStep = 2,
    successWindow = 10,
    minRpm = 1,
  } = {}) {
    this.maxRpm = Math.max(1, maxRpm ?? targetRpm);
    this.minRpm = Math.max(1, Math.min(minRpm, this.maxRpm));
    this.decreaseFactor = Math.min(0.99, Math.max(0.1, decreaseFactor));
    this.increaseStep = Math.max(1, increaseStep);
    this.successWindow = Math.max(1, successWindow);

    this.effectiveRpm = Math.max(
      this.minRpm,
      Math.min(this.maxRpm, Math.round(targetRpm))
    );
    this.consecutiveSuccesses = 0;
    this.consecutiveThrottles = 0;
    this.lastChangeReason = 'initialized';
  }

  /**
   * Called after a successful upstream response. May gradually raise the rate.
   * @returns {number} new effective RPM
   */
  onSuccess() {
    this.consecutiveSuccesses++;
    this.consecutiveThrottles = 0;
    if (this.consecutiveSuccesses >= this.successWindow && this.effectiveRpm < this.maxRpm) {
      const previous = this.effectiveRpm;
      this.effectiveRpm = Math.min(
        this.maxRpm,
        this.effectiveRpm + this.increaseStep
      );
      this.consecutiveSuccesses = 0;
      if (this.effectiveRpm !== previous) {
        this.lastChangeReason = `increased ${previous} -> ${this.effectiveRpm} RPM after sustained success`;
      }
    }
    return this.effectiveRpm;
  }

  /**
   * Called after an HTTP 429 / throttle. Lowers the rate conservatively.
   * @param {number} [rpmObserved] - optional observed RPM at time of throttle
   * @returns {number} new effective RPM
   */
  onThrottle(rpmObserved) {
    this.consecutiveThrottles++;
    this.consecutiveSuccesses = 0;
    const previous = this.effectiveRpm;
    const next = Math.max(this.minRpm, Math.floor(this.effectiveRpm * this.decreaseFactor));
    // If the provider is reporting a lower observed RPM, respect it.
    if (rpmObserved && rpmObserved < next) {
      this.effectiveRpm = Math.max(this.minRpm, Math.floor(rpmObserved));
    } else {
      this.effectiveRpm = next;
    }
    this.lastChangeReason = `decreased ${previous} -> ${this.effectiveRpm} RPM after throttle (consecutive=${this.consecutiveThrottles})`;
    return this.effectiveRpm;
  }

  /**
   * Apply the current effective RPM to a scheduler. Returns the new RPM.
   * @param {import('./scheduler.js').Scheduler} scheduler
   * @returns {number}
   */
  applyTo(scheduler) {
    // Recompute interval from effective RPM while preserving the scheduler's
    // own window & concurrency. Using a hardcoded 60000 here desynchronized
    // targetRatePerWindow from windowMs for any non-default window, which
    // silently discarded the rolling-window budget.
    const windowMs = scheduler.windowMs ?? 60000;
    scheduler.targetRatePerWindow = Math.max(1, Math.round((this.effectiveRpm * windowMs) / 60000));
    scheduler.targetIntervalMs = windowMs / scheduler.targetRatePerWindow;
    return this.effectiveRpm;
  }

  snapshot() {
    return {
      effectiveRpm: this.effectiveRpm,
      maxRpm: this.maxRpm,
      minRpm: this.minRpm,
      consecutiveSuccesses: this.consecutiveSuccesses,
      consecutiveThrottles: this.consecutiveThrottles,
      lastChangeReason: this.lastChangeReason,
    };
  }

  /**
   * Restore persisted adaptive state, re-clamping invariants so a corrupted
   * or hand-edited state file cannot program the scheduler with an invalid
   * rate (e.g. effectiveRpm above maxRpm, or minRpm above maxRpm).
   * @param {object} snapshot
   */
  restore(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    if (Number.isFinite(snapshot.maxRpm)) this.maxRpm = Math.max(1, Math.floor(snapshot.maxRpm));
    if (Number.isFinite(snapshot.minRpm)) {
      this.minRpm = Math.max(1, Math.min(Math.floor(snapshot.minRpm), this.maxRpm));
    }
    if (Number.isFinite(snapshot.decreaseFactor)) {
      this.decreaseFactor = Math.min(0.99, Math.max(0.1, snapshot.decreaseFactor));
    }
    if (Number.isFinite(snapshot.increaseStep)) {
      this.increaseStep = Math.max(1, Math.floor(snapshot.increaseStep));
    }
    if (Number.isFinite(snapshot.successWindow)) {
      this.successWindow = Math.max(1, Math.floor(snapshot.successWindow));
    }
    if (Number.isFinite(snapshot.effectiveRpm)) {
      this.effectiveRpm = Math.max(
        this.minRpm,
        Math.min(this.maxRpm, Math.floor(snapshot.effectiveRpm)),
      );
    }
    if (Number.isFinite(snapshot.consecutiveSuccesses)) {
      this.consecutiveSuccesses = Math.max(0, Math.floor(snapshot.consecutiveSuccesses));
    }
    if (Number.isFinite(snapshot.consecutiveThrottles)) {
      this.consecutiveThrottles = Math.max(0, Math.floor(snapshot.consecutiveThrottles));
    }
    if (typeof snapshot.lastChangeReason === 'string') {
      this.lastChangeReason = snapshot.lastChangeReason;
    }
  }
}
