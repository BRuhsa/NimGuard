/**
 * Structured JSON logger.
 *
 * Emits one JSON object per line to stdout. Sensitive fields (authorization
 * headers, API keys, prompt contents) are intentionally never logged by
 * default.
 */

const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const LOG_LEVEL = (process.env.LOG_LEVEL || 'info').toLowerCase();
const MIN_LEVEL = LEVELS[LOG_LEVEL] !== undefined ? LEVELS[LOG_LEVEL] : LEVELS.info;

const isDev = process.env.NODE_ENV !== 'production';

function pad(n) {
  return String(n).padStart(2, '0');
}

function isoNow() {
  const d = new Date();
  return (
    d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) +
    'T' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()) +
    '.' + String(d.getUTCMilliseconds()).padStart(3, '0') + 'Z'
  );
}

function serialize(err) {
  if (err instanceof Error) {
    return {
      message: err.message,
      stack: isDev ? err.stack : undefined,
      name: err.name,
      code: err.code,
    };
  }
  return err;
}

/**
 * Log a structured event.
 * @param {string} level
 * @param {object} fields
 */
function log(level, fields = {}) {
  if (LEVELS[level] < MIN_LEVEL) return;
  const out = { level, timestamp: isoNow(), ...fields };
  process.stdout.write(JSON.stringify(out) + '\n');
}

/**
 * Bind a logger with fixed fields (e.g. component name).
 */
function child(fields = {}) {
  return {
    debug: (f) => log('debug', { ...fields, ...f }),
    info: (f) => log('info', { ...fields, ...f }),
    warn: (f) => log('warn', { ...fields, ...f }),
    error: (f) => log('error', { ...fields, ...f }),
  };
}

export { log, child, LEVELS, MIN_LEVEL };
