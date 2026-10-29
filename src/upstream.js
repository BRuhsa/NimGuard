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
]);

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
    const url = this.baseUrl + path;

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
      // Node's fetch requires `duplex` when sending a stream body.
      if (body !== null && body !== undefined) {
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
        body: res.body,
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
      throw err;
    }
  }
}
