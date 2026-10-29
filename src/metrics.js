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
    this.latencyMs = []; // rolling sample
    this.maxLatencySamples = 200;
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
      averageLatencyMs: this.averageLatencyMs(),
      recentLatencyMs: this.recentLatencyMs(),
      uptimeMs: this.uptimeMs(),
    };
  }
}
