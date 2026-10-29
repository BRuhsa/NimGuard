/**
 * Configuration loading and validation.
 *
 * Reads settings from environment variables (populated from .env by the entry
 * point) and validates them at startup. Invalid settings produce actionable
 * errors rather than silently falling back to permissive values.
 */

import fs from 'node:fs';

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
  PERSISTENCE_PATH: './nimvidia-limiter-state.json',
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
 * Parse a positive integer.
 * @param {string} name
 * @param {string} value
 * @param {object} opts
 */
function posInt(name, value, { min = 1, max } = {}) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < min) {
    throw new Error(`Invalid config ${name}: "${value}" must be an integer >= ${min}`);
  }
  if (max !== undefined && n > max) {
    throw new Error(`Invalid config ${name}: "${value}" must be an integer <= ${max}`);
  }
  return n;
}

/**
 * Parse a finite float in [0, 1].
 * @param {string} name
 * @param {string} value
 */
function fraction(name, value) {
  const n = Number.parseFloat(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw new Error(`Invalid config ${name}: "${value}" must be a number between 0 and 1`);
  }
  return n;
}

/**
 * Validate and return the resolved configuration.
 * @returns {object}
 */
export function loadConfig() {
  const errors = [];

  const apiKey = process.env.NIM_API_KEY;
  if (!apiKey || apiKey.includes('your-') || apiKey.includes('placeholder')) {
    errors.push('NIM_API_KEY is required and must be set to a real API key (not a placeholder)');
  }

  const baseUrlRaw = process.env.NIM_BASE_URL || DEFAULTS.NIM_BASE_URL;
  let baseUrl;
  try {
    baseUrl = new URL(baseUrlRaw);
    if (baseUrl.protocol !== 'https:' && baseUrl.protocol !== 'http:') {
      errors.push(`NIM_BASE_URL must use http or https, got "${baseUrlRaw}"`);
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

  const persistenceEnabled = process.env.PERSISTENCE_ENABLED === 'true';
  const persistencePath = process.env.PERSISTENCE_PATH || DEFAULTS.PERSISTENCE_PATH;

  if (targetRpm > assumedCeiling) {
    errors.push(`TARGET_RPM (${targetRpm}) must not exceed ASSUMED_RPM_CEILING (${assumedCeiling})`);
  }
  if (baseBackoffMs > maxBackoffMs && maxBackoffMs > 0) {
    errors.push(`BASE_BACKOFF_MS (${baseBackoffMs}) must not exceed MAX_BACKOFF_MS (${maxBackoffMs})`);
  }

  if (errors.length > 0) {
    throw new Error('Configuration validation failed:\n  - ' + errors.join('\n  - '));
  }

  return {
    apiKey,
    baseUrl: baseUrl.href.replace(/\/+$/, ''), // normalize: strip trailing slashes
    listenHost,
    listenPort,
    assumedRpmCeiling: assumedCeiling,
    targetRpm,
    safetyMargin,
    maxInFlight,
    maxQueued,
    maxRetries,
    baseBackoffMs,
    maxBackoffMs,
    requestTimeoutMs,
    logLevel: process.env.LOG_LEVEL || DEFAULTS.LOG_LEVEL,
    persistenceEnabled,
    persistencePath,
  };
}

export { loadDotEnv, DEFAULTS };
