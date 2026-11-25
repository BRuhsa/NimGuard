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

class ClientGoneError extends Error {
  constructor() {
    super('Client disconnected while the request was queued');
    this.name = 'ClientGoneError';
    this.statusCode = 499;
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
   * @param {number} opts.maxQueued - max queued requests (0 = queue disabled:
   *   reject immediately when no dispatch slot is free)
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
    // 0 disables queueing entirely: an arrival with no free slot is rejected
    // instead of waiting (previously 0 silently meant a 10000-deep queue).
    this.maxQueuedInternal = this.maxQueued;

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
      cancelled: 0,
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

  /**
   * Milliseconds until the next dispatch could start: the longest of
   * interval pacing, rolling-window capacity, and cooldown — 0 when a
   * dispatch would be allowed right now. Concurrency is the caller's
   * concern (a retry already holds its slot).
   *
   * Window capacity matters: when the window is full the oldest token must
   * fall out first, even if the pacing interval has elapsed. Reporting 0
   * here (as the previous _nextSlotAt() did) let callers skip pacing on a
   * full window — the exact hole retries used to slip through.
   * @returns {number}
   */
  msUntilNextSlot() {
    this._evictStale();
    const now = this._now();
    let wait = 0;
    if (this.timestamps.length >= this.targetRatePerWindow) {
      // A timestamp is evicted only when now > ts + windowMs (see
      // _evictStale), hence the +1.
      const oldest = this.timestamps[0];
      wait = Math.max(wait, oldest + this.windowMs + 1 - now);
    }
    if (this.timestamps.length > 0) {
      const last = this.timestamps[this.timestamps.length - 1];
      const elapsed = now - last;
      if (elapsed < this.targetIntervalMs) {
        wait = Math.max(wait, Math.ceil(this.targetIntervalMs - elapsed));
      }
    }
    if (now < this.cooldownUntil) {
      wait = Math.max(wait, this.cooldownUntil - now);
    }
    return Math.max(0, wait);
  }

  /**
   * Spend one rate-budget token now, without taking a concurrency slot.
   * Used by the retry loop: every upstream attempt — first or retried —
   * must be accounted against the rolling window, otherwise a 429 storm
   * with Retry-After: 0 re-issues attempts as fast as backoff allows and
   * pushes real upstream traffic past the RPM ceiling. Callers should
   * first wait for msUntilNextSlot() to reach 0.
   */
  consumeRateToken() {
    this._evictStale();
    this._recordDispatch();
  }

  /**
   * Attempt to acquire a dispatch slot.
   * Resolves with a { release } handle when a slot is available.
   * Rejects with QueueFullError if the queue is full, or ClientGoneError if
   * the caller's `signal` aborts while the request is still queued (the entry
   * is removed so a departed client neither holds a queue slot nor consumes a
   * dispatch tick).
   * @param {any} request - opaque request descriptor (for diagnostics only)
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<{ release: Function }>}
   */
  async acquire(request, { signal } = {}) {
    // If already aborted, never take a slot or enter the queue.
    if (signal?.aborted) throw new ClientGoneError();

    // Only take a slot directly when nobody is already waiting, so queued
    // requests are dispatched in FIFO order rather than being starved by
    // later arrivals.
    if (this.queue.length === 0 && this._slotAvailable()) {
      this._takeSlot();
      this.stats.dispatched++;
      return { release: () => this._release(request) };
    }

    if (this.queue.length >= this.maxQueuedInternal) {
      this.stats.rejected++;
      throw new QueueFullError();
    }

    const pending = new Promise((resolve, reject) => {
      const entry = { resolve, reject, request, enqueuedAt: this._now() };

      if (signal) {
        const onAbort = () => {
          const index = this.queue.indexOf(entry);
          if (index === -1) return; // already dispatched; the handler cleans up
          this.queue.splice(index, 1);
          this.stats.cancelled++;
          reject(new ClientGoneError());
          // A queue slot just freed up; a live request may be waiting.
          this._drain();
        };
        // Register the listener before pushing so an abort that lands between
        // the initial check and this point is still observed (it wins the
        // race instead of leaving a dead entry in the queue).
        signal.addEventListener('abort', onAbort, { once: true });
        entry.removeAbortListener = () => signal.removeEventListener('abort', onAbort);

        // Re-check after registration: an abort may have landed in the window
        // between the initial check and listener attachment.
        if (signal.aborted) {
          onAbort();
          return;
        }
      }

      this.queue.push(entry);
    });

    // Ensure the queue is drained later. Without this, a request queued while
    // no request is in flight (e.g. during a cooldown or interval pacing)
    // would never be dispatched, because nothing else would call _drain().
    this._drain();

    return pending;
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
        entry.removeAbortListener?.();
        this._takeSlot();
        this.stats.dispatched++;
        this.stats.dequeued++;
        entry.resolve({ release: () => this._release(entry.request) });
      }
      if (this.queue.length > 0) {
        const delay = this.msUntilNextSlot();
        // When another request is in flight its release will drain the queue,
        // so only arm a timer for pacing/cooldown/window waits. Never arm a
        // zero-delay timer here: msUntilNextSlot() reports 0 when only
        // concurrency is blocking, which would spin the event loop until a
        // slot frees up.
        if (delay > 0 || this.inFlight === 0) {
          this._drainTimer = setTimeout(() => {
            this._drainTimer = null;
            this._drain();
          }, Math.max(1, delay));
          // Pacing timers must not keep the process alive on their own.
          this._drainTimer.unref?.();
        }
      }
    } finally {
      this._draining = false;
    }
  }

  /**
   * Pause dispatching for a cooldown period (e.g. after HTTP 429).
   *
   * Successive pauses extend rather than replace an existing cooldown, so a
   * new 429 can never accidentally shorten a provider-imposed cooldown.
   * @param {number} ms
   */
  pause(ms) {
    const msNum = Math.max(0, Math.floor(ms));
    if (msNum > 0) {
      this.cooldownUntil = Math.max(this.cooldownUntil, this._now() + msNum);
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

  /** Whether a cooldown is currently blocking dispatch. */
  get inCooldown() {
    return this.cooldownRemaining() > 0;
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

export { QueueFullError, CooldownActiveError, ClientGoneError };





