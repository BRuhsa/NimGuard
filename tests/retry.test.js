import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import {
  decideRetry,
  isRetryableStatus,
  isRetryableError,
  retryDelayFromResponse,
  backoffMs,
  MaxRetriesExceededError,
} from '../src/retry.js';

describe('retry', () => {
  test('isRetryableStatus identifies retryable codes', () => {
    assert.ok(isRetryableStatus(429));
    assert.ok(isRetryableStatus(503));
    assert.ok(isRetryableStatus(502));
    assert.ok(isRetryableStatus(504));
    assert.ok(isRetryableStatus(408));
    assert.ok(!isRetryableStatus(400));
    assert.ok(!isRetryableStatus(401));
    assert.ok(!isRetryableStatus(403));
    assert.ok(!isRetryableStatus(404));
    assert.ok(!isRetryableStatus(200));
  });

  test('retryDelayFromResponse parses Retry-After seconds', () => {
    assert.strictEqual(retryDelayFromResponse({ headers: { 'retry-after': '10' } }), 10000);
    assert.strictEqual(retryDelayFromResponse({ headers: { 'Retry-After': '5' } }), 5000);
  });

  test('retryDelayFromResponse parses Retry-After HTTP date', () => {
    const future = new Date(Date.now() + 5000).toUTCString();
    const delay = retryDelayFromResponse({ headers: { 'retry-after': future } });
    assert.ok(delay > 0 && delay <= 6000, `expected delay ~5000ms, got ${delay}`);
  });

  test('retryDelayFromResponse returns null when absent', () => {
    assert.strictEqual(retryDelayFromResponse({ headers: {} }), null);
    assert.strictEqual(retryDelayFromResponse({}), null);
  });

  test('isRetryableError identifies network errors', () => {
    assert.ok(isRetryableError({ code: 'ECONNRESET' }));
    assert.ok(!isRetryableError({ code: 'ETIMEDOUT' }));
    assert.ok(isRetryableError({ code: 'ENOTFOUND' }));
    assert.ok(isRetryableError({ code: 'ECONNREFUSED' }));
    assert.ok(!isRetryableError({ code: 'ENOENT' }));
    assert.ok(!isRetryableError(null));
  });

  test('decideRetry respects max retries', () => {
    const d = decideRetry({ attempt: 3, maxRetries: 3, response: { statusCode: 429 } });
    assert.ok(!d.retryable);
    assert.strictEqual(d.reason, 'max retries exceeded');
  });

  test('decideRetry does not retry non-retryable 4xx', () => {
    const d = decideRetry({ attempt: 0, maxRetries: 3, response: { statusCode: 400 } });
    assert.ok(!d.retryable);
    assert.strictEqual(d.reason, 'non-retryable status 400');
  });

  test('decideRetry uses provider-indicated Retry-After cooldown', () => {
    const d = decideRetry({
      attempt: 0,
      maxRetries: 3,
      response: { statusCode: 429, headers: { 'retry-after': '6' } },
    });
    assert.ok(d.retryable);
    assert.strictEqual(d.delayMs, 6000);
    assert.strictEqual(d.reason, 'provider-indicated cooldown');
  });

  test('decideRetry applies bounded exponential backoff with jitter', () => {
    const d0 = decideRetry({ attempt: 0, maxRetries: 3, response: { statusCode: 503 } });
    const d1 = decideRetry({ attempt: 1, maxRetries: 3, response: { statusCode: 503 } });
    const d2 = decideRetry({ attempt: 2, maxRetries: 3, response: { statusCode: 503 } });

    assert.ok(d0.retryable && d1.retryable && d2.retryable);
    // Backoff grows with attempt (base 1000ms: ~1000, ~2000, ~4000 plus jitter)
    assert.ok(d1.delayMs >= d0.delayMs - 500);
    assert.ok(d2.delayMs >= d1.delayMs - 500);
    // All within max cap
    assert.ok(d0.delayMs <= 30000 + 1000);
    assert.ok(d2.delayMs <= 30000 + 1000);
  });

  test('backoffMs is bounded by max', () => {
    const small = backoffMs(0, { base: 100, max: 500 });
    const large = backoffMs(100, { base: 1000, max: 5000 });
    assert.ok(small <= 500 + 100);
    assert.ok(large <= 5000 + 1000);
  });

  test('MaxRetriesExceededError carries attempts and status', () => {
    const err = new MaxRetriesExceededError('boom', { attempts: 4, lastStatus: 429 });
    assert.strictEqual(err.name, 'MaxRetriesExceededError');
    assert.strictEqual(err.statusCode, 502);
    assert.strictEqual(err.attempts, 4);
    assert.strictEqual(err.lastStatus, 429);
  });
});
