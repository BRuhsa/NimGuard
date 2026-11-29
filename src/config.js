/**
 * Configuration loading and validation.
 *
 * Reads settings from environment variables (populated from .env by the entry
 * point) and validates them at startup. Invalid settings produce actionable
 * errors rather than silently falling back to permissive values.
 */

import fs from 'node:fs';
import path from 'node:path';

const DEFAULTS = {
  NIM_BASE_URL: 'https://integrate.api.nvidia.com/v1',
  LISTEN_HOST: '127.0.0.1',
  LISTEN_PORT: '8765',
  ASSUMED_RPM_CEILING: '40',
  TARGET_RPM: '30',
  SAFETY_MARGIN: '0.25',
  MAX_IN_FLIGHT: '2',
  MAX_QUEUED: '20',
  MAX_RETRIES: '3',
  BASE_BACKOFF_MS: '1000',
  MAX_BACKOFF_MS: '30000',
  REQUEST_TIMEOUT_MS: '60000',
  LOG_LEVEL: 'info',
  PERSISTENCE_ENABLED: 'false',
  PERSISTENCE_PATH: './nimguard-state.json',
};

/**
 * Load an optional .env file into process.env without overriding existing vars.
 * @param {string} path
 */
function loadDotEnv(path) {
  try {
    if (!fs.existsSync(path)) return;
    const text = fs.readFileSync(path, 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      // Strip surrounding quotes.
      if ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } catch (err) {
    // Non-fatal: .env is optional.
  }
}

/**
 * Load the configuration .env file(s). An explicit path wins. Otherwise the
 * working directory's .env loads first, then the install directory's .env
 * fills in anything still unset, so a globally linked `nimguard` run from
 * another directory still finds its configuration.
 * @param {object} opts
 * @param {string} opts.projectRoot - install directory that holds .env
 * @param {string} [opts.envFile] - explicit --env-file path
 * @param {string} [opts.cwd] - working directory (defaults to process.cwd())
 */
function loadEnvFiles({ projectRoot, envFile, cwd = process.cwd() }) {
  if (envFile) {
    loadDotEnv(envFile);
    return;
  }
  const local = path.join(cwd, '.env');
  loadDotEnv(local);
  const installed = path.join(projectRoot, '.env');
  if (path.resolve(installed) !== path.resolve(local)) {
    loadDotEnv(installed);
  }
}

/**
 * Parse a positive integer strictly. Trailing junk (e.g. "30abc") is
 * rejected rather than silently truncated by parseInt.
 * @param {string} name
 * @param {string} value
 * @param {object} opts
 */
function posInt(name, value, { min = 1, max } = {}) {
  if (!/^\d+$/.test(String(value))) {
    throw new Error(`Invalid config ${name}: "${value}" must be a positive integer`);
  }
  const n = Number.parseInt(value, 10);
  if (n < min) {
    throw new Error(`Invalid config ${name}: "${value}" must be an integer >= ${min}`);
  }
  if (max !== undefined && n > max) {
    throw new Error(`Invalid config ${name}: "${value}" must be an integer <= ${max}`);
  }
  return n;
}

/**
 * Parse a finite float in [0, 1] strictly. Trailing junk (e.g. "0.5abc")
 * is rejected rather than silently truncated by parseFloat.
 * @param {string} name
 * @param {string} value
 */
function fraction(name, value) {
  const trimmed = String(value).trim();
  if (trimmed === '') {
    throw new Error(`Invalid config ${name}: "${value}" must be a number between 0 and 1`);
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw new Error(`Invalid config ${name}: "${value}" must be a number between 0 and 1`);
  }
  return n;
}

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];

/**
 * Validate and return the resolved configuration.
 * @returns {object}
 */
export function loadConfig() {
  const errors = [];

  const apiKey = process.env.NIM_API_KEY;
  if (!apiKey || apiKey.includes('your-') || apiKey.includes('placeholder')) {
    errors.push('NIM_API_KEY is required and must be set to a real API key (not a placeholder)');
  } else if (/^bearer\s+/i.test(apiKey)) {
    // Observed failure mode: the full "Authorization: Bearer ..." line pasted
    // into .env. The proxy would inject "Bearer Bearer ..." and NVIDIA's
    // gateway would fail parsing the token as a JWT.
    errors.push(
      'NIM_API_KEY must be the raw key value only — it starts with "Bearer ". ' +
      'Remove the prefix; the proxy adds it when forwarding.'
    );
  } else if (/[\s\u0000-\u001f\u007f]/.test(apiKey)) {
    errors.push(
      'NIM_API_KEY must not contain whitespace or control characters ' +
      '(check for a stray line break or a copied header line)'
    );
  } else if (apiKey.includes('://')) {
    // Observed failure mode: the proxy URL pasted into the key field while
    // the client's base URL still points at NVIDIA. The URL would reach the
    // gateway as the bearer token and fail JWT parsing with
    // "Invalid unsecured/JWS/JWE header: Invalid JSON object".
    errors.push(
      'NIM_API_KEY looks like a URL. The proxy endpoint belongs in your client\'s ' +
      'base URL field (e.g. http://127.0.0.1:8765/v1); NIM_API_KEY must be the raw "nvapi-" key'
    );
  }

  // Suspicious-but-legal shapes: fail fast above only for provably-wrong
  // values; these surface as startup warnings so a paste mistake shows up
  // before the first request instead of as an opaque gateway error.
  const warnings = [];
  if (apiKey && !apiKey.includes('your-') && !apiKey.includes('placeholder')) {
    if (!apiKey.startsWith('nvapi-')) {
      warnings.push(
        'NIM_API_KEY does not start with "nvapi-" — NVIDIA NIM keys do. ' +
        'Double-check you pasted the key itself, not a URL or a header line.'
      );
    }
    if ((apiKey.match(/\./g) || []).length >= 2) {
      warnings.push(
        'NIM_API_KEY looks like a JWT (dot-separated segments). NVIDIA NIM expects ' +
        'an "nvapi-" key; an OAuth access token will be rejected by the gateway.'
      );
    }
  }

  const baseUrlRaw = process.env.NIM_BASE_URL || DEFAULTS.NIM_BASE_URL;
  let baseUrl;
  try {
    baseUrl = new URL(baseUrlRaw);
    if (baseUrl.protocol !== 'https:' && baseUrl.protocol !== 'http:') {
      errors.push(`NIM_BASE_URL must use http or https, got "${baseUrlRaw}"`);
    }
    // Embedded credentials or query data in the base URL would leak into the
    // upstream request or break path construction.
    if (baseUrl.username || baseUrl.password) {
      errors.push('NIM_BASE_URL must not contain embedded credentials (user:pass@host)');
    }
    if (baseUrl.search) {
      errors.push('NIM_BASE_URL must not contain a query string');
    }
    // No trailing path assumptions; the caller appends endpoint paths.
  } catch (err) {
    errors.push(`NIM_BASE_URL is not a valid URL: "${baseUrlRaw}"`);
  }

  const listenHost = process.env.LISTEN_HOST || DEFAULTS.LISTEN_HOST;
  const listenPort = posInt('LISTEN_PORT', process.env.LISTEN_PORT || DEFAULTS.LISTEN_PORT, {
    min: 1,
    max: 65535,
  });

  const assumedCeiling = posInt('ASSUMED_RPM_CEILING', process.env.ASSUMED_RPM_CEILING || DEFAULTS.ASSUMED_RPM_CEILING, { min: 1 });
  const targetRpm = posInt('TARGET_RPM', process.env.TARGET_RPM || DEFAULTS.TARGET_RPM, { min: 1 });
  const safetyMargin = fraction('SAFETY_MARGIN', process.env.SAFETY_MARGIN || DEFAULTS.SAFETY_MARGIN);
  const maxInFlight = posInt('MAX_IN_FLIGHT', process.env.MAX_IN_FLIGHT || DEFAULTS.MAX_IN_FLIGHT, { min: 1 });
  const maxQueued = posInt('MAX_QUEUED', process.env.MAX_QUEUED || DEFAULTS.MAX_QUEUED, { min: 0 });
  const maxRetries = posInt('MAX_RETRIES', process.env.MAX_RETRIES || DEFAULTS.MAX_RETRIES, { min: 0 });
  const baseBackoffMs = posInt('BASE_BACKOFF_MS', process.env.BASE_BACKOFF_MS || DEFAULTS.BASE_BACKOFF_MS, { min: 0 });
  const maxBackoffMs = posInt('MAX_BACKOFF_MS', process.env.MAX_BACKOFF_MS || DEFAULTS.MAX_BACKOFF_MS, { min: 1 });
  const requestTimeoutMs = posInt('REQUEST_TIMEOUT_MS', process.env.REQUEST_TIMEOUT_MS || DEFAULTS.REQUEST_TIMEOUT_MS, { min: 100 });

  const logLevelRaw = process.env.LOG_LEVEL || DEFAULTS.LOG_LEVEL;
  const logLevel = String(logLevelRaw).toLowerCase();
  if (!LOG_LEVELS.includes(logLevel)) {
    errors.push(
      `Invalid config LOG_LEVEL: "${logLevelRaw}" must be one of ${LOG_LEVELS.join(', ')}`
    );
  }

  // Booleans accept only "true"/"false": anything else (1, yes, on, empty)
  // is rejected instead of being silently coerced.
  const persistenceRaw =
    process.env.PERSISTENCE_ENABLED === undefined ? DEFAULTS.PERSISTENCE_ENABLED : process.env.PERSISTENCE_ENABLED;
  const persistenceLower = String(persistenceRaw).toLowerCase();
  let persistenceEnabled;
  if (persistenceLower === 'true') {
    persistenceEnabled = true;
  } else if (persistenceLower === 'false') {
    persistenceEnabled = false;
  } else {
    errors.push(
      `Invalid config PERSISTENCE_ENABLED: "${persistenceRaw}" must be "true" or "false"`
    );
  }
  const persistencePath = process.env.PERSISTENCE_PATH || DEFAULTS.PERSISTENCE_PATH;

  // Safety margin: headroom kept between the effective dispatch ceiling and
  // the assumed upstream quota. With the defaults (40 ceiling, 0.25 margin)
  // the effective ceiling is 30 — exactly the default TARGET_RPM.
  const effectiveRpmCeiling = Math.max(1, Math.floor(assumedCeiling * (1 - safetyMargin)));
  if (targetRpm > effectiveRpmCeiling) {
    errors.push(
      `TARGET_RPM (${targetRpm}) must not exceed the effective ceiling ` +
      `ASSUMED_RPM_CEILING * (1 - SAFETY_MARGIN) = ${effectiveRpmCeiling} ` +
      `(ceiling ${assumedCeiling}, safety margin ${safetyMargin})`
    );
  }
  if (baseBackoffMs > maxBackoffMs && maxBackoffMs > 0) {
    errors.push(`BASE_BACKOFF_MS (${baseBackoffMs}) must not exceed MAX_BACKOFF_MS (${maxBackoffMs})`);
  }

  if (errors.length > 0) {
    throw new Error('Configuration validation failed:\n  - ' + errors.join('\n  - '));
  }

  return {
    apiKey,
    warnings,
    baseUrl: baseUrl.href.replace(/\/+$/, ''), // normalize: strip trailing slashes
    listenHost,
    listenPort,
    assumedRpmCeiling: assumedCeiling,
    safetyMargin,
    effectiveRpmCeiling,
    targetRpm,
    maxInFlight,
    maxQueued,
    maxRetries,
    baseBackoffMs,
    maxBackoffMs,
    requestTimeoutMs,
    logLevel,
    persistenceEnabled,
    persistencePath,
  };
}

export { loadDotEnv, loadEnvFiles, DEFAULTS };
