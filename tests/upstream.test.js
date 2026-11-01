/**
 * Upstream client tests.
 */

import { test, describe } from 'node:test';
import { strict as assert } from 'node:assert';
import http from 'node:http';
import net from 'node:net';

import { UpstreamClient } from '../src/upstream.js';

describe('upstream client', () => {
  test('surfaces the transport error code through fetch wrapping', async () => {
    // Find a port nothing is listening on: bind, read the port, close.
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));

    const upstream = new UpstreamClient({
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: 'test-key',
      requestTimeoutMs: 5000,
    });

    await assert.rejects(
      upstream.request({ method: 'GET', path: '/models' }),
      (err) => {
        // Node's fetch throws `TypeError: fetch failed` with the coded error
        // on .cause. The retry policy decides from .code, so the client must
        // surface it — otherwise connection failures are never retried even
        // though the policy lists ECONNREFUSED as retryable.
        assert.strictEqual(err.code, 'ECONNREFUSED');
        return true;
      }
    );
  });

  test('a request to a live server still succeeds', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const upstream = new UpstreamClient({
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: 'test-key',
        requestTimeoutMs: 5000,
      });
      const res = await upstream.request({ method: 'GET', path: '/models' });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.headers['content-type'], 'application/json');
      // The body is a web ReadableStream (what pipeToClient reads via
      // getReader()); it must still be consumable here.
      const text = await new Response(res.body).text();
      assert.deepStrictEqual(JSON.parse(text), { ok: true });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
