/**
 * Response primitives shared by the HTTP routes (proxy.js) and the request
 * pipeline (request.js).
 *
 * Transport only: writing JSON bodies and streaming an upstream body back to
 * the client. No policy, no scheduling, no metrics.
 */

/**
 * Send a JSON response to the client.
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {object} payload
 */
export function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

/**
 * OpenAI-compatible error envelope. SDKs read `error.message` / `error.type`
 * / `error.code`; a bare string under `error` leaves them with undefined
 * fields they cannot surface to the user.
 * @param {string} message
 * @param {object} [opts]
 * @param {string} [opts.type='server_error']
 * @param {string|null} [opts.code=null]
 * @param {string|null} [opts.param=null]
 * @returns {object}
 */
export function errorEnvelope(message, { type = 'server_error', code = null, param = null } = {}) {
  return { error: { message, type, param, code } };
}

/**
 * Read a small upstream body to completion as text.
 * Success bodies stream through pipeToClient instead; this is for error
 * bodies that must be inspected before being forwarded.
 * @param {import('stream/web').ReadableStream|null|undefined} upstreamBody
 * @returns {Promise<string>}
 */
export async function readBodyText(upstreamBody) {
  if (!upstreamBody) return '';
  const reader = upstreamBody.getReader();
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Pipe an upstream readable stream to the client response, honoring client
 * disconnection and upstream errors. Resolves when the stream terminates.
 * `upstreamBody` may be a Web ReadableStream (from node-fetch/undici).
 * `onCancel` is called when the client disconnects before the stream ends
 * (used to abort the upstream fetch).
 * @param {import('stream/web').ReadableStream|null|undefined} upstreamBody
 * @param {import('node:http').ServerResponse} res
 * @param {Function} [onCancel]
 */
export async function pipeToClient(upstreamBody, res, onCancel) {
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

  const waitForWritable = () => new Promise((resolve) => {
    const done = () => {
      res.removeListener('drain', done);
      res.removeListener('close', done);
      res.removeListener('error', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
    res.once('error', done);
    // The response may already be gone (client disconnected before we got
    // here); never wait for an event that will not fire again.
    if (res.destroyed || res.writableEnded) done();
  });

  try {
    while (!settled) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        if (!res.writableEnded && !res.destroyed) res.end();
        return;
      }
      if (settled || res.destroyed || res.writableEnded) {
        // Client is gone; stop relaying and release the upstream stream.
        settle();
        return;
      }
      // Simple backpressure: res.write returns false when the client
      // cannot keep up. Drain the response before writing more, but allow
      // client disconnection to abort the wait.
      if (!res.write(value)) {
        await waitForWritable();
      }
    }
  } catch (err) {
    if (!res.writableEnded && !res.destroyed) {
      try { res.end(); } catch (_) {}
    }
    settle();
    throw err;
  }
}
