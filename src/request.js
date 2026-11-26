/**
 * Request pipeline for proxied API calls.
 *
 * One proxied request is one {@link RequestRun}. The run owns the three
 * things a request can leak — its concurrency slot, its metrics outcome, and
 * its client-disconnect watcher — and settles each exactly once, so the
 * accounting holds no matter which path the request takes (success, upstream
 * error, exhausted retries, client gone before/during/after the response):
 *
 *   attempts = completions + failures + abandoned
 *   the scheduler slot is released exactly once, in finish(), which the
 *   handler calls from a finally — including when the pipeline throws
 *
 * Callers declare an outcome; they never release or record by hand.
 */
import { sendJson, pipeToClient, errorEnvelope, readBodyText } from './response.js';
import { heatmap } from './heatmap.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Default cap on the client request body the proxy buffers so it can be
// re-sent on retries. Override with the MAX_REQUEST_BODY_BYTES environment
// variable. A missing or non-positive value falls back to the default.
const DEFAULT_MAX_REQUEST_BODY_BYTES = 1024 * 1024; // 1 MiB

function maxRequestBodyBytes() {
  const n = Number.parseInt(process.env.MAX_REQUEST_BODY_BYTES ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_REQUEST_BODY_BYTES;
}

/**
 * Error raised when the client request body exceeds the configured limit.
 * Carries an HTTP status code so the pipeline can map it to a 413 response.
 */
class RequestBodyTooLargeError extends Error {
  constructor() {
    super('Request body too large');
    this.name = 'RequestBodyTooLargeError';
    this.statusCode = 413;
  }
}

/**
 * Exactly-once bookkeeping for one proxied request.
 */
class RequestRun {
  constructor({ req, res, method, path, startedAt, config, scheduler, adaptive, retry, upstream, metrics, log }) {
    this.req = req;
    this.res = res;
    this.method = method;
    this.path = path;
    this.config = config;
    this.scheduler = scheduler;
    this.adaptive = adaptive;
    this.retry = retry;
    this.upstream = upstream;
    this.metrics = metrics;
    this.log = log;

    this.startedAt = startedAt ?? Date.now();
    this.slot = null;
    this.attemptStarted = false;
    this.settled = false;
    this.released = false;
    this.clientGone = null;
    this.onClientClose = null;
    this.retries = 0;
  }

  /** Latency so far, measured from arrival (queue wait included). */
  get latencyMs() {
    return Date.now() - this.startedAt;
  }

  /** Whether the client is already gone. */
  get clientDisconnected() {
    return this.res.destroyed || this.res.writableEnded;
  }

  /**
   * Take a dispatch slot. If the client walks away while this request is
   * still queued, the scheduler drops the entry instead of holding a queue
   * slot (which would make live requests fail with 503 "queue full") and
   * burning a dispatch tick on a response nobody will read.
   * @returns {Promise<void>}
   */
  async acquire() {
    this.clientGone = new AbortController();
    this.onClientClose = () => this.clientGone.abort();
    this.res.once('close', this.onClientClose);
    try {
      this.slot = await this.scheduler.acquire(
        { method: this.method, path: this.path },
        { signal: this.clientGone.signal }
      );
    } finally {
      this.unwatchClient();
    }
  }

  /** Stop listening for client disconnect (idempotent). */
  unwatchClient() {
    if (this.onClientClose) {
      this.res.removeListener('close', this.onClientClose);
      this.onClientClose = null;
    }
  }

  /** Mark that this request consumed an attempt (records it once). */
  beginAttempt() {
    if (this.attemptStarted) return;
    this.attemptStarted = true;
    this.metrics.recordAttempt();
  }

  /**
   * Record the outcome of the attempt exactly once.
   * @param {'completed'|'failed'|'abandoned'} outcome
   * @returns {boolean} true if this call performed the settlement
   */
  settle(outcome) {
    if (this.settled) return false;
    this.settled = true;
    if (!this.attemptStarted) return true; // never attempted: nothing to settle

    if (outcome === 'completed') {
      this.metrics.recordCompletion(this.latencyMs);
      this.scheduler.recordOutcome(true);
      this.adaptive.onSuccess();
      this.adaptive.applyTo(this.scheduler);
    } else if (outcome === 'failed') {
      this.metrics.recordFailure(this.latencyMs);
      this.scheduler.recordOutcome(false);
    } else {
      this.metrics.recordAbandoned();
    }
    return true;
  }

  /**
   * Release the dispatch slot and the disconnect watcher, exactly once.
   * Called from the handler's finally, so no exit path — including an
   * unexpected throw — can leak a slot; an attempt that somehow never
   * settled is resolved here so the counters always reconcile.
   */
  finish() {
    if (this.released) return;
    this.released = true;
    this.unwatchClient();
    if (this.attemptStarted && !this.settled) this.settle('failed');

    const slot = this.slot;
    this.slot = null;
    if (slot) slot.release();
  }
}

/**
 * Handle one API request end to end.
 *
 * The lifecycle guard lives here rather than at each return site: the
 * pipeline declares outcomes, and slot release happens in exactly one place.
 * @param {object} ctx - dependencies (see RequestRun)
 * @returns {Promise<void>}
 */
export async function handleApiRequest(ctx) {
  const run = new RequestRun(ctx);
  try {
    await pipeline(run);
  } finally {
    run.finish();
  }
}

/**
 * schedule → buffer body → dispatch with retries → forward.
 * @param {RequestRun} run
 */
async function pipeline(run) {
  const { req, res, path, metrics, log } = run;

  // --- 1. Schedule: rate limiter + concurrency gate + bounded FIFO queue ---
  try {
    await run.acquire();
  } catch (err) {
    if (err.name === 'ClientGoneError') {
      log.info({ event: 'client_disconnected', path, phase: 'queued' });
      return;
    }
    if (err.name === 'QueueFullError') {
      metrics.recordQueueRejection();
      log.warn({ event: 'queue_full', path });
      // The header must be set before the response is written.
      res.setHeader('Retry-After', '5');
      sendJson(res, 503, {
        ...errorEnvelope('Request queue is full; retry after 5 seconds.', {
          type: 'server_error',
          code: 'queue_full',
        }),
        retryAfter: 5,
      });
      return;
    }
    log.error({ event: 'acquire_failed', path, error: err.message });
    sendJson(res, 500, errorEnvelope(`Scheduler error: ${err.message}`, {
      type: 'server_error',
      code: 'scheduler_error',
    }));
    return;
  }
  run.beginAttempt();

  // --- 2. Buffer the client body so it can be re-sent on retries ---
  let requestBody;
  try {
    requestBody = await readRequestBody(req);
  } catch (err) {
    if (err instanceof RequestBodyTooLargeError || err.statusCode === 413) {
      log.warn({
        event: 'request_body_too_large',
        path,
        limit: maxRequestBodyBytes(),
      });
      if (!res.headersSent && !res.writableEnded) {
        sendJson(res, 413, {
          ...errorEnvelope('Request body too large.', { type: 'server_error', code: 'request_body_too_large' }),
        });
      }
      metrics.recordRequest({ path, method: run.method, status: 413, latencyMs: 0, retries: 0 });
      return;
    }
    log.warn({ event: 'client_body_error', path, error: err.message });
    run.settle('abandoned');
    metrics.recordRequest({ path, method: run.method, status: 0, latencyMs: run.latencyMs, retries: run.retries });
    return;
  }

  // readableAborted shows the client vanished before the body was complete;
  // res.destroyed shows it vanished before we produced a response.
  if (req.readableAborted || res.destroyed) {
    log.info({ event: 'client_disconnected', path, phase: 'request_body' });
    run.settle('abandoned');
    metrics.recordRequest({ path, method: run.method, status: 0, latencyMs: run.latencyMs, retries: run.retries });
    return;
  }

  // --- 3. Dispatch upstream, retrying per policy ---
  const dispatched = await dispatch(run, requestBody);
  if (dispatched.aborted) return; // already settled as abandoned inside dispatch

  const { response, error } = dispatched;

  // --- 4. Settle the attempt and report it ---
  if (!response) {
    // The upstream never produced a response (network error, timeout, or a
    // request the client code refused). Return a JSON error body: an empty
    // 502 leaves clients with nothing to report.
    run.settle('failed');
    metrics.recordRequest({ path, method: run.method, status: 0, latencyMs: run.latencyMs, retries: run.retries });
    log.warn({
      event: 'upstream_unavailable',
      path,
      latencyMs: run.latencyMs,
      error: error && error.message,
    });
    if (!res.destroyed) {
      sendJson(res, 502, {
        error: {
          message: error && error.message
            ? `Upstream request failed: ${error.message}`
            : 'Upstream request failed',
          type: 'upstream_error',
        },
      });
    }
    return;
  }

  const { statusCode, headers, body, cancel } = response;

  if (statusCode >= 400) {
    run.settle('failed');
    metrics.recordRequest({ path, method: run.method, status: statusCode, latencyMs: run.latencyMs, retries: run.retries });
    log.warn({
      event: 'upstream_error',
      path,
      statusCode,
      latencyMs: run.latencyMs,
    });
  } else {
    run.settle('completed');
    metrics.recordRequest({ path, method: run.method, status: statusCode, latencyMs: run.latencyMs, retries: run.retries });
    log.info({
      event: 'upstream_success',
      path,
      statusCode,
      latencyMs: run.latencyMs,
    });
  }

  // --- 5. Forward to the client (the slot stays held until the stream ends) ---
  // The client may have disconnected while we waited. Stop the upstream body
  // instead of writing to a dead socket.
  if (run.clientDisconnected) {
    try { if (body?.cancel) await body.cancel(); } catch (_) {}
    log.info({ event: 'client_disconnected', path, phase: 'response' });
    return;
  }

  // Upstream error bodies arrive in shapes OpenAI clients cannot read:
  // Go-style text/plain ("404 page not found"), JSON mislabeled as
  // text/plain, and RFC 7807 problem+json (no error.message) — all three
  // observed from NIM. Normalize error responses here. Success bodies
  // stream through untouched below.
  if (statusCode >= 400 && !/event-stream/i.test(String(headers['content-type'] || ''))) {
    await forwardNormalizedError(run, response);
    return;
  }

  // Upstream headers are forwarded as they arrive (already filtered there).
  // Do not invent a content-type: upstream has been observed answering 405
  // with no content-type and a zero-byte body, and stamping application/json
  // on it makes clients parse an empty body. Our own error responses set it
  // in sendJson().
  res.writeHead(statusCode, { ...headers });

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
  }
}

/**
 * Forward an upstream error response with a body an OpenAI client can parse.
 *
 * Buffer the (small) error body, then:
 *   - empty          → forward as-is; never invent a body or content-type
 *                      (upstream answers 405 with no content-type and zero
 *                      bytes, and stamping JSON on it makes clients parse an
 *                      empty body)
 *   - OpenAI-shaped  → forward the original bytes, correcting only a wrong
 *     JSON             content-type (NIM serves some JSON errors as
 *                      text/plain)
 *   - other JSON     → re-wrap with an error.message extracted from it
 *                      (NIM serves RFC 7807 problem+json for account/model
 *                      problems: {"status","title","detail"})
 *   - anything else  → wrap the text in an envelope, because Go's
 *                      "404 page not found" leaves SDKs with no
 *                      error.message to surface
 *
 * @param {RequestRun} run
 * @param {{ statusCode: number, headers: object, body: object|null, cancel?: Function }} response
 */
async function forwardNormalizedError(run, { statusCode, headers, body, cancel }) {
  const { res, path, log } = run;

  let text = '';
  try {
    text = body ? await readBodyText(body) : '';
  } catch (err) {
    // Unreadable body: abort the upstream fetch and forward what we have.
    try { if (cancel) await cancel(); } catch (_) {}
  }

  // The client may have left while the body was being buffered.
  if (run.clientDisconnected) {
    log.info({ event: 'client_disconnected', path, phase: 'response' });
    return;
  }

  if (text.length === 0) {
    res.writeHead(statusCode, { ...headers });
    res.end();
    return;
  }

  const sendEnvelope = (message) => {
    const payload = JSON.stringify(
      errorEnvelope(message, { type: 'upstream_error', code: `upstream_${statusCode}` })
    );
    res.writeHead(statusCode, {
      ...headers,
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(payload)),
    });
    res.end(payload);
  };

  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.error !== undefined) {
        // Already an OpenAI-shaped error; forward the bytes unchanged and
        // only correct a wrong content-type label.
        res.writeHead(statusCode, { ...headers, 'content-type': 'application/json' });
        res.end(text);
        return;
      }
      // JSON but not OpenAI-shaped: re-wrap, keeping the substance of the
      // upstream message so the user can still see what failed.
      const message =
        (typeof parsed.detail === 'string' && parsed.detail) ||
        (typeof parsed.title === 'string' && parsed.title) ||
        (typeof parsed.message === 'string' && parsed.message) ||
        trimmed;
      sendEnvelope(message);
      return;
    } catch (_) {
      // Not JSON after all; fall through to the text envelope.
    }
  }

  sendEnvelope(trimmed);
}

/**
 * Send the request upstream, retrying per policy (bounded attempts, backoff
 * with jitter, provider-indicated cooldowns, adaptive throttling).
 *
 * Returns `{ response }` when there is a response to forward, `{ error }`
 * when no response was produced, or `{ aborted: true }` when the client left
 * mid-flight (the run has already been settled as abandoned).
 * @param {RequestRun} run
 * @param {Buffer} requestBody
 */
async function dispatch(run, requestBody) {
  const { req, res, path, method, config, upstream, retry, scheduler, adaptive, metrics, log } = run;

  let attempt = 0;
  let error = null;

  while (true) {
    // The client may have vanished while a backoff sleep ran; retrying now
    // would spend rate budget on a response nobody will ever read.
    if (run.clientDisconnected) {
      log.info({ event: 'client_disconnected', path, phase: 'retry' });
      run.settle('abandoned');
      run.retries = attempt;
      return { aborted: true };
    }

    try {
      // Count this upstream attempt (first try or retry) in the live activity
      // heatmap. Recording here — not at arrival — keeps the graph aligned
      // with actual upstream dispatches, so queued/abandoned requests that
      // never leave the proxy do not inflate it.
      heatmap.record();
      const upstreamResponse = await upstream.request({
        method,
        path,
        headers: req.headers,
        body: requestBody,
      });

      error = null;

      // Count real HTTP 429s as they arrive, independent of the retry
      // budget: gating this on the retry budget meant a 429 arriving after
      // it was exhausted (or with MAX_RETRIES=0) was never counted, while
      // other retryable statuses (500/502/503/504/408) were counted as 429s.
      if (upstreamResponse.statusCode === 429) metrics.record429();

      // Decide whether to retry before committing to sending the response.
      const retryableStatus = retry.isRetryableStatus(upstreamResponse.statusCode);
      if (!upstreamResponse.ok && retryableStatus && attempt < config.maxRetries) {
        const decision = retry.decideRetry({
          attempt,
          maxRetries: config.maxRetries,
          response: upstreamResponse,
          baseBackoffMs: config.baseBackoffMs,
          maxBackoffMs: config.maxBackoffMs,
        });

        if (!decision.retryable) {
          // Exhausted retries on a retryable status: apply the throttle so
          // adaptive control reacts to the final response, then forward it.
          adaptive.onThrottle();
          adaptive.applyTo(scheduler);
          run.retries = attempt;
          return { response: upstreamResponse };
        }

        // Discard this attempt's body only now that we know it will be
        // retried. Web ReadableStreams use cancel(), not destroy().
        try {
          if (upstreamResponse.body?.cancel) await upstreamResponse.body.cancel();
        } catch (_) {}

        // Count this as a retry only now that we know we will retry.
        metrics.recordRetry();
        attempt++;

        // Apply cooldown + adaptive backoff, then retry.
        scheduler.pause(decision.delayMs);
        adaptive.onThrottle();
        adaptive.applyTo(scheduler);
        log.info({
          event: 'retry_after_throttle',
          path,
          attempt,
          delayMs: decision.delayMs,
          reason: decision.reason,
          statusCode: upstreamResponse.statusCode,
        });

        await sleep(decision.delayMs);
        // A retry is a fresh upstream dispatch: wait until the rolling
        // window can spend another token, then spend it. Without this a
        // 429 storm with Retry-After: 0 re-issues attempts as fast as
        // backoff allows and bypasses the 40 RPM limiter entirely.
        await waitForRateSlot(scheduler);
        scheduler.consumeRateToken();
        continue;
      }

      // Non-retryable or success: forward this response. When retries are
      // exhausted on a retryable status (no further attempt will happen),
      // still apply the throttle so the adaptive rate drops even though no
      // retry will be issued.
      if (retryableStatus && attempt >= config.maxRetries) {
        adaptive.onThrottle();
        adaptive.applyTo(scheduler);
      }
      run.retries = attempt;
      return { response: upstreamResponse };
    } catch (err) {
      error = err;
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
        baseBackoffMs: config.baseBackoffMs,
        maxBackoffMs: config.maxBackoffMs,
      });

      if (!decision.retryable) {
        break; // no response: the caller reports the error
      }

      metrics.recordRetry();
      attempt++;
      scheduler.pause(decision.delayMs);
      adaptive.onThrottle();
      adaptive.applyTo(scheduler);
      log.warn({
        event: 'retry_after_error',
        path,
        attempt,
        delayMs: decision.delayMs,
        reason: decision.reason,
        code: err.code,
      });
      await sleep(decision.delayMs);
      // Network-error retries spend rate budget exactly like HTTP-429
      // retries; both paths must stay inside the rolling window.
      await waitForRateSlot(scheduler);
      scheduler.consumeRateToken();
    }
  }

  run.retries = attempt;
  return { error };
}

/**
 * Wait until the scheduler can spend another rate-budget token.
 *
 * The loop re-checks after each sleep because another request may take the
 * freed slot first; time always advances and retries are bounded
 * (MAX_RETRIES), so it terminates. The final check and the caller's
 * consumeRateToken() run back-to-back with no await between them, so no
 * other dispatch can interleave after the wait succeeds.
 * @param {import('./scheduler.js').Scheduler} scheduler
 */
async function waitForRateSlot(scheduler) {
  let waitMs = scheduler.msUntilNextSlot();
  while (waitMs > 0) {
    await sleep(waitMs);
    waitMs = scheduler.msUntilNextSlot();
  }
}

/**
 * Buffer the client request body so it can be re-sent on retries.
 * An IncomingMessage stream can only be read once.
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Buffer>}
 */
function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let received = 0;
    let limited = false;
    const limit = maxRequestBodyBytes();
    const onData = (chunk) => {
      if (limited) return; // already rejected: ignore the rest of the stream
      received += chunk.length;
      if (received > limit) {
        limited = true;
        // Reject immediately so the pipeline answers 413. Further chunks are
        // ignored via the `limited` flag; we deliberately do not destroy the
        // request so the 413 response can still be written to the client.
        reject(new RequestBodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    // Resolve on end or close: a complete body, or whatever was received
    // before the client disconnected mid-read (a partial body). The caller
    // checks req.readableAborted / res.destroyed to detect a departed client.
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('close', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
