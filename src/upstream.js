/**
 * Upstream API client for NVIDIA NIM (OpenAI-compatible).
 *
 * Forwards requests to the configured NIM base URL, injecting the configured
 * API key as the Authorization bearer token. Supports streaming responses by
 * exposing the upstream response body as a Node readable stream so the proxy
 * can stream chunks back to the client without buffering.
 */

/**
 * Headers that must not be blindly forwarded (hop-by-hop or proxy-managed).
 */
const FORBIDDEN_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'content-length', // recomputed by Node for the request body
]);

/**
 * Headers that must not be forwarded back to the client (hop-by-hop).
 */
const FORBIDDEN_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  // fetch already decoded the body, so the upstream encoding and byte length
  // no longer describe what we forward. Passing them on corrupts the body
  // for the client (and truncates it at content-length).
  'content-encoding',
  'content-length',
]);

/**
 * Remove the base URL's own last path segment from a client pathname.
 *
 * Clients commonly configure their base URL as .../v1 and also send /v1 as
 * part of each request path; the prefix must not be duplicated upstream
 * (https://.../v1/v1/chat/completions). Returns '' when the path addresses
 * only the version prefix itself (/v1 → '', /v1/ → '/'), which is never a
 * resource on an OpenAI-compatible server — forwarding it would hit the
 * upstream root and guarantee a 404.
 *
 * @param {string} pathname - request path without query string
 * @param {string} basePathSegment - last path segment of the base URL ('' if none)
 * @returns {string}
 */
export function stripBasePath(pathname, basePathSegment) {
  const prefix = '/' + basePathSegment;
  if (basePathSegment && (pathname === prefix || pathname.startsWith(prefix + '/'))) {
    return pathname.slice(prefix.length);
  }
  return pathname;
}

export class UpstreamClient {
  /**
   * @param {object} opts
   * @param {string} opts.baseUrl - upstream base URL (no trailing slash)
   * @param {string} opts.apiKey - NIM API key
   * @param {number} opts.requestTimeoutMs - per-request timeout in ms
   */
  constructor({ baseUrl, apiKey, requestTimeoutMs }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.requestTimeoutMs = requestTimeoutMs;
    // Clients commonly configure their base URL including the API version
    // path (e.g. http://127.0.0.1:8765/v1) and then also send it as part of
    // each request path. Remember it so the prefix is not duplicated
    // upstream (https://.../v1/v1/chat/completions).
    const basePath = new URL(this.baseUrl).pathname.replace(/\/+$/, '');
    this.basePathSegment = basePath.split('/').filter(Boolean).pop() || '';
  }

  /**
   * Join a client request path with the configured base URL without
   * duplicating the base URL's own last path segment.
   * @param {string} path - request path, possibly with a query string
   * @returns {string}
   */
  _upstreamPath(path) {
    const queryIndex = path.indexOf('?');
    let pathname = queryIndex === -1 ? path : path.slice(0, queryIndex);
    const search = queryIndex === -1 ? '' : path.slice(queryIndex);

    pathname = stripBasePath(pathname, this.basePathSegment);
    if (!pathname.startsWith('/')) pathname = '/' + pathname;
    return pathname + search;
  }

  /**
   * Build an AbortController with a timeout.
   * @returns {{ controller: AbortController, signal: AbortSignal }}
   */
  _timeoutSignal() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    timer.unref?.();
    return { controller, timer };
  }

  /**
   * Forward a request to the upstream NIM endpoint.
   *
   * @param {object} params
   * @param {string} params.method - HTTP method
   * @param {string} params.path - upstream path (e.g. /chat/completions)
   * @param {object} [params.headers] - client request headers
   * @param {NodeJS.ReadableStream|Buffer|string|null} [params.body]
   * @returns {Promise<{ statusCode: number, headers: object, body: NodeJS.ReadableStream, ok: boolean, cancel: Function }>}
   */
  async request({ method, path, headers = {}, body = null }) {
    const url = this.baseUrl + this._upstreamPath(path);

    const forwardHeaders = {};
    for (const [key, value] of Object.entries(headers)) {
      if (FORBIDDEN_REQUEST_HEADERS.has(key.toLowerCase())) continue;
      forwardHeaders[key] = value;
    }

    // The proxy owns authentication; inject the configured bearer token.
    forwardHeaders.authorization = `Bearer ${this.apiKey}`;
    forwardHeaders['accept'] = forwardHeaders['accept'] || '*/*';

    const { controller, timer } = this._timeoutSignal();
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      controller.abort();
      clearTimeout(timer);
    };

    try {
      const fetchOpts = {
        method,
        headers: forwardHeaders,
        signal: controller.signal,
        // Node's fetch follows redirects by default; that's fine for NIM.
      };
      // Node's fetch requires `duplex` when sending a stream body, and it
      // rejects a body on GET/HEAD entirely - so omit empty bodies.
      const hasBody = body !== null && body !== undefined && !(
        (typeof body === 'string' && body.length === 0) ||
        (ArrayBuffer.isView(body) && body.byteLength === 0)
      );
      if (hasBody) {
        fetchOpts.body = body;
        fetchOpts.duplex = 'half';
      }

      const res = await fetch(url, fetchOpts);

      clearTimeout(timer);

      const responseHeaders = {};
      for (const [key, value] of res.headers.entries()) {
        if (FORBIDDEN_RESPONSE_HEADERS.has(key.toLowerCase())) continue;
        responseHeaders[key] = value;
      }

      // `res.body` is a NodeJS.ReadableStream in Node 18+.
      return {
        statusCode: res.status,
        headers: responseHeaders,
        // Node's fetch returns a null body for HEAD and 204/304 responses.
        // Return an empty readable stream so callers can always call
        // getReader() / pipeToClient() without a null check.
        body: res.body ?? ReadableStream.from([]),
        ok: res.ok,
        cancel,
      };
    } catch (err) {
      clearTimeout(timer);
      if (cancelled) {
        const abortErr = new Error('Request aborted by caller');
        abortErr.name = 'AbortError';
        abortErr.code = 'ABORTED';
        throw abortErr;
      }
      // Normalize fetch errors for retry decision-making.
      if (err.name === 'AbortError') {
        const timeoutErr = new Error('Upstream request timed out');
        timeoutErr.name = 'TimeoutError';
        timeoutErr.code = 'ETIMEDOUT';
        throw timeoutErr;
      }
      // Node's fetch wraps transport failures in `TypeError: fetch failed`
      // and keeps the coded error on `cause`. The retry policy keys off
      // `.code`, so a real ECONNREFUSED/ECONNRESET used to arrive
      // unclassified and was never retried — although the policy explicitly
      // lists those codes as retryable. Surface the code where the policy
      // looks for it.
      if (!err.code && err.cause) {
        const { cause } = err;
        if (typeof cause.code === 'string') {
          err.code = cause.code;
        } else if (Array.isArray(cause.errors)) {
          const nested = cause.errors.find((e) => e && typeof e.code === 'string');
          if (nested) err.code = nested.code;
        }
      }
      throw err;
    }
  }
}
