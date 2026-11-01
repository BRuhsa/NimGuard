/**
 * Retry policy and cooldown management.
 *
 * Decides whether an upstream response/error is retryable, computes the delay
 * before the next attempt, and enforces a bounded retry count. Each actual
 * retry is another upstream request attempt and consumes a rate-budget slot via
 * the scheduler.
 */

const RETRYABLE_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);

/**
 * Extract a retry delay in milliseconds from an HTTP response.
 * Honors Retry-After (seconds or HTTP-date) and common rate-limit headers.
 * @param {object} res - response-like object with .headers and .statusCode
 * @returns {number|null} delay in ms, or null if not indicated
 */
export function retryDelayFromResponse(res) {
  if (!res || !res.headers) return null;
  const headers = res.headers;

  // Retry-After: either seconds or an HTTP date.
  const retryAfter = headers['retry-after'] || headers['Retry-After'];
  if (retryAfter !== undefined && retryAfter !== '') {
    const seconds = Number.parseInt(retryAfter, 10);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    // Try parsing as an HTTP date.
    const date = new Date(retryAfter);
    if (!Number.isNaN(date.getTime())) {
      const ms = date.getTime() - Date.now();
      if (ms > 0) return ms;
    }
  }

  // Common provider rate-limit reset headers (best effort, defensible defaults).
  const reset = headers['x-ratelimit-reset'] || headers['X-RateLimit-Reset'];
  if (reset !== undefined) {
    const n = Number.parseFloat(reset);
    if (Number.isFinite(n)) {
      // If it looks like a Unix epoch seconds.
      if (n > 1e12) return Math.max(0, n - Date.now());
      if (n > 1e9) return Math.max(0, n * 1000 - Date.now());
    }
  }

  return null;
}

/**
 * Whether an HTTP status code warrants a retry.
 * @param {number} status
 * @returns {boolean}
 */
export function isRetryableStatus(status) {
  return RETRYABLE_STATUS_CODES.has(status);
}

/**
 * Whether an error should trigger a retry (network/transient only).
 * Non-retryable client errors (4xx except 408/429) are not retried.
 * @param {Error} err
 * @returns {boolean}
 */
export function isRetryableError(err) {
  if (!err) return false;
  // ECONNRESET, ETIMEDOUT, ENOTFOUND, ECONNREFUSED, etc.
  const retryableCodes = new Set([
    'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNREFUSED',
    'EPIPE', 'EAI_AGAIN',
  ]);
  if (err.code && retryableCodes.has(err.code)) return true;
  if (err.statusCode && isRetryableStatus(err.statusCode)) return true;
  return false;
}

/**
 * Compute bounded exponential backoff with jitter.
 * @param {number} attempt - zero-based retry attempt index
 * @param {object} opts
 * @returns {number} delay in ms
 */
export function backoffMs(attempt, { base = 1000, max = 30000, jitter = 0.2 } = {}) {
  const exp = Math.min(base * Math.pow(2, attempt), max);
  const jitterMs = Math.floor(exp * jitter * Math.random());
  return Math.floor(exp) + jitterMs;
}

/**
 * Determines the action for an upstream response/error.
 * @param {object} params
 * @param {number} params.attempt - current attempt index (0-based)
 * @param {number} params.maxRetries
 * @param {object|null} params.response - upstream response (if any)
 * @param {Error|null} params.error - upstream error (if any)
 * @param {number} [params.baseBackoffMs=1000] - configured backoff base
 * @param {number} [params.maxBackoffMs=30000] - configured backoff ceiling
 * @returns {object} { retryable: boolean, delayMs: number, reason: string }
 */
export function decideRetry({
  attempt,
  maxRetries,
  response,
  error,
  baseBackoffMs = 1000,
  maxBackoffMs = 30000,
}) {
  if (attempt >= maxRetries) {
    return { retryable: false, delayMs: 0, reason: 'max retries exceeded' };
  }

  // Non-retryable client errors.
  if (response && response.statusCode >= 400 && response.statusCode < 500) {
    if (!isRetryableStatus(response.statusCode)) {
      return { retryable: false, delayMs: 0, reason: `non-retryable status ${response.statusCode}` };
    }
  }

  if (error && !isRetryableError(error) && !response) {
    return { retryable: false, delayMs: 0, reason: 'non-retryable error' };
  }

  // Explicit cooldown from provider takes precedence.
  if (response) {
    const indicated = retryDelayFromResponse(response);
    if (indicated !== null) {
      return { retryable: true, delayMs: indicated, reason: 'provider-indicated cooldown' };
    }
  }

  // Bounded exponential backoff with jitter.
  const delay = backoffMs(attempt, { base: baseBackoffMs, max: maxBackoffMs });
  const reason = response
    ? `retryable status ${response.statusCode}`
    : `transient error ${error && error.code ? error.code : error && error.message ? 'error' : 'unknown'}`;
  return { retryable: true, delayMs: delay, reason };
}

export class MaxRetriesExceededError extends Error {
  constructor(message, { attempts, lastStatus } = {}) {
    super(message);
    this.name = 'MaxRetriesExceededError';
    this.attempts = attempts;
    this.lastStatus = lastStatus;
    this.statusCode = 502;
  }
}

export { RETRYABLE_STATUS_CODES };
