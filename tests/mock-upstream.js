/**
 * Mock upstream server for testing.
 *
 * An HTTP server that can be programmed to return specific status codes,
 * headers, bodies, and delays. Supports streaming (SSE) responses and tracks
 * all received requests for assertions.
 */

import http from 'node:http';

export function createMockUpstream() {
  const requests = [];
  const routes = new Map(); // path -> handler or default response config
  let defaultConfig = { statusCode: 200, headers: {}, body: JSON.stringify({ ok: true }) };
  let streaming = false;
  let streamChunks = ['data: {"chunk":1}\n\n', 'data: {"chunk":2}\n\n'];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString();
      const path = req.url;
      requests.push({ method: req.method, url: path, headers: req.headers, body });

      let config;
      try {
        config = routes.get(path) || defaultConfig;

        // Support a handler function (sync or async) for dynamic responses.
        if (typeof config === 'function') {
          const result = config({ req, requests, body });
          config = result && typeof result.then === 'function' ? await result : result;
        }

        // Support body being a function (sync or async).
        if (config && typeof config.body === 'function') {
          const result = config.body();
          config.body = result && typeof result.then === 'function' ? await result : result;
        }
      } catch (err) {
        // A misbehaving route handler must not crash the mock server or
        // surface as an unhandled rejection that obscures the real failure.
        try {
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end(String(err && err.message ? err.message : err));
        } catch (_) {}
        return;
      }

      // Simulate upstream delay. The timer is unref'd so it cannot keep the
      // process alive, and cleared if the response closes before it fires.
      if (config.delayMs) {
        const timer = setTimeout(() => respond(res, config), config.delayMs);
        timer.unref?.();
        const clearTimer = () => clearTimeout(timer);
        res.once('close', clearTimer);
        res.once('finish', clearTimer);
        return;
      }
      respond(res, config);
    });
  });

  function respond(res, config) {
    // The client may have disconnected before a delayed response fires.
    if (res.writableEnded || res.destroyed) return;
    try {
      res.writeHead(config.statusCode, config.headers || {});
    } catch (_) {
      return;
    }
    if (config.stream) {
      // Streaming SSE-like response.
      let i = 0;
      let iv;
      const stop = () => clearInterval(iv);
      res.once('close', stop);
      res.once('finish', stop);
      iv = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(iv);
          return;
        }
        if (i >= streamChunks.length) {
          clearInterval(iv);
          res.removeListener('close', stop);
          res.removeListener('finish', stop);
          try { res.end(); } catch (_) {}
          return;
        }
        try { res.write(streamChunks[i++]); } catch (_) {
          clearInterval(iv);
          res.removeListener('close', stop);
          res.removeListener('finish', stop);
        }
      }, 20);
    } else if (config.body !== undefined) {
      try { res.end(config.body); } catch (_) {}
    } else {
      try { res.end(); } catch (_) {}
    }
  }

  return {
    server,
    requests,
    setDefault(config) {
      defaultConfig = config;
      return this;
    },
    setRoute(path, config) {
      routes.set(path, config);
      return this;
    },
    clearRoutes() {
      routes.clear();
      requests.length = 0;
      return this;
    },
    setStreamChunks(chunks) {
      streamChunks = chunks;
      return this;
    },
    enableStreaming() {
      streaming = true;
      return this;
    },
    async listen(port) {
      return new Promise((resolve) => this.server.listen(port, resolve));
    },
    async close() {
      return new Promise((resolve) => this.server.close(resolve));
    },
  };
}

export default { createMockUpstream };
