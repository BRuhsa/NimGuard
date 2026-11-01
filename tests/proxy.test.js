import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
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
async function startHarness({ targetRpm = 60, maxInFlight = 2, maxRetries = 2, basePath = '', maxQueued = 10, windowMs, assumedRpmCeiling = 120 } = {}) {
  const upstream = createMockUpstream();
  await upstream.listen(0);
  const upstreamPort = upstream.server.address().port;

  const config = {
    apiKey: 'test-proxy-key-123',
    baseUrl: `http://127.0.0.1:${upstreamPort}${basePath}`,
    listenHost: '127.0.0.1',
    listenPort: 0,
    targetRpm,
    assumedRpmCeiling,
    safetyMargin: 0.25,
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
  const scheduler = new Scheduler({
    targetRpm: config.targetRpm,
    maxInFlight: config.maxInFlight,
    maxQueued: config.maxQueued,
    windowMs, // undefined → Scheduler's 60000 ms default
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

  test('gateway contract: one well-formed Bearer, all other client headers intact', async () => {
    const h = await startHarness({ targetRpm: 1000 });
    try {
      h.upstream.setRoute('/chat/completions', {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      });

      // The observed misconfiguration vector: the proxy URL pasted into the
      // client's API-key field. NVIDIA's gateway parses that bearer as a JWT
      // and fails with "Invalid unsecured/JWS/JWE header: Invalid JSON
      // object". Whether the client sends a URL, a JWT, or a plain string,
      // the gateway must only ever see exactly one well-formed header:
      // Bearer <proxy key> — plus every other Opencode header untouched.
      const res = await proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer http://127.0.0.1:8765/v1',
          accept: 'application/json',
          'user-agent': 'opencode/1.0',
          'x-stainless-lang': 'js',
          'x-stainless-retry-count': '0',
        },
        body: JSON.stringify({ model: 'test', messages: [{ role: 'user', content: 'hi' }] }),
      });

      assert.strictEqual(res.status, 200);
      const seen = h.upstream.requests[0].headers;
      // Exactly one authorization value, carrying the proxy's own key —
      // no "Bearer Bearer ...", no client token, no URL.
      assert.strictEqual(seen.authorization, 'Bearer test-proxy-key-123');
      // Standard OpenAI/NIM client headers pass through unmodified.
      assert.strictEqual(seen['content-type'], 'application/json');
      assert.strictEqual(seen.accept, 'application/json');
      assert.strictEqual(seen['user-agent'], 'opencode/1.0');
      assert.strictEqual(seen['x-stainless-lang'], 'js');
      assert.strictEqual(seen['x-stainless-retry-count'], '0');
      // Payload arrives byte-for-byte intact.
      const payload = JSON.parse(h.upstream.requests[0].body);
      assert.strictEqual(payload.model, 'test');
      assert.strictEqual(payload.messages[0].content, 'hi');
    } finally {
      await h.stop();
    }
  });

  test('every retry attempt spends a rate-budget token', async () => {
    const h = await startHarness({ targetRpm: 1000, maxRetries: 3 });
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

      // Initial attempt + 3 retries. Retry-After: 0 must not become an
      // unpaced burst: each attempt consumed exactly one rolling-window
      // token (retries used to be invisible to the limiter, so a 429 storm
      // could push real upstream traffic past the RPM ceiling).
      assert.strictEqual(res.status, 429);
      assert.strictEqual(h.upstream.requests.length, 4);
      assert.strictEqual(h.scheduler.timestamps.length, 4);
      assert.strictEqual(h.metrics.snapshot().retries, 3);
    } finally {
      await h.stop();
    }
  });

  test('a >40 RPM burst is queued and paced under the rolling-window budget', async () => {
    // Same scheduler math as the production 40 RPM config (budget =
    // round(targetRpm * windowMs / 60000)), with a 1-second window so a
    // 40-token budget plays out in seconds instead of minutes: 60
    // concurrent requests must never place more than 40 dispatches in any
    // one window, and every queued request must arrive with its own
    // headers and payload intact.
    const windowMs = 1000;
    const budget = 40;
    const targetRpm = Math.round((budget * 60000) / windowMs); // 2400 ≡ 40 RPM at this window
    const h = await startHarness({
      targetRpm,
      windowMs,
      // Keep the adaptive ceiling above the scaled target so it does not
      // clamp the paced rate (production config validation guarantees the
      // same relationship via TARGET_RPM <= effective ceiling).
      assumedRpmCeiling: targetRpm + 600,
      maxInFlight: 2,
      maxQueued: 100,
      maxRetries: 0,
    });
    try {
      // Record exact proxy-side dispatch times (takeSlot + retries both go
      // through _recordDispatch), in call order.
      const dispatchTimes = [];
      const recordDispatch = h.scheduler._recordDispatch.bind(h.scheduler);
      h.scheduler._recordDispatch = () => {
        dispatchTimes.push(Date.now());
        recordDispatch();
      };

      h.upstream.setRoute('/chat/completions', {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      });

      const burst = Array.from({ length: 60 }, (_, i) =>
        proxyFetch(h.proxyPort, '/chat/completions', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer client-token-must-not-pass-through',
          },
          body: JSON.stringify({
            model: 'test',
            seq: i,
            messages: [{ role: 'user', content: `msg-${i}` }],
          }),
        })
      );
      const results = await Promise.all(burst);

      // Everything queued and served — none rejected, none corrupted.
      assert.strictEqual(results.filter((r) => r.status === 200).length, 60);
      assert.strictEqual(h.upstream.requests.length, 60);

      // Every request carried the proxy's key and its own intact payload.
      const seqs = [];
      for (const seen of h.upstream.requests) {
        assert.strictEqual(seen.headers.authorization, 'Bearer test-proxy-key-123');
        assert.strictEqual(seen.headers['content-type'], 'application/json');
        const payload = JSON.parse(seen.body);
        assert.strictEqual(payload.model, 'test');
        seqs.push(payload.seq);
      }
      seqs.sort((a, b) => a - b);
      assert.deepStrictEqual(seqs, Array.from({ length: 60 }, (_, i) => i));

      // No window ever held more than `budget` dispatches: any 40
      // consecutive dispatches must span at least one full window.
      assert.strictEqual(dispatchTimes.length, 60);
      for (let i = 0; i + budget < dispatchTimes.length; i++) {
        const span = dispatchTimes[i + budget] - dispatchTimes[i];
        assert.ok(
          span >= windowMs,
          `dispatches ${i}..${i + budget} spanned only ${span}ms (< ${windowMs}ms window)`
        );
      }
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

  test('forwards GET requests without a body (model listing)', async () => {
    const h = await startHarness({ targetRpm: 1000 });
    try {
      h.upstream.setRoute('/models', {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ object: 'list', data: [{ id: 'test-model' }] }),
      });

      const res = await proxyFetch(h.proxyPort, '/models');

      assert.strictEqual(res.status, 200);
      assert.strictEqual(JSON.parse(res.body).data[0].id, 'test-model');
      assert.strictEqual(h.upstream.requests.length, 1);
      // Node's fetch rejects a body on GET/HEAD, so none may be forwarded.
      assert.strictEqual(h.upstream.requests[0].body, '');
    } finally {
      await h.stop();
    }
  });

  test('client base URL ending in /v1 is not duplicated upstream', async () => {
    const h = await startHarness({ targetRpm: 1000, basePath: '/v1' });
    try {
      h.upstream.setRoute('/v1/chat/completions', {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      });

      const res = await proxyFetch(h.proxyPort, '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ stream: false }),
      });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(h.upstream.requests.length, 1);
      // Clients often configure .../v1 as their base URL; it must not become
      // /v1/v1/chat/completions upstream.
      assert.strictEqual(h.upstream.requests[0].url, '/v1/chat/completions');
    } finally {
      await h.stop();
    }
  });

  test('decoded upstream body is forwarded without stale encoding headers', async () => {
    const h = await startHarness({ targetRpm: 1000 });
    try {
      const payload = JSON.stringify({ ok: true, data: 'x'.repeat(500) });
      const gzipped = zlib.gzipSync(Buffer.from(payload));
      h.upstream.setRoute('/chat/completions', {
        statusCode: 200,
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-length': String(gzipped.length),
        },
        body: gzipped,
      });

      const res = await proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ stream: false }),
      });

      // fetch already decoded the body, so forwarding the upstream encoding and
      // compressed length would corrupt or truncate it for the client.
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body, payload);
      assert.strictEqual(res.headers.get('content-encoding'), null);
      assert.strictEqual(res.headers.get('content-length'), null);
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

  test('counts an HTTP 429 even when retries are disabled', async () => {
    const h = await startHarness({ targetRpm: 1000, maxRetries: 0 });
    try {
      h.upstream.setRoute('/chat/completions', {
        statusCode: 429,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'rate limited' }),
      });

      const res = await proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ stream: false }),
      });

      // The counter used to sit inside the retry branch, so with no retry
      // budget a real 429 was never counted.
      assert.strictEqual(res.status, 429);
      assert.strictEqual(h.metrics.snapshot().status429, 1);
      assert.strictEqual(h.metrics.snapshot().retries, 0);
      assert.strictEqual(h.upstream.requests.length, 1);
    } finally {
      await h.stop();
    }
  });

  test('does not count non-429 retryable statuses as 429s', async () => {
    const h = await startHarness({ targetRpm: 1000, maxRetries: 1 });
    try {
      h.upstream.setRoute('/chat/completions', {
        statusCode: 500,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'server error' }),
      });

      const res = await proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ stream: false }),
      });

      // A 500 is retryable, but it is not an HTTP 429.
      assert.strictEqual(res.status, 500);
      assert.strictEqual(h.upstream.requests.length, 2);
      assert.strictEqual(h.metrics.snapshot().retries, 1);
      assert.strictEqual(h.metrics.snapshot().status429, 0);
    } finally {
      await h.stop();
    }
  });

  test('browser noise paths are answered locally and never reach upstream', async () => {
    const h = await startHarness({ targetRpm: 1000 });
    try {
      const root = await proxyFetch(h.proxyPort, '/');
      const icon = await proxyFetch(h.proxyPort, '/favicon.ico');

      // Upstream 404s both, but forwarding them costs a dispatch slot, a
      // rate-budget token, and a round trip (browsers fetch the favicon for
      // every open status tab).
      assert.strictEqual(root.status, 404);
      assert.strictEqual(icon.status, 404);
      assert.strictEqual(h.upstream.requests.length, 0);
      // Our own 404s must be parseable by an SDK: error is an envelope,
      // not a bare string.
      const parsed = JSON.parse(root.body);
      assert.strictEqual(typeof parsed.error.message, 'string');
      assert.strictEqual(parsed.error.code, 'not_found');
    } finally {
      await h.stop();
    }
  });

  test('paths that address only the version prefix are answered locally', async () => {
    const h = await startHarness({ targetRpm: 1000, basePath: '/v1' });
    try {
      // A client pasting the bare endpoint into a browser, or configuring it
      // as a full request URL, sends GET/POST /v1. Upstream 404s these anyway,
      // at the cost of a slot, a rate-budget token, and a round trip.
      const get = await proxyFetch(h.proxyPort, '/v1');
      const post = await proxyFetch(h.proxyPort, '/v1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ stream: false }),
      });
      const trailing = await proxyFetch(h.proxyPort, '/v1/');

      for (const res of [get, post, trailing]) {
        assert.strictEqual(res.status, 404);
        assert.ok(res.headers.get('content-type').includes('application/json'));
        const body = JSON.parse(res.body);
        assert.strictEqual(typeof body.error.message, 'string');
        assert.strictEqual(body.error.code, 'not_found');
        assert.ok(body.error.message.includes('/v1/chat/completions'));
      }
      assert.strictEqual(h.upstream.requests.length, 0);

      // Real API paths under the same prefix still pass through.
      h.upstream.setRoute('/v1/models', {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ object: 'list', data: [] }),
      });
      const models = await proxyFetch(h.proxyPort, '/v1/models');
      assert.strictEqual(models.status, 200);
      assert.strictEqual(h.upstream.requests.length, 1);
    } finally {
      await h.stop();
    }
  });

  test('upstream text/plain error bodies are wrapped in an OpenAI envelope', async () => {
    const h = await startHarness({ targetRpm: 1000 });
    try {
      h.upstream.setRoute('/models', {
        statusCode: 404,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'x-upstream-id': 'abc-123',
        },
        body: '404 page not found\n',
      });

      const res = await proxyFetch(h.proxyPort, '/models');

      // Observed from NIM: a Go-style plain-text 404. OpenAI SDKs either
      // fail to parse it or surface it with no error.message.
      assert.strictEqual(res.status, 404);
      assert.strictEqual(res.headers.get('content-type'), 'application/json');
      const body = JSON.parse(res.body);
      assert.strictEqual(body.error.message, '404 page not found');
      assert.strictEqual(body.error.type, 'upstream_error');
      assert.strictEqual(body.error.code, 'upstream_404');
      // Upstream diagnostics are still forwarded alongside the envelope.
      assert.strictEqual(res.headers.get('x-upstream-id'), 'abc-123');
      assert.strictEqual(h.upstream.requests.length, 1);
    } finally {
      await h.stop();
    }
  });

  test('upstream JSON errors mislabeled as text/plain get their content-type corrected', async () => {
    const h = await startHarness({ targetRpm: 1000 });
    try {
      const payload = JSON.stringify({
        error: {
          message: 'model field is required',
          type: 'invalid_request_error',
          param: null,
          code: 'missing_required_field',
        },
      });
      h.upstream.setRoute('/chat/completions', {
        statusCode: 400,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: payload,
      });

      const res = await proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [] }),
      });

      // Observed from NIM: valid JSON served as text/plain, which some
      // clients refuse to parse. The bytes stay; only the label changes.
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.headers.get('content-type'), 'application/json');
      assert.strictEqual(JSON.parse(res.body).error.message, 'model field is required');
    } finally {
      await h.stop();
    }
  });

  test('upstream problem+json errors are re-wrapped with an error.message', async () => {
    const h = await startHarness({ targetRpm: 1000 });
    try {
      // Observed from NIM: account/model problems come back as RFC 7807
      // problem+json — valid JSON, but with no `error` object, so OpenAI
      // SDKs surface an empty message.
      h.upstream.setRoute('/chat/completions', {
        statusCode: 404,
        headers: { 'content-type': 'application/problem+json' },
        body: JSON.stringify({
          status: 404,
          title: 'Not Found',
          detail: "Function 'abc': Not found for account 'acct-1'",
        }),
      });

      const res = await proxyFetch(h.proxyPort, '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [] }),
      });

      assert.strictEqual(res.status, 404);
      assert.strictEqual(res.headers.get('content-type'), 'application/json');
      const body = JSON.parse(res.body);
      assert.strictEqual(body.error.message, "Function 'abc': Not found for account 'acct-1'");
      assert.strictEqual(body.error.type, 'upstream_error');
      assert.strictEqual(body.error.code, 'upstream_404');
    } finally {
      await h.stop();
    }
  });

  test('does not invent a content-type for a bodyless upstream response', async () => {
    const h = await startHarness({ targetRpm: 1000 });
    try {
      h.upstream.setRoute('/models', { statusCode: 405, headers: {}, body: undefined });

      const res = await proxyFetch(h.proxyPort, '/models');

      // Upstream sent no content-type and no body; stamping
      // application/json on it makes clients parse an empty body.
      assert.strictEqual(res.status, 405);
      assert.strictEqual(res.headers.get('content-type'), null);
      assert.strictEqual(res.body, '');
    } finally {
      await h.stop();
    }
  });

  test('a client that vanishes mid-request is counted as abandoned', async () => {
    const h = await startHarness({ targetRpm: 1000 });
    try {
      // Complete the headers, send part of the body, then destroy the socket.
      await new Promise((resolve) => {
        const socket = net.connect(h.proxyPort, '127.0.0.1', () => {
          socket.write(
            'POST /chat/completions HTTP/1.1\r\n' +
            'host: 127.0.0.1\r\n' +
            'content-type: application/json\r\n' +
            'content-length: 500\r\n\r\n' +
            '{"partial"'
          );
          setTimeout(() => {
            socket.destroy();
            resolve();
          }, 100);
        });
      });
      await new Promise((r) => setTimeout(r, 300));

      const snap = h.metrics.snapshot();
      // attempts must be reconcilable: completed + failed + abandoned.
      assert.strictEqual(snap.attempts, 1);
      assert.strictEqual(snap.abandoned, 1);
      assert.strictEqual(snap.completions + snap.failures, 0);
      // The half-sent request never reaches the upstream.
      assert.strictEqual(h.upstream.requests.length, 0);
    } finally {
      await h.stop();
    }
  });

  test('a client that gives up while queued frees the slot for live requests', async () => {
    const h = await startHarness({ targetRpm: 1000, maxInFlight: 1, maxQueued: 1 });
    try {
      h.upstream.setRoute('/chat/completions', {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
        delayMs: 800,
      });
      const post = (signal) =>
        proxyFetch(h.proxyPort, '/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ stream: false }),
          signal,
        });

      // One request occupies the single slot; the next queues.
      const slow = post();
      await new Promise((r) => setTimeout(r, 150));
      const ac = new AbortController();
      const queued = post(ac.signal).catch((err) => err.name);
      await new Promise((r) => setTimeout(r, 150));
      assert.strictEqual(h.scheduler.queueDepth, 1);

      // Its client gives up (Esc / timeout / reload).
      ac.abort();
      assert.strictEqual(await queued, 'AbortError');
      await new Promise((r) => setTimeout(r, 100));
      assert.strictEqual(h.scheduler.queueDepth, 0);
      assert.strictEqual(h.scheduler.stats.cancelled, 1);

      // Without cancellation this arrived at a queue still holding the dead
      // entry and was rejected with 503 "queue is full".
      const live = await post();
      assert.strictEqual(live.status, 200);
      assert.strictEqual((await slow).status, 200);
      assert.strictEqual(h.upstream.requests.length, 2);
    } finally {
      await h.stop();
    }
  });
});
