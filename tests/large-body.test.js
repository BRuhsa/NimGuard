/**
 * Request-body size limit tests.
 *
 * Sets MAX_REQUEST_BODY_BYTES to a small value so the tests exercise the
 * 413 path without multi-megabyte payloads, and covers partial/disconnected
 * reads.
 */

import { strict as assert } from 'node:assert';
import { test, describe, afterEach } from 'node:test';
import http from 'node:http';
import net from 'node:net';
import { createMockUpstream } from './mock-upstream.js';
import { Scheduler } from '../src/scheduler.js';
import { AdaptiveRateController } from '../src/adaptive.js';
import { UpstreamClient } from '../src/upstream.js';
import { Metrics } from '../src/metrics.js';
import * as retry from '../src/retry.js';
import { createProxy } from '../src/proxy.js';
import { child } from '../src/logger.js';

const logger = child({ component: 'test' });

// Small limit so small payloads are valid and modest ones exceed it.
process.env.MAX_REQUEST_BODY_BYTES = '64';

afterEach(() => {
  delete process.env.MAX_REQUEST_BODY_BYTES;
});

/**
 * Build and start a proxy + mock upstream pair.
 */
async function startHarness({ targetRpm = 1000, maxInFlight = 2, maxQueued = 10, maxRetries = 2 } = {}) {
  const upstream = createMockUpstream();
  await upstream.listen(0);
  const upstreamPort = upstream.server.address().port;

  const config = {
    apiKey: 'test-proxy-key-123',
    baseUrl: `http://127.0.0.1:${upstreamPort}`,
    listenHost: '127.0.0.1',
    listenPort: 0,
    targetRpm,
    maxInFlight,
    maxQueued,
    maxRetries,
    baseBackoffMs: 100,
    maxBackoffMs: 5000,
    requestTimeoutMs: 10000,
    logLevel: 'error',
    persistenceEnabled: false,
    persistencePath: './nimvidia-limiter-state.json',
  };

  const metrics = new Metrics();
  const scheduler = new Scheduler({ targetRpm: config.targetRpm, maxInFlight: config.maxInFlight, maxQueued: config.maxQueued });
  const adaptive = new AdaptiveRateController({ targetRpm: config.targetRpm, maxRpm: config.targetRpm + 100 });
  const upClient = new UpstreamClient({ baseUrl: config.baseUrl, apiKey: config.apiKey, requestTimeoutMs: config.requestTimeoutMs });
  const proxy = createProxy({ config, scheduler, adaptive, retry, upstream: upClient, metrics, logger });

  const server = proxy.listen(config.listenPort, config.listenHost);
  await new Promise((r) => server.once('listening', r));
  const proxyPort = server.address().port;

  return {
    server,
    upstream: upstream.server,
    upstreamPort,
    proxyPort,
    upstream,
    scheduler,
    adaptive,
    metrics,
    stop: async () => {
      await new Promise((r) => server.close(r));
      await new Promise((r) => upstream.server.close(r));
    },
  };
}

/**
 * Fetch through the proxy and return { status, headers, body }.
 */
async function proxyFetch(proxyPort, path, opts = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}${path}`, {
      method: opts.method || 'GET',
      headers: opts.headers || {},
      body: opts.body,
      signal: opts.signal || controller.signal,
    });
    const body = await res.text();
    clearTimeout(timeout);
    return { status: res.status, headers: res.headers, body };
  } catch (err) {
    clearTimeout(timeout);
    throw err;
  }
}

describe('request body size limit', () => {
  test('returns HTTP 413 for an oversized request body', async () => {
    const h = await startHarness();
    try {
      const oversized = Buffer.alloc(200, 'x'); // 200 bytes > 64-byte limit
      const res = await proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: oversized,
      });

      assert.strictEqual(res.status, 413);
      assert.strictEqual(res.headers.get('content-type'), 'application/json');
      const body = JSON.parse(res.body);
      assert.strictEqual(body.error.code, 'request_body_too_large');
      assert.strictEqual(typeof body.error.message, 'string');
      // Nothing was sent upstream.
      assert.strictEqual(h.upstream.requests.length, 0);
    } finally {
      await h.stop();
    }
  });

  test('accepts a request body within the limit', async () => {
    const h = await startHarness();
    try {
      h.upstream.setRoute('/chat/completions', {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      });
      const small = JSON.stringify({ model: 'test', data: 'abcd' }); // well under 64 bytes
      const res = await proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: small,
      });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(h.upstream.requests.length, 1);
    } finally {
      await h.stop();
    }
  });

  test('a partial body followed by client disconnect is handled without crashing', async () => {
    const h = await startHarness({ maxInFlight: 1, maxQueued: 1 });
    try {
      // Advertise a large body but send only a few bytes, then disappear.
      await new Promise((resolve) => {
        const socket = net.connect(h.proxyPort, '127.0.0.1', () => {
          socket.write(
            'POST /chat/completions HTTP/1.1\r\n' +
            'host: 127.0.0.1\r\n' +
            'content-type: application/json\r\n' +
            'content-length: 500\r\n\r\n' +
            '{"partia'
          );
          setTimeout(() => {
            socket.destroy();
            resolve();
          }, 100);
        });
      });
      await new Promise((r) => setTimeout(r, 300));

      const snap = h.metrics.snapshot();
      assert.strictEqual(snap.attempts, 1);
      assert.strictEqual(snap.abandoned, 1);
      assert.strictEqual(snap.completions + snap.failures, 0);
      // The partial request never reached upstream.
      assert.strictEqual(h.upstream.requests.length, 0);

      // The proxy is still alive and serving requests.
      h.upstream.setRoute('/chat/completions', {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      });
      const res = await proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      });
      assert.strictEqual(res.status, 200);
    } finally {
      await h.stop();
    }
  });
});
