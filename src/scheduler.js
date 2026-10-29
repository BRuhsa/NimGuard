/**
 * Central request scheduler.
 *
 * Combines three coordinated mechanisms:
 * 1. Rolling-window rate limiter — governs how often requests may dispatch
 *    (target RPM, bounded by an assumed upstream ceiling).
 * 2. Concurrency gate — governs how many requests may be in flight at once.
 * 3. Bounded FIFO queue — holds requests that cannot dispatch immediately.
 *
 * All clients through one proxy instance share this scheduler instance, so the
 * rate budget is never bypassed by parallel workers.
 */

class QueueFullError extends Error {
  constructor() {
    super('Request queue is full');
    this.name = 'QueueFullError';
    this.statusCode = 503;
  }
}

class CooldownActiveError extends Error {
  constructor(ms) {
    super(`Scheduler in cooldown for ${ms} ms`);
    this.name = 'CooldownActiveError';
    this.cooldownMs = ms;
    this.statusCode = 503;
  }
}

/**
 * Minimal injectable clock. Defaults to Date.now.
 */
function defaultClock() {
  return { now: () => Date.now() };
}

export class Scheduler {
  /**
   * @param {object} opts
   * @param {number} opts.targetRpm - target dispatch rate (requests per minute)
   * @param {number} opts.maxInFlight - max concurrent in-flight requests
   * @param {number} opts.maxQueued - max queued requests (0 = unbounded-ish; we cap internally)
   * @param {number} [opts.windowMs=60000] - rolling window in ms
   * @param {object} [opts.clock] - { now: () => number } for deterministic tests
   */
  constructor({ targetRpm, maxInFlight, maxQueued, windowMs = 60000, clock = defaultClock() }) {
    this.clock = clock;
    this.windowMs = windowMs;
    this.targetRatePerWindow = Math.max(1, Math.round((targetRpm * windowMs) / 60000));
    this.targetIntervalMs = windowMs / this.targetRatePerWindow; // smooth pacing interval
    this.maxInFlight = Math.max(1, maxInFlight);
    this.maxQueued = Math.max(0, maxQueued);

    // Rate-limiter state: dispatch timestamps within the rolling window.
    this.timestamps = [];

    // Concurrency state.
    this.inFlight = 0;

    // Queue state (FIFO).
    this.queue = [];
    this.maxQueuedInternal = maxQueued === 0 ? 10000 : maxQueued; // safety cap if "unbounded"

    // Cooldown state (triggered by 429 / adaptive control).
    this.cooldownUntil = 0;

    // Counters.
    this.stats = {
      dispatched: 0,
      dequeued: 0,
      rejected: 0,
      completed: 0,
      failed: 0,
      cooldowns: 0,
    };

    this._drainHandle = null;
  }

  /** Current time via the injected clock. */
  _now() {
    return this.clock.now();
  }

  /** Remove timestamps that have fallen out of the rolling window. */
  _evictStale() {
    const now = this._now();
    const cutoff = now - this.windowMs;
    let keep = 0;
    while (keep < this.timestamps.length && this.timestamps[keep] < cutoff) {
      keep++;
    }
    if (keep > 0) this.timestamps = this.timestamps.slice(keep);
  }

  /** Whether a dispatch slot is available right now (rate + concurrency). */
  _slotAvailable() {
    this._evictStale();
    if (this.inFlight >= this.maxInFlight) return false;
    if (this._now() < this.cooldownUntil) return false;
    if (this.timestamps.length >= this.targetRatePerWindow) return false;
    // Smooth bursts: enforce minimum interval between dispatches.
    if (this.timestamps.length > 0) {
      const last = this.timestamps[this.timestamps.length - 1];
      if (this._now() - last < this.targetIntervalMs) return false;
    }
    return true;
  }

  /** Milliseconds until the next dispatch slot is available (0 if now). */
  _nextSlotAt() {
    this._evictStale();
    if (this._now() < this.cooldownUntil) {
      return this.cooldownUntil - this._now();
    }
    if (this.timestamps.length === 0) return 0;
    const last = this.timestamps[this.timestamps.length - 1];
    const elapsed = this._now() - last;
    if (elapsed >= this.targetIntervalMs) return 0;
    return Math.ceil(this.targetIntervalMs - elapsed);
  }

  /**
   * Attempt to acquire a dispatch slot.
   * Resolves with a { release } handle when a slot is available.
   * Rejects with QueueFullError if the queue is full.
   * @param {any} request - opaque request descriptor (for diagnostics only)
   * @returns {Promise<{ release: Function }>}
   */
  async acquire(request) {
    if (this._slotAvailable()) {
      this._takeSlot();
      this.stats.dispatched++;
      return { release: () => this._release(request) };
    }

    if (this.queue.length >= this.maxQueuedInternal) {
      this.stats.rejected++;
      throw new QueueFullError();
    }

    return new Promise((resolve, reject) => {
      this.queue.push({
        resolve,
        reject,
        request,
        enqueuedAt: this._now(),
      });
      this.stats.dequeued++; // counted when actually dequeued on dispatch
    });
  }

  _takeSlot() {
    this.inFlight++;
    this._recordDispatch();
  }

  _recordDispatch() {
    this.timestamps.push(this._now());
  }

  /**
   * Release a concurrency slot (called when a request completes) and attempt to
   * dispatch the next queued request.
   * @param {any} request
   */
  _release(request) {
    if (this.inFlight > 0) this.inFlight--;
    // Completion vs failure is tracked by the caller via recordOutcome();
    // here we just free the slot and drain.
    this._drain();
  }

  /**
   * Record the outcome of a completed request for metrics.
   * @param {boolean} success
   */
  recordOutcome(success) {
    if (success) this.stats.completed++;
    else this.stats.failed++;
  }

  /**
   * Attempt to dispatch queued requests while slots are available.
   * @private
   */
  _drain() {
    if (this._draining) return;
    if (this._drainTimer) {
      clearTimeout(this._drainTimer);
      this._drainTimer = null;
    }
    this._draining = true;
    try {
      while (this.queue.length > 0 && this._slotAvailable()) {
        const entry = this.queue.shift();
        this._takeSlot();
        this.stats.dispatched++;
        entry.resolve({ release: () => this._release(entry.request) });
      }
      if (this.queue.length > 0) {
        const delay = this._nextSlotAt();
        if (delay > 0) {
          this._drainTimer = setTimeout(() => {
            this._drainTimer = null;
            this._drain();
          }, delay);
        }
      }
    } finally {
      this._draining = false;
    }
  }

  /**
   * Pause dispatching for a cooldown period (e.g. after HTTP 429).
   * @param {number} ms
   */
  pause(ms) {
    const msNum = Math.max(0, Math.floor(ms));
    if (msNum > 0) {
      this.cooldownUntil = this._now() + msNum;
      this.stats.cooldowns++;
    }
  }

  /**
   * Clear any active cooldown immediately.
   */
  clearCooldown() {
    this.cooldownUntil = 0;
  }

  /** Milliseconds remaining in the current cooldown (0 if none). */
  cooldownRemaining() {
    return Math.max(0, this.cooldownUntil - this._now());
  }

  /** Current number of requests in flight. */
  get inFlightCount() {
    return this.inFlight;
  }

  /** Current queue depth. */
  get queueDepth() {
    return this.queue.length;
  }

  /** Dispatch slots remaining in the current rolling window. */
  get availableRateSlots() {
    this._evictStale();
    return Math.max(0, this.targetRatePerWindow - this.timestamps.length);
  }

  /** Snapshot of current scheduler state for observability. */
  snapshot() {
    this._evictStale();
    return {
      targetRpm: Math.round((this.targetRatePerWindow * 60000) / this.windowMs),
      targetIntervalMs: this.targetIntervalMs,
      maxInFlight: this.maxInFlight,
      maxQueued: this.maxQueuedInternal,
      inFlight: this.inFlight,
      queueDepth: this.queue.length,
      availableRateSlots: this.availableRateSlots,
      cooldownRemainingMs: this.cooldownRemaining(),
      inCooldown: this.cooldownRemaining() > 0,
      windowMs: this.windowMs,
      stats: { ...this.stats },
    };
  }
}

export { QueueFullError, CooldownActiveError };





