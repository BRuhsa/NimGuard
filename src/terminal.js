/**
 * Terminal rendering helpers: color policy, ANSI styling, alignment, and
 * width detection.
 *
 * Stdlib-only and free of side effects so it can be unit-tested. The color
 * policy is deliberately conservative: color is emitted only for an
 * interactive stream, is disabled whenever `NO_COLOR` is set, and can be
 * forced on (for CI log viewers that render ANSI) with `FORCE_COLOR`.
 */

const ANSI_RESET = '\u001b[0m';

const STYLE_CODES = {
  bold: '1',
  dim: '2',
  red: '31',
  green: '32',
  yellow: '33',
  blue: '34',
  magenta: '35',
  cyan: '36',
  gray: '90',
};

/**
 * Decide whether ANSI color should be emitted for a stream.
 *
 * Precedence:
 *   1. `FORCE_COLOR` set to anything other than `''` or `'0'` forces color on.
 *   2. `NO_COLOR` set to a non-empty value forces color off.
 *   3. Otherwise, color is on only for a TTY stream.
 *
 * @param {{isTTY?: boolean}} [stream] - defaults to process.stdout
 * @returns {boolean}
 */
function colorEnabled(stream = process.stdout) {
  const force = process.env.FORCE_COLOR;
  if (force !== undefined && force !== '' && force !== '0') return true;
  const noColor = process.env.NO_COLOR;
  if (noColor !== undefined && noColor !== '') return false;
  return Boolean(stream && stream.isTTY);
}

/**
 * Build a set of styling functions bound to one color decision. When color is
 * disabled every function is the identity, so callers can style
 * unconditionally and keep plain output byte-identical.
 *
 * @param {{color?: boolean}} [opts]
 * @returns {Record<keyof typeof STYLE_CODES, (text: *) => string>}
 */
function createStyler({ color = false } = {}) {
  const styler = {};
  for (const [name, code] of Object.entries(STYLE_CODES)) {
    styler[name] = (text) => {
      const value = text == null ? '' : String(text);
      return color && value !== '' ? `\u001b[${code}m${value}${ANSI_RESET}` : value;
    };
  }
  return styler;
}

const ANSI_PATTERN = /\u001b\[[0-9;]*m/g;

/**
 * Remove ANSI escape sequences from a string.
 * @param {*} text
 * @returns {string}
 */
function stripAnsi(text) {
  return String(text == null ? '' : text).replace(ANSI_PATTERN, '');
}

/**
 * Length of a string as it appears on screen (ANSI codes excluded).
 * @param {*} text
 * @returns {number}
 */
function visibleLength(text) {
  return stripAnsi(text).length;
}

/**
 * Pad a (possibly styled) string on the right to a visible width.
 * @param {string} text
 * @param {number} width
 * @returns {string}
 */
function padRight(text, width) {
  const value = String(text);
  const pad = width - visibleLength(value);
  return pad > 0 ? value + ' '.repeat(pad) : value;
}

/**
 * Resolve the terminal width, falling back to `COLUMNS` and then a sane
 * default when the stream is not a TTY.
 * @param {{columns?: number}} [stream]
 * @param {number} [fallback]
 * @returns {number}
 */
function termWidth(stream = process.stdout, fallback = 80) {
  const columns = stream && stream.columns;
  if (Number.isInteger(columns) && columns > 0) return columns;
  const envColumns = Number.parseInt(process.env.COLUMNS || '', 10);
  if (Number.isFinite(envColumns) && envColumns > 0) return envColumns;
  return fallback;
}

/**
 * A horizontal rule for visual separation.
 * @param {number} width
 * @param {string} [char]
 * @returns {string}
 */
function rule(width, char = '─') {
  return char.repeat(Math.max(0, Math.floor(width)));
}

export {
  ANSI_RESET,
  STYLE_CODES,
  colorEnabled,
  createStyler,
  stripAnsi,
  visibleLength,
  padRight,
  termWidth,
  rule,
};
