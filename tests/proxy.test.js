import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import http from 'node:http';
import { createMockUpstream } from './mock-upstream.js';
import { Scheduler } from '../src/scheduler.js';
import { AdaptiveRateController } from '../src/adaptive.js';
import { UpstreamClient } from '../src/upstream.js';
import { Metrics } from '../src/metrics.js';
import * as retry from '../src/retry.js';
import { createProxy } from '../src/proxy.js';
import { child } from '../src/logger.js';

const logger = child({ component: 'test' });

/**
 * Build and start a proxy + mock upstream pair.
 * @returns {object} { proxyServer, upstreamServer, upstreamPort, proxyPort, upstream, stop }
 */
async function startHarness({ targetRpm = 60, maxInFlight = 2, maxRetries = 2 } = {}) {
  const upstream = createMockUpstream();
  await upstream.listen(0);
  const upstreamPort = upstream.server.address().port;

  const config = {
    apiKey: 'test-proxy-key-123',
    baseUrl: `http://127.0.0.1:${upstreamPort}`,
    listenHost: '127.0.0.1',
    listenPort: 0,
    targetRpm,
    assumedRpmCeiling: 120,
    safetyMargin: 0.25,
    maxInFlight,
    maxQueued: 10,
    maxRetries,
    baseBackoffMs: 100,
    maxBackoffMs: 5000,
    requestTimeoutMs: 10000,
    logLevel: 'error',
    persistenceEnabled: false,
    persistencePath: './nimvidia-limiter-state.json',
  };

  const metrics = new Metrics();
  const scheduler = new Scheduler({
    targetRpm: config.targetRpm,
    maxInFlight: config.maxInFlight,
    maxQueued: config.maxQueued,
  });
  const adaptive = new AdaptiveRateController({
    targetRpm: config.targetRpm,
    maxRpm: config.assumedRpmCeiling,
  });
  const upClient = new UpstreamClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    requestTimeoutMs: config.requestTimeoutMs,
  });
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

describe('proxy', () => {
  test('forwards a valid request to upstream and returns response', async () => {
    const h = await startHarness();
    try {
      h.upstream.setRoute('/chat/completions', {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'cmpl-1', choices: [] }),
      });

      const res = await proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer client-should-not-see-this',
          'x-client-header': 'yes',
        },
        body: JSON.stringify({ model: 'test', messages: [], stream: false }),
      });

      assert.strictEqual(res.status, 200);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.id, 'cmpl-1');

      // Upstream received the proxy's API key, not the client's
      assert.strictEqual(h.upstream.requests.length, 1);
      assert.ok(h.upstream.requests[0].headers.authorization.startsWith('Bearer test-proxy-key-123'));
      assert.ok(!h.upstream.requests[0].headers.authorization.includes('client-should-not-see-this'));
    } finally {
      await h.stop();
    }
  });

  test('streams response chunks back to client', async () => {
    const h = await startHarness();
    try {
      h.upstream.setRoute('/chat/completions', {
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        stream: true,
      });
      h.upstream.setStreamChunks(['data: {"chunk":1}\n\n', 'data: {"chunk":2}\n\n', 'data: {"chunk":3}\n\n']);

      const res = await proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
        body: JSON.stringify({ model: 'test', stream: true }),
      });

      assert.strictEqual(res.status, 200);
      const chunks = res.body.split('\n').filter((c) => c.startsWith('data:'));
      assert.strictEqual(chunks.length, 3);
      assert.strictEqual(h.upstream.requests.length, 1);
    } finally {
      await h.stop();
    }
  });

  test('HTTP 429 triggers retry and eventual success', async () => {
    const h = await startHarness({ targetRpm: 1000 });
    try {
      h.upstream.setRoute('/chat/completions', ({ requests }) => {
        const callCount = requests.filter((r) => r.url === '/chat/completions').length;
        if (callCount === 1) {
          return {
            statusCode: 429,
            headers: { 'retry-after': '0' },
            body: JSON.stringify({ error: 'rate limited' }),
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ok: true }),
        };
      });

      const res = await proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
        body: JSON.stringify({ stream: false }),
      });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(h.upstream.requests.length, 2);
      assert.strictEqual(h.metrics.status429, 1);
      assert.ok(h.metrics.retries >= 1);
    } finally {
      await h.stop();
    }
  });

  test('non-retryable error is not retried', async () => {
    const h = await startHarness({ targetRpm: 1000, maxRetries: 3 });
    try {
      h.upstream.setRoute('/chat/completions', {
        statusCode: 400,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'bad request' }),
      });

      const res = await proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
        body: JSON.stringify({ stream: false }),
      });

      assert.strictEqual(res.status, 400);
      assert.strictEqual(h.upstream.requests.length, 1); // not retried
    } finally {
      await h.stop();
    }
  });

  test('max retries is bounded', async () => {
    const h = await startHarness({ targetRpm: 1000, maxRetries: 2 });
    try {
      h.upstream.setRoute('/chat/completions', {
        statusCode: 429,
        headers: { 'retry-after': '0' },
        body: JSON.stringify({ error: 'rate limited' }),
      });

      const res = await proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
        body: JSON.stringify({ stream: false }),
      });

      // Exhausted retries; returns the last 429
      assert.strictEqual(res.status, 429);
      // Initial attempt + maxRetries retries = 3 total
      assert.strictEqual(h.upstream.requests.length, 3);
    } finally {
      await h.stop();
    }
  });

  test('concurrency ceiling is respected under burst', async () => {
    const h = await startHarness({ targetRpm: 1000, maxInFlight: 2 });
    try {
      let maxInFlight = 0;
      let inFlight = 0;

      h.upstream.setRoute('/chat/completions', async ({ requests }) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // Hold the connection open briefly to simulate slow upstream
        await new Promise((r) => setTimeout(r, 100));
        inFlight--;
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ok: true }),
        };
      });

      // Fire 6 requests concurrently
      const promises = Array.from({ length: 6 }, () =>
        proxyFetch(h.proxyPort, '/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
          body: JSON.stringify({ stream: false }),
        })
      );
      await Promise.all(promises);

      assert.ok(maxInFlight <= 2, `max in-flight was ${maxInFlight}, expected <= 2`);
      assert.strictEqual(h.upstream.requests.length, 6);
    } finally {
      await h.stop();
    }
  });

  test('status endpoint returns observability data', async () => {
    const h = await startHarness({ targetRpm: 1000 });
    try {
      const res = await fetch(`http://127.0.0.1:${h.proxyPort}/_/status`);
      assert.strictEqual(res.status, 200);
      const json = await res.json();
      assert.ok(json.ok);
      assert.ok(json.scheduler);
      assert.ok(json.adaptive);
      assert.ok(json.metrics);
      assert.ok(json.config);
      assert.strictEqual(json.config.targetRpm, 1000);
    } finally {
      await h.stop();
    }
  });

  test('client disconnection does not crash the proxy', async () => {
    const h = await startHarness({ targetRpm: 1000 });
    try {
      h.upstream.setRoute('/chat/completions', {
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        stream: true,
      });
      h.upstream.setStreamChunks(['data: {"chunk":1}\n\n']);

      const controller = new AbortController();
      const promise = proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
        body: JSON.stringify({ stream: true }),
        signal: controller.signal,
      });

      // Abort almost immediately
      setTimeout(() => controller.abort(), 10);
      await assert.rejects(promise, (err) => err.name === 'AbortError');

      // Proxy should still be alive
      h.upstream.setRoute('/chat/completions', {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      });
      const res = await proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
        body: JSON.stringify({ stream: false }),
      });
      assert.strictEqual(res.status, 200);
    } finally {
      await h.stop();
    }
  });
});
