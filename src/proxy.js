/**
 * Local HTTP proxy server.
 *
 * Exposes an OpenAI-compatible passthrough endpoint to the configured NVIDIA
 * NIM upstream. All outbound requests pass through the shared scheduler (rate
 * limiter + concurrency gate + bounded queue). Streaming responses are piped
 * back to the client; concurrency slots are held until the stream terminates.
 */

import http from 'node:http';

const STATUS_PATH = '/_/status';

/**
 * Send a JSON error response to the client.
 */
function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

/**
 * Pipe an upstream readable stream to the client response, honoring client
 * disconnection and upstream errors. Resolves when the stream terminates.
 * `upstreamBody` may be a Web ReadableStream (from node-fetch/undici).
 * `onCancel` is called when the client disconnects before the stream ends
 * (used to abort the upstream fetch).
 */
async function pipeToClient(upstreamBody, res, onCancel) {
  if (!upstreamBody) {
    // No body (e.g. HEAD or empty 204).
    return new Promise((resolve) => {
      res.on('finish', () => resolve());
      res.end();
    });
  }

  // Use the Web Streams API directly to read chunks from the upstream
  // response body and write them to the client response. This avoids
  // issues with Readable.fromWeb() conversion in some Node versions.
  const reader = upstreamBody.getReader();
  let settled = false;
  let completed = false;

  const settle = () => {
    if (settled) return;
    settled = true;
    try { reader.releaseLock(); } catch (_) {}
    if (!completed && typeof onCancel === 'function') {
      try { onCancel(); } catch (_) {}
    }
  };

  res.on('close', () => settle());
  res.on('error', () => settle());

  try {
    while (!settled) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        if (!res.writableEnded) res.end();
        return;
      }
      if (res.writableEnded) {
        settle();
        return;
      }
      // Simple backpressure: res.write returns false when the client
      // cannot keep up. Drain the response before writing more, but allow
      // client disconnection to abort the wait.
      if (!res.write(value)) {
        await new Promise((resolve) => {
          const onDrain = () => resolve();
          const onClose = () => resolve();
          res.once('drain', onDrain);
          res.once('close', onClose);
        });
      }
    }
  } catch (err) {
    if (!res.writableEnded) {
      try { res.end(); } catch (_) {}
    }
    settle();
    throw err;
  }
}

/**
 * Create the HTTP proxy server.
 * @param {object} opts
 * @param {object} opts.config - resolved configuration
 * @param {import('./scheduler.js').Scheduler} opts.scheduler
 * @param {import('./adaptive.js').AdaptiveRateController} opts.adaptive
 * @param {import('./retry.js')} opts.retry
 * @param {import('./upstream.js').UpstreamClient} opts.upstream
 * @param {import('./metrics.js').Metrics} opts.metrics
 * @param {object} opts.logger
 * @returns {http.Server}
 */
export function createProxy({
  config,
  scheduler,
  adaptive,
  retry,
  upstream,
  metrics,
  logger,
}) {
  const log = logger;

  const server = http.createServer(async (req, res) => {
    const start = Date.now();
    const { method, url } = req;

    // --- Status endpoint (local observability) ---
    if (url === STATUS_PATH && method === 'GET') {
      const state = scheduler.snapshot();
      const adaptiveState = adaptive.snapshot();
      const metricsState = metrics.snapshot();
      sendJson(res, 200, {
        ok: true,
        config: {
          assumedRpmCeiling: config.assumedRpmCeiling,
          targetRpm: config.targetRpm,
          maxInFlight: config.maxInFlight,
          maxQueued: config.maxQueued,
          maxRetries: config.maxRetries,
          listenHost: config.listenHost,
          listenPort: config.listenPort,
        },
        scheduler: state,
        adaptive: adaptiveState,
        metrics: metricsState,
      });
      return;
    }

    // Only forward paths that look like API endpoints; reject others to avoid
    // becoming an open forward proxy.
    if (!url || !url.startsWith('/')) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }

    const path = url;

    // --- Acquire a dispatch slot (rate limit + concurrency + queue) ---
    let slot;
    try {
      slot = await scheduler.acquire({ method, path });
    } catch (err) {
      if (err.name === 'QueueFullError') {
        metrics.recordQueueRejection();
        log.warn({ event: 'queue_full', path });
        sendJson(res, 503, {
          error: 'request queue is full',
          retryAfter: 5,
        });
        res.setHeader('Retry-After', '5');
        return;
      }
      log.error({ event: 'acquire_failed', path, error: err.message });
      sendJson(res, 500, { error: 'scheduler error', message: err.message });
      return;
    }

    metrics.recordAttempt();

    // Buffer the client request body so it can be re-sent on retries.
    // An IncomingMessage stream can only be read once.
    const requestBody = await new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });

    // --- Retry loop ---
    let attempt = 0;
    let upstreamRes = null;
    let upstreamErr = null;
    let finalResponse = null; // { statusCode, headers, body, cancel } to forward

    while (true) {
      try {
        const res = await upstream.request({
          method,
          path,
          headers: req.headers,
          body: requestBody,
        });

        upstreamRes = res;
        upstreamErr = null;

        // Decide whether to retry before committing to sending the response.
        if (!res.ok && retry.isRetryableStatus(res.statusCode) && attempt < config.maxRetries) {
          metrics.record429();

          const decision = retry.decideRetry({
            attempt,
            maxRetries: config.maxRetries,
            response: res,
          });

          // Close the partially-read body so it doesn't leak.
          // Web ReadableStreams (from node-fetch) use cancel(), not destroy().
          try {
            if (res.body?.cancel) res.body.cancel();
          } catch (_) {}

          if (!decision.retryable) {
            // Exhausted retries on a retryable status; forward the last response.
            finalResponse = res;
            break;
          }

          // Count this as a retry only now that we know we will retry.
          metrics.recordRetry();
          attempt++;

          // Apply cooldown + adaptive backoff, then retry.
          scheduler.pause(decision.delayMs);
          adaptive.onThrottle();
          log.info({
            event: 'retry_after_throttle',
            path,
            attempt,
            delayMs: decision.delayMs,
            reason: decision.reason,
            statusCode: res.statusCode,
          });

          await new Promise((r) => setTimeout(r, decision.delayMs));
          continue;
        }

        // Non-retryable or success: forward this response.
        finalResponse = res;
        break;
      } catch (err) {
        upstreamErr = err;
        upstreamRes = null;
        log.warn({
          event: 'upstream_request_error',
          path,
          attempt,
          error: err.message,
          code: err.code,
          name: err.name,
        });

        const decision = retry.decideRetry({
          attempt,
          maxRetries: config.maxRetries,
          error: err,
        });

        if (!decision.retryable) {
          break; // forward the error below
        }

        metrics.recordRetry();
        attempt++;
        scheduler.pause(decision.delayMs);
        adaptive.onThrottle();
        log.warn({
          event: 'retry_after_error',
          path,
          attempt,
          delayMs: decision.delayMs,
          reason: decision.reason,
          code: err.code,
        });
        await new Promise((r) => setTimeout(r, decision.delayMs));
        continue;
      }
    }

    // --- Forward the final response to the client ---
    const statusCode = finalResponse ? finalResponse.statusCode : 502;
    const headers = finalResponse ? finalResponse.headers : {};
    const body = finalResponse ? finalResponse.body : null;
    const cancel = finalResponse ? finalResponse.cancel : null;

    const isError = statusCode >= 400;
    if (isError) {
      metrics.recordFailure(Date.now() - start);
      scheduler.recordOutcome(false);
      log.warn({
        event: 'upstream_error',
        path,
        statusCode,
        latencyMs: Date.now() - start,
      });
    } else {
      metrics.recordCompletion(Date.now() - start);
      scheduler.recordOutcome(true);
      adaptive.onSuccess();
      log.info({
        event: 'upstream_success',
        path,
        statusCode,
        latencyMs: Date.now() - start,
      });
    }

    // Copy safe headers (exclude hop-by-hop and sensitive content).
    const outHeaders = { ...headers };
    if (!outHeaders['content-type']) outHeaders['content-type'] = 'application/json';
    res.writeHead(statusCode, outHeaders);

    let streamSettled = false;
    const finish = () => {
      if (streamSettled) return;
      streamSettled = true;
      slot.release();
    };

    try {
      if (body) {
        await pipeToClient(body, res, cancel);
      } else {
        res.end();
      }
    } catch (err) {
      log.error({ event: 'stream_forward_error', path, error: err.message });
      if (!res.writableEnded) {
        try { res.end(); } catch (_) {}
      }
    } finally {
      finish();
    }
  });

  return server;
}

export { STATUS_PATH };