/**
 * In-process metrics collector for observability.
 *
 * Maintains counters and latency samples. All values are reset on process
 * restart unless persistence is enabled (see persistence.js).
 */

export class Metrics {
  constructor() {
    this.attempts = 0;
    this.completions = 0;
    this.failures = 0;
    this.status429 = 0;
    this.retries = 0;
    this.queueRejections = 0;
    this.abandoned = 0;
    this.latencyMs = []; // rolling sample
    this.maxLatencySamples = 200;
    this.recentRequestLog = []; // most recent settled requests
    this.maxRequestSamples = 50;
    this.startTime = Date.now();
  }

  recordAttempt() {
    this.attempts++;
  }

  recordCompletion(latencyMs) {
    this.completions++;
    this._addLatency(latencyMs);
  }

  recordFailure(latencyMs) {
    this.failures++;
    this._addLatency(latencyMs);
  }

  record429() {
    this.status429++;
  }

  recordRetry() {
    this.retries++;
  }

  recordQueueRejection() {
    this.queueRejections++;
  }

  /**
   * Count a request the client walked away from after it was attempted.
   * Without this, `attempts` could never be reconciled against completions
   * and failures.
   */
  recordAbandoned() {
    this.abandoned++;
  }

  /**
   * Restore counters and latency samples from a persisted snapshot.
   * Only data fields are copied: snapshot() also contains derived values whose
   * names collide with Metrics methods (averageLatencyMs, uptimeMs), and
   * assigning those would break later snapshot() calls.
   * @param {object} snapshot
   */
  restore(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    for (const key of ['attempts', 'completions', 'failures', 'status429', 'retries', 'queueRejections', 'abandoned']) {
      if (Number.isFinite(snapshot[key])) this[key] = snapshot[key];
    }
    if (Array.isArray(snapshot.recentLatencyMs)) {
      this.latencyMs = snapshot.recentLatencyMs
        .filter((value) => Number.isFinite(value))
        .slice(-this.maxLatencySamples);
    }
  }

  _addLatency(ms) {
    this.latencyMs.push(ms);
    if (this.latencyMs.length > this.maxLatencySamples) {
      this.latencyMs = this.latencyMs.slice(-this.maxLatencySamples);
    }
  }

  averageLatencyMs() {
    if (this.latencyMs.length === 0) return 0;
    const sum = this.latencyMs.reduce((a, b) => a + b, 0);
    return sum / this.latencyMs.length;
  }

  recentLatencyMs(count = 10) {
    return this.latencyMs.slice(-count);
  }

  /**
   * Record one settled request for the recent-requests view.
   * @param {object} opts
   * @param {string} opts.path - request path
   * @param {string} [opts.method] - HTTP method
   * @param {number} [opts.status] - final HTTP status code (0 when none)
   * @param {number} [opts.latencyMs] - end-to-end latency in ms
   * @param {number} [opts.retries] - number of retries performed
   */
  recordRequest({ path, method, status, latencyMs, retries }) {
    try {
      this.recentRequestLog.push({
        t: Date.now(),
        path: String(path ?? ''),
        method: method ? String(method).toUpperCase() : '–',
        status: Number.isFinite(status) ? status : 0,
        latencyMs: Number.isFinite(latencyMs) ? Math.round(latencyMs) : 0,
        retries: Math.max(0, Math.floor(retries ?? 0)),
      });
      if (this.recentRequestLog.length > this.maxRequestSamples) {
        this.recentRequestLog = this.recentRequestLog.slice(-this.maxRequestSamples);
      }
    } catch (_) {
      // Metrics recording must never crash a request; degrade silently.
    }
  }

  /** Most recent settled requests, newest first. */
  recentRequests(count = 10) {
    return this.recentRequestLog.slice().reverse().slice(0, count);
  }

  uptimeMs() {
    return Date.now() - this.startTime;
  }

  snapshot() {
    return {
      attempts: this.attempts,
      completions: this.completions,
      failures: this.failures,
      status429: this.status429,
      retries: this.retries,
      queueRejections: this.queueRejections,
      abandoned: this.abandoned,
      averageLatencyMs: this.averageLatencyMs(),
      recentLatencyMs: this.recentLatencyMs(),
      recentRequests: this.recentRequests(),
      uptimeMs: this.uptimeMs(),
    };
  }
}
