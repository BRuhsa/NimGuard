/**
 * Structured logger with two output formats.
 *
 * - `json`: one JSON object per line (files, CI, log shippers).
 * - `text`: human-readable lines for an interactive terminal.
 *
 * The default is `text` on a TTY and `json` otherwise; override with
 * LOG_FORMAT=json|text or the --json/--text flags. Sensitive fields
 * (authorization headers, API keys, prompt contents) are intentionally never
 * logged by default.
 */

import { colorEnabled, createStyler } from './terminal.js';

const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };

/**
 * Resolve the minimum level at call time. LOG_LEVEL is read when logging
 * rather than at import, because .env is loaded after the modules load.
 * @returns {number}
 */
function minLevel() {
  const configured = (process.env.LOG_LEVEL || 'info').toLowerCase();
  return LEVELS[configured] !== undefined ? LEVELS[configured] : LEVELS.info;
}

const isDev = process.env.NODE_ENV !== 'production';

/** Level name -> terminal style name (see terminal.js STYLE_CODES). */
const LEVEL_STYLE = { debug: 'gray', info: 'cyan', warn: 'yellow', error: 'red' };

/**
 * Optional sink for rendered text lines. When set (by the interactive
 * dashboard), text-mode output is handed to it instead of being written
 * directly to stdout, so the dashboard can keep its pinned region intact.
 * @type {((line: string) => void) | null}
 */
let textSink = null;

/**
 * Route text-mode log lines through a sink (the dashboard). Pass `null` to
 * restore direct stdout writes.
 * @param {((line: string) => void) | null} fn
 */
function setTextSink(fn) {
  textSink = typeof fn === 'function' ? fn : null;
}

/** Restore direct stdout writes for text-mode log lines. */
function resetTextSink() {
  textSink = null;
}

/**
 * Resolve the active output format.
 * @returns {'text'|'json'}
 */
function logFormat() {
  const configured = (process.env.LOG_FORMAT || '').toLowerCase();
  if (configured === 'json' || configured === 'text') return configured;
  return process.stdout.isTTY ? 'text' : 'json';
}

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
 * JSON.stringify an arbitrary value without ever throwing.
 * @param {*} value
 * @returns {string}
 */
function stringify(value) {
  try {
    return JSON.stringify(value);
  } catch (_) {
    return String(value);
  }
}

/**
 * Render a log record as one human-readable line:
 * `HH:MM:SS INFO  [component] event key=value ...`
 * @param {string} level
 * @param {object} fields
 * @param {{color?: boolean}} [opts]
 * @returns {string}
 */
function renderText(level, fields = {}, { color = false } = {}) {
  const styler = createStyler({ color });
  // Local wall-clock time, formatted directly so output does not depend on
  // ICU/locale behaviour. Styling is the identity when color is off, so the
  // plain line format is stable for tests, pipes, and log files.
  const now = new Date();
  const time = styler.dim(`${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`);
  const label = level.toUpperCase().padEnd(5);
  const tag = styler[LEVEL_STYLE[level] || 'bold'](label);
  const scope = fields.component ? ` [${fields.component}]` : '';
  const event = fields.event ? ` ${styler.bold(fields.event)}` : '';

  const parts = [];
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'component' || key === 'event' || value === undefined) continue;
    let text;
    if (value instanceof Error) {
      text = value.message;
    } else if (typeof value === 'string') {
      text = /[\s"]/.test(value) ? JSON.stringify(value) : value;
    } else if (typeof value === 'object') {
      text = stringify(value);
    } else {
      text = String(value);
    }
    parts.push(`${key}=${text}`);
  }

  const suffix = parts.length > 0 ? ` ${parts.join(' ')}` : '';
  return `${time} ${tag}${scope}${event}${suffix}`;
}

/**
 * Log a structured event.
 * @param {string} level
 * @param {object} fields
 */
function log(level, fields = {}) {
  if (LEVELS[level] < minLevel()) return;

  if (logFormat() === 'text') {
    const line = renderText(level, fields, { color: colorEnabled(process.stdout) });
    if (textSink) textSink(line);
    else process.stdout.write(line + '\n');
    return;
  }

  // Replace Error values with structured, non-throwing representations so a
  // raw Error never serializes to `{}`.
  const normalized = {};
  for (const [key, value] of Object.entries(fields)) {
    normalized[key] = value instanceof Error ? serialize(value) : value;
  }
  const out = { level, timestamp: isoNow(), ...normalized };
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

export { log, child, LEVELS, minLevel, logFormat, renderText, setTextSink, resetTextSink };
