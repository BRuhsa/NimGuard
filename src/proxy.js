/**
 * Local HTTP proxy server — the HTTP surface only.
 *
 * Routes each connection: the local status endpoint, obvious local answers
 * (malformed URLs, browser noise, paths that address only the version
 * prefix), and everything else to the request pipeline in request.js, which
 * owns scheduling, retries, forwarding, and exactly-once per-request
 * bookkeeping. Response primitives live in response.js.
 *
 * Exposes an OpenAI-compatible passthrough endpoint to the configured NVIDIA
 * NIM upstream; streaming responses are relayed back to the client and
 * concurrency slots are held until the stream terminates.
 */

import http from 'node:http';
import { sendJson, errorEnvelope } from './response.js';
import { stripBasePath } from './upstream.js';
import { handleApiRequest } from './request.js';

const STATUS_PATH = '/_/status';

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

  const server = http.createServer((req, res) => {
    // Latency is measured from arrival, so queue wait is included.
    const receivedAt = Date.now();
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
          safetyMargin: config.safetyMargin,
          effectiveRpmCeiling: config.effectiveRpmCeiling,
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
      sendJson(res, 404, errorEnvelope('Malformed request URL.', {
        type: 'invalid_request_error',
        code: 'not_found',
      }));
      return;
    }

    const path = url;

    // Browser noise: opening the status URL in a browser also fetches these.
    // Upstream 404s them too, so answer locally instead of spending a dispatch
    // slot, a rate-budget token, and a round trip on them.
    if (path === '/' || path === '/favicon.ico') {
      sendJson(res, 404, errorEnvelope(`No resource at ${path}.`, {
        type: 'invalid_request_error',
        code: 'not_found',
      }));
      return;
    }

    // A path that addresses only the base URL's version segment (/v1 or
    // /v1/) maps to the upstream root, which is never a resource on an
    // OpenAI-compatible server. Clients reach it by pasting the bare
    // endpoint into a browser or configuring it as a full request URL
    // (observed: GET/POST /v1 burned a slot, a rate-budget token, and a
    // round trip, then came back as upstream text/plain "404 page
    // not found"). Answer locally in the shape an SDK can parse — and log
    // it: unlike browser noise, a real client asked for something that
    // does not exist.
    const pathname = path.split('?')[0];
    const resource = stripBasePath(pathname, upstream.basePathSegment);
    if (resource === '' || resource === '/') {
      log.info({ event: 'local_not_found', path });
      const prefix = upstream.basePathSegment ? `/${upstream.basePathSegment}` : '';
      sendJson(res, 404, errorEnvelope(
        `No resource at ${pathname}. API requests use ${prefix}/chat/completions ` +
        `or ${prefix}/models; proxy status is at ${STATUS_PATH}.`,
        { type: 'invalid_request_error', code: 'not_found' }
      ));
      return;
    }

    // The pipeline owns the request lifecycle; it never leaks a slot or an
    // unsettled attempt (see request.js). The catch guards the socket: an
    // unexpected throw before the response was written would otherwise
    // leave the client hanging until its own timeout.
    void handleApiRequest({
      req,
      res,
      method,
      path,
      startedAt: receivedAt,
      config,
      scheduler,
      adaptive,
      retry,
      upstream,
      metrics,
      log,
    }).catch((err) => {
      log.error({ event: 'pipeline_crash', path, error: err && err.message });
      if (!res.headersSent && !res.writableEnded) {
        sendJson(res, 500, errorEnvelope('Internal proxy error.', {
          type: 'server_error',
          code: 'internal_error',
        }));
      } else if (!res.writableEnded) {
        try { res.destroy(); } catch (_) {}
      }
    });
  });

  return server;
}

export { STATUS_PATH };
