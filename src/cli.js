/**
 * Command-line interface: argument parsing and usage text.
 *
 * Free of side effects so it can be unit-tested; `index.js` decides what to
 * do with the parsed options. Flags are validated here so an unknown option
 * fails loudly instead of being silently ignored.
 */

import { readFileSync } from 'node:fs';

const USAGE = `nimvidia-limiter — rate-limit-aware local proxy for the NVIDIA NIM API

Usage:
  node src/index.js [options]
  npm start -- [options]

Options:
  -h, --help     Show this help and exit
  -V, --version  Print the version and exit
      --json     Log one JSON object per line (files, CI, log shippers)
      --text     Human-readable log lines (default on an interactive terminal)

Configuration is read from the environment and from .env (see .env.example):
  NIM_API_KEY          Required. NVIDIA NIM API key; never logged or committed.
  NIM_BASE_URL         Upstream base URL (default https://integrate.api.nvidia.com/v1)
  LISTEN_HOST, LISTEN_PORT
                       Local endpoint (default 127.0.0.1:8765)
  TARGET_RPM           Dispatch budget (default 30, max ASSUMED_RPM_CEILING)
  ASSUMED_RPM_CEILING  Assumed upstream ceiling (default 40)
  MAX_IN_FLIGHT, MAX_QUEUED, MAX_RETRIES, BASE_BACKOFF_MS, MAX_BACKOFF_MS,
  REQUEST_TIMEOUT_MS   Concurrency, queue, retry, and timeout limits
  LOG_LEVEL            debug | info | warn | error (default info)
  LOG_FORMAT           text | json (default: text on a terminal, json when piped)
  PERSISTENCE_ENABLED, PERSISTENCE_PATH

Examples:
  npm start                    Start the proxy with readable log lines
  npm start -- --json          Emit JSON logs for tooling
  curl http://127.0.0.1:8765/_/status
`;

/**
 * Parse command-line arguments.
 * @param {string[]} argv - arguments after the executable and script path
 * @returns {{help: boolean, version: boolean, json: boolean, text: boolean,
 *            unknown: string[]}}
 */
export function parseArgs(argv) {
  const opts = { help: false, version: false, json: false, text: false, unknown: [] };

  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '-V' || arg === '--version') {
      opts.version = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--text') {
      opts.text = true;
    } else {
      opts.unknown.push(arg);
    }
  }

  return opts;
}

/**
 * Usage text printed by --help.
 * @returns {string}
 */
export function usage() {
  return USAGE;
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
