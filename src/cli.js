/**
 * Command-line interface: argument parsing and usage text.
 *
 * Free of side effects so it can be unit-tested; `index.js` decides what to
 * do with the parsed options. Unknown options and malformed flag values are
 * collected so they fail loudly instead of being silently ignored.
 *
 * Configuration precedence is flag > environment/.env > default. Override
 * flags are handed to `index.js` as raw env values, so `config.js` remains the
 * single place that validates configuration.
 */

import { readFileSync } from 'node:fs';
import { colorEnabled, createStyler, padRight, visibleLength } from './terminal.js';

/**
 * Configuration override flags. This single table drives both parsing and the
 * `--help` text, so the two can never drift apart.
 * @type {Array<{flag: string, aliases?: string[], env: string,
 *               type: 'string'|'int'|'float'|'url'|'level',
 *               arg: string, desc: string}>}
 */
const OVERRIDE_SPECS = [
  { flag: '--port', aliases: ['-p'], env: 'LISTEN_PORT', type: 'int', arg: '<n>', desc: 'Local listen port (default 8765)' },
  { flag: '--host', env: 'LISTEN_HOST', type: 'string', arg: '<addr>', desc: 'Local bind address (default 127.0.0.1)' },
  { flag: '--base-url', env: 'NIM_BASE_URL', type: 'url', arg: '<url>', desc: 'Upstream NVIDIA NIM base URL' },
  { flag: '--target-rpm', env: 'TARGET_RPM', type: 'int', arg: '<n>', desc: 'Target dispatch rate (default 30)' },
  { flag: '--rpm-ceiling', env: 'ASSUMED_RPM_CEILING', type: 'int', arg: '<n>', desc: 'Assumed upstream RPM ceiling (default 40)' },
  { flag: '--safety-margin', env: 'SAFETY_MARGIN', type: 'float', arg: '<f>', desc: 'Headroom below the ceiling, 0..1 (default 0.25)' },
  { flag: '--max-in-flight', env: 'MAX_IN_FLIGHT', type: 'int', arg: '<n>', desc: 'Maximum concurrent requests (default 2)' },
  { flag: '--max-queued', env: 'MAX_QUEUED', type: 'int', arg: '<n>', desc: 'Queue depth; 0 rejects immediately (default 20)' },
  { flag: '--max-retries', env: 'MAX_RETRIES', type: 'int', arg: '<n>', desc: 'Maximum retry attempts (default 3)' },
  { flag: '--request-timeout', env: 'REQUEST_TIMEOUT_MS', type: 'int', arg: '<ms>', desc: 'Upstream request timeout (default 60000)' },
  { flag: '--log-level', env: 'LOG_LEVEL', type: 'level', arg: '<lvl>', desc: 'debug | info | warn | error (default info)' },
];

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];

const BOOLEAN_FLAGS = [
  { flags: ['-h', '--help'], key: 'help' },
  { flags: ['-V', '--version'], key: 'version' },
  { flags: ['--json'], key: 'json' },
  { flags: ['--text'], key: 'text' },
  { flags: ['--dashboard'], key: 'dashboard' },
  { flags: ['-q', '--quiet'], key: 'quiet' },
];

const NO_PERSISTENCE = '--no-persistence';

/** All accepted option spellings, used for "did you mean" suggestions. */
const KNOWN_FLAGS = [
  ...new Set([
    ...BOOLEAN_FLAGS.flatMap((spec) => spec.flags),
    ...OVERRIDE_SPECS.flatMap((spec) => [spec.flag, ...(spec.aliases || [])]),
    '--env-file',
    '--persistence',
    NO_PERSISTENCE,
  ]),
];

/** Value flags that do not map straight onto a single env var. */
const VALUE_FLAG_INDEX = new Map();
for (const spec of OVERRIDE_SPECS) {
  for (const flag of [spec.flag, ...(spec.aliases || [])]) {
    VALUE_FLAG_INDEX.set(flag, { kind: 'override', spec });
  }
}
VALUE_FLAG_INDEX.set('--env-file', { kind: 'envFile' });
VALUE_FLAG_INDEX.set('--persistence', { kind: 'persistence' });

const BOOLEAN_FLAG_INDEX = new Map();
for (const spec of BOOLEAN_FLAGS) {
  for (const flag of spec.flags) {
    BOOLEAN_FLAG_INDEX.set(flag, spec.key);
  }
}

/**
 * Standard edit distance, used for typo suggestions.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function levenshtein(a, b) {
  const rows = a.length + 1;
  const cols = b.length + 1;
  let previous = Array.from({ length: cols }, (_, i) => i);
  for (let i = 1; i < rows; i++) {
    const current = [i];
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[cols - 1];
}

/**
 * Suggest the closest known flag for a mistyped option, or null when nothing
 * is close enough. Short inputs only tolerate a distance of one, to avoid
 * noisy suggestions for stray single characters.
 * @param {string} input
 * @returns {string|null}
 */
export function nearestFlag(input) {
  const base = String(input).split('=')[0];
  let best = null;
  let bestDistance = Infinity;
  for (const flag of KNOWN_FLAGS) {
    const distance = levenshtein(base, flag);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = flag;
    }
  }
  const threshold = base.length <= 4 ? 1 : 2;
  return bestDistance <= threshold ? best : null;
}

/**
 * Validate and coerce a flag value. Returns `{value}` on success or
 * `{error}` (a message naming the flag) on failure.
 * @param {string} flag
 * @param {string} type
 * @param {string} raw
 * @returns {{value?: string}|{error: string}}
 */
function coerceValue(flag, type, raw) {
  if (type === 'string') {
    if (raw === '') return { error: `${flag} expects a non-empty value` };
    return { value: raw };
  }
  if (type === 'int') {
    if (!/^-?\d+$/.test(raw)) return { error: `${flag} expects an integer, got "${raw}"` };
    return { value: String(Number.parseInt(raw, 10)) };
  }
  if (type === 'float') {
    const n = Number(raw);
    if (!Number.isFinite(n)) return { error: `${flag} expects a number, got "${raw}"` };
    return { value: String(n) };
  }
  if (type === 'url') {
    try {
      // eslint-disable-next-line no-new
      new URL(raw);
    } catch (_) {
      return { error: `${flag} expects a valid http(s) URL, got "${raw}"` };
    }
    return { value: raw };
  }
  if (type === 'level') {
    const level = raw.toLowerCase();
    if (!LOG_LEVELS.includes(level)) {
      return { error: `${flag} expects one of ${LOG_LEVELS.join(' | ')}, got "${raw}"` };
    }
    return { value: level };
  }
  return { value: raw };
}

/**
 * Parse command-line arguments.
 * @param {string[]} argv - arguments after the executable and script path
 * @returns {{help: boolean, version: boolean, json: boolean, text: boolean,
 *            dashboard: boolean, quiet: boolean, envFile: string|null,
 *            overrides: Record<string, string>, unknown: string[],
 *            errors: string[]}}
 */
export function parseArgs(argv) {
  const opts = {
    help: false,
    version: false,
    json: false,
    text: false,
    dashboard: false,
    quiet: false,
    envFile: null,
    overrides: {},
    unknown: [],
    errors: [],
  };

  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];

    // Everything after `--` is positional; the proxy takes none, so report it.
    if (arg === '--') {
      opts.unknown.push(...argv.slice(i + 1));
      break;
    }

    // Support the --flag=value form for long options.
    let inline;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        inline = arg.slice(eq + 1);
        arg = arg.slice(0, eq);
      }
    }

    if (BOOLEAN_FLAG_INDEX.has(arg)) {
      opts[BOOLEAN_FLAG_INDEX.get(arg)] = true;
      continue;
    }

    if (arg === NO_PERSISTENCE) {
      opts.overrides.PERSISTENCE_ENABLED = 'false';
      continue;
    }

    if (arg === '--no-banner') {
      opts.banner = false;
      continue;
    }

    if (VALUE_FLAG_INDEX.has(arg)) {
      const entry = VALUE_FLAG_INDEX.get(arg);
      let value = inline;
      if (value === undefined) {
        i += 1;
        if (i >= argv.length) {
          opts.errors.push(`${arg} expects a value`);
          continue;
        }
        value = argv[i];
      }

      if (entry.kind === 'envFile') {
        opts.envFile = value;
      } else if (entry.kind === 'persistence') {
        opts.overrides.PERSISTENCE_ENABLED = 'true';
        opts.overrides.PERSISTENCE_PATH = value;
      } else {
        const result = coerceValue(arg, entry.spec.type, value);
        if (result.error) opts.errors.push(result.error);
        else opts.overrides[entry.spec.env] = result.value;
      }
      continue;
    }

    opts.unknown.push(inline !== undefined ? `${arg}=${inline}` : arg);
  }

  return opts;
}

/**
 * Resolve the output presentation mode.
 *
 *   json      — one JSON object per line (pipes, files, CI)
 *   text      — scrolling human-readable log lines
 *   dashboard — pinned bottom panel (banner + live counters + heatmap)
 *
 * Precedence: explicit `--json`/`--text` win, then `--quiet` (no banner and no
 * dashboard), then `--dashboard`, then `LOG_FORMAT`, then the TTY default
 * (dashboard on an interactive terminal, JSON otherwise).
 *
 * @param {object} opts - parsed options
 * @param {object} [env]
 * @param {boolean} [env.tty] - whether stdout is a TTY
 * @param {string} [env.envFormat] - LOG_FORMAT from the environment
 * @returns {'json'|'text'|'dashboard'}
 */
export function resolveMode(opts = {}, {
  tty = Boolean(process.stdout && process.stdout.isTTY),
  envFormat = String(process.env.LOG_FORMAT || '').toLowerCase(),
} = {}) {
  if (opts.json) return 'json';
  if (opts.text) return 'text';
  // --quiet means "no startup banner or dashboard"; logs still flow.
  if (opts.quiet) return tty ? 'text' : 'json';
  if (opts.dashboard) return tty ? 'dashboard' : 'text';
  if (envFormat === 'json' || envFormat === 'text') return envFormat;
  return tty ? 'dashboard' : 'json';
}

/**
 * Render a two-column option table with aligned, optionally colored labels.
 * @param {Array<[string, string]>} rows
 * @param {Record<string, (text: *) => string>} styler
 * @returns {string}
 */
function renderRows(rows, styler) {
  const width = Math.max(...rows.map(([label]) => visibleLength(label)));
  return rows.map(([label, desc]) =>
    `  ${styler.cyan(padRight(label, width))}  ${desc}`
  ).join('\n');
}

/**
 * Usage text printed by --help.
 * @param {{color?: boolean}} [opts]
 * @returns {string}
 */
export function usage({ color = colorEnabled(process.stdout) } = {}) {
  const styler = createStyler({ color });
  const heading = (text) => styler.bold(text);

  const flagRows = [
    ['-h, --help', 'Show this help and exit'],
    ['-V, --version', 'Print the version and exit'],
    ['--dashboard', 'Pinned bottom dashboard: banner, live counters, heatmap (TTY default)'],
    ['--json', 'Log one JSON object per line (files, CI, log shippers)'],
    ['--text', 'Scrolling human-readable log lines (no dashboard)'],
    ['-q, --quiet', 'No startup banner or dashboard; logs still flow'],
    ['--env-file <path>', 'Load configuration from <path> (default: .env)'],
  ];

  const overrideRows = [
    ...OVERRIDE_SPECS.map((spec) => [
      [...(spec.aliases || []), spec.flag].join(', ') + ' ' + spec.arg,
      spec.desc,
    ]),
    ['--persistence <path>', 'Persist safe state to <path> (enables persistence)'],
    ['--no-persistence', 'Disable persistence'],
  ];

  return [
    `${styler.bold('NimGuard')} — rate-limit proxy for NVIDIA NIM`,
    '',
    heading('Usage:'),
    '  node src/index.js [options]',
    '  npm start -- [options]',
    '',
    heading('Flags:'),
    renderRows(flagRows, styler),
    '',
    heading('Configuration overrides (these win over .env and the environment):'),
    renderRows(overrideRows, styler),
    '',
    heading('Environment (see .env.example; the flags above override these):'),
    '  NIM_API_KEY          Required. NVIDIA NIM API key; never logged or committed.',
    '  NIM_BASE_URL         Upstream base URL (default https://integrate.api.nvidia.com/v1)',
    '  LISTEN_HOST, LISTEN_PORT',
    '                       Local endpoint (default 127.0.0.1:8765)',
    '  TARGET_RPM, ASSUMED_RPM_CEILING, SAFETY_MARGIN',
    '                       Rate budget',
    '  MAX_IN_FLIGHT, MAX_QUEUED, MAX_RETRIES, BASE_BACKOFF_MS, MAX_BACKOFF_MS',
    '                       Concurrency, queue, and retry limits',
    '  REQUEST_TIMEOUT_MS   Upstream request timeout (default 60000)',
    '  LOG_LEVEL, LOG_FORMAT',
    '                       Logging verbosity and format (text | json)',
    '  PERSISTENCE_ENABLED, PERSISTENCE_PATH',
    '                       Optional state persistence',
    '',
    heading('Examples:'),
    '  npm start                        Start with the pinned dashboard',
    '  npm start -- --text              Scrolling log lines instead',
    '  npm start -- --port 9000         Run on a different port',
    '  npm start -- --log-level debug --target-rpm 15',
    '  npm start -- --json              Emit JSON logs for tooling',
    '  curl http://127.0.0.1:8765/_/status',
    '',
  ].join('\n');
}

/**
 * Read the package version (used by --version and the startup banner).
 * Never throws: an unreadable package.json degrades to a placeholder.
 * @returns {string}
 */
export function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return pkg.version || '0.0.0';
  } catch (_) {
    return '0.0.0';
  }
}

export { OVERRIDE_SPECS, KNOWN_FLAGS };
