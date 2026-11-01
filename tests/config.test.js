/**
 * Configuration loading and validation tests.
 */

import { test, describe } from 'node:test';
import { strict as assert } from 'node:assert';

import { loadConfig } from '../src/config.js';

/** Environment variables loadConfig() reads (cleared around each call). */
const KEYS = [
  'NIM_API_KEY',
  'NIM_BASE_URL',
  'LISTEN_HOST',
  'LISTEN_PORT',
  'ASSUMED_RPM_CEILING',
  'TARGET_RPM',
  'SAFETY_MARGIN',
  'MAX_IN_FLIGHT',
  'MAX_QUEUED',
  'MAX_RETRIES',
  'BASE_BACKOFF_MS',
  'MAX_BACKOFF_MS',
  'REQUEST_TIMEOUT_MS',
  'LOG_LEVEL',
  'PERSISTENCE_ENABLED',
  'PERSISTENCE_PATH',
];

const BASE = { NIM_API_KEY: 'nvapi-test-key' };

/**
 * Run loadConfig() against a controlled environment.
 * @param {object} vars - overrides applied on top of a clean environment
 * @returns {{config?: object, error?: Error}}
 */
function withEnv(vars, fn = loadConfig) {
  const saved = {};
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  Object.assign(process.env, vars);
  try {
    return { config: fn() };
  } catch (err) {
    return { error: err };
  } finally {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

describe('config', () => {
  test('safety margin sets the effective ceiling below the assumed quota', () => {
    const { config, error } = withEnv({
      ...BASE,
      ASSUMED_RPM_CEILING: '40',
      SAFETY_MARGIN: '0.25',
      TARGET_RPM: '30',
    });
    assert.ok(!error, error && error.message);
    assert.strictEqual(config.safetyMargin, 0.25);
    assert.strictEqual(config.effectiveRpmCeiling, 30); // 40 * (1 - 0.25)
  });

  test('rejects TARGET_RPM above the effective ceiling', () => {
    const { error } = withEnv({
      ...BASE,
      ASSUMED_RPM_CEILING: '40',
      SAFETY_MARGIN: '0.25',
      TARGET_RPM: '40',
    });
    assert.ok(error, 'a target above the safety-margin ceiling must fail');
    assert.match(error.message, /TARGET_RPM \(40\)/);
    assert.match(error.message, /effective ceiling/);
  });

  test('a zero safety margin allows the full assumed ceiling', () => {
    const { config, error } = withEnv({
      ...BASE,
      ASSUMED_RPM_CEILING: '40',
      SAFETY_MARGIN: '0',
      TARGET_RPM: '40',
    });
    assert.ok(!error, error && error.message);
    assert.strictEqual(config.effectiveRpmCeiling, 40);
  });

  test('MAX_QUEUED=0 is passed through so queueing can be disabled', () => {
    const { config, error } = withEnv({ ...BASE, MAX_QUEUED: '0' });
    assert.ok(!error, error && error.message);
    assert.strictEqual(config.maxQueued, 0);
  });

  test('invalid safety margin is rejected', () => {
    const { error } = withEnv({ ...BASE, SAFETY_MARGIN: '1.5' });
    assert.ok(error, 'a margin above 1 must fail validation');
    assert.match(error.message, /SAFETY_MARGIN/);
  });

  test('missing API key is rejected', () => {
    const { error } = withEnv({});
    assert.ok(error);
    assert.match(error.message, /NIM_API_KEY/);
  });

  test('rejects an API key that still has the Bearer prefix', () => {
    // "Bearer Bearer nvapi-..." arrives upstream when the full header line
    // is pasted into .env; NVIDIA's gateway then fails to parse the token.
    const { error } = withEnv({ ...BASE, NIM_API_KEY: 'Bearer nvapi-test-key' });
    assert.ok(error, 'a Bearer-prefixed key must fail validation');
    assert.match(error.message, /NIM_API_KEY/);
    assert.match(error.message, /Bearer/);
  });

  test('rejects an API key containing whitespace or line breaks', () => {
    const { error } = withEnv({ ...BASE, NIM_API_KEY: 'nvapi-test\nkey' });
    assert.ok(error, 'whitespace in the key must fail validation');
    assert.match(error.message, /whitespace/);
  });

  test('rejects a URL pasted as the API key (endpoint in the wrong field)', () => {
    // The exact observed misconfiguration: the proxy URL as the key makes
    // the gateway throw "Invalid unsecured/JWS/JWE header: Invalid JSON
    // object" because a URL splits into non-JSON dot segments.
    const { error } = withEnv({ ...BASE, NIM_API_KEY: 'http://127.0.0.1:8765/v1' });
    assert.ok(error, 'a URL as the key must fail validation');
    assert.match(error.message, /base URL/);
  });

  test('warns on a suspicious key shape without failing startup', () => {
    const { config, error } = withEnv({ ...BASE, NIM_API_KEY: 'some-other-vendor-key' });
    assert.ok(!error, error && error.message);
    assert.ok(config.warnings.length > 0);
    assert.match(config.warnings.join(' '), /nvapi-/);

    // The normal key stays silent.
    const clean = withEnv({ ...BASE });
    assert.ok(!clean.error, clean.error && clean.error.message);
    assert.deepStrictEqual(clean.config.warnings, []);
  });

  test('warns when the key looks like a JWT', () => {
    const jwt =
      Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url') +
      '.' + Buffer.from('{}').toString('base64url') +
      '.signature';
    const { config, error } = withEnv({ ...BASE, NIM_API_KEY: jwt });
    assert.ok(!error, error && error.message);
    assert.match(config.warnings.join(' '), /JWT/);
  });
});
