/**
 * Configuration loading and validation tests.
 */

import { test, describe } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig, loadEnvFiles } from '../src/config.js';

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

  test('rejects integer values with trailing junk', () => {
    const { error } = withEnv({ ...BASE, TARGET_RPM: '30abc' });
    assert.ok(error, 'trailing junk in an integer must be rejected');
    assert.match(error.message, /TARGET_RPM/);
    assert.match(error.message, /positive integer/);
  });

  test('rejects fraction values with trailing junk', () => {
    const { error } = withEnv({ ...BASE, SAFETY_MARGIN: '0.5abc' });
    assert.ok(error, 'trailing junk in a fraction must be rejected');
    assert.match(error.message, /SAFETY_MARGIN/);
  });

  test('accepts integer boundary values', () => {
    for (const value of ['1', '65535']) {
      const { config, error } = withEnv({ ...BASE, LISTEN_PORT: value });
      assert.ok(!error, error && error.message);
      assert.strictEqual(config.listenPort, Number(value));
    }
    // MAX_QUEUED and MAX_RETRIES allow zero.
    for (const [env, field] of [['MAX_QUEUED', 'maxQueued'], ['MAX_RETRIES', 'maxRetries']]) {
      const { config, error } = withEnv({ ...BASE, [env]: '0' });
      assert.ok(!error, error && error.message);
      assert.strictEqual(config[field], 0);
    }
  });

  test('accepts fraction boundary values', () => {
    const cases = [
      { SAFETY_MARGIN: '0', TARGET_RPM: '30' }, // ceiling 40
      { SAFETY_MARGIN: '0.25', TARGET_RPM: '30' }, // ceiling 30
      { SAFETY_MARGIN: '1', TARGET_RPM: '1' }, // ceiling 1
    ];
    for (const vars of cases) {
      const { config, error } = withEnv({ ...BASE, ...vars });
      assert.ok(!error, error && error.message);
      assert.strictEqual(config.safetyMargin, Number(vars.SAFETY_MARGIN));
    }
  });

  test('rejects invalid LOG_LEVEL', () => {
    const { error } = withEnv({ ...BASE, LOG_LEVEL: 'verbose' });
    assert.ok(error, 'an invalid log level must be rejected');
    assert.match(error.message, /LOG_LEVEL/);
    assert.match(error.message, /debug|info|warn|error/);
  });

  test('accepts all valid LOG_LEVEL values', () => {
    for (const level of ['debug', 'info', 'warn', 'error', 'DEBUG', 'Info']) {
      const { config, error } = withEnv({ ...BASE, LOG_LEVEL: level });
      assert.ok(!error, error && error.message);
      assert.strictEqual(config.logLevel, level.toLowerCase());
    }
  });

  test('rejects PERSISTENCE_ENABLED outside true/false', () => {
    for (const bad of ['1', '0', 'yes', 'no', 'on', 'off', 'enabled', '']) {
      const { error } = withEnv({ ...BASE, PERSISTENCE_ENABLED: bad });
      assert.ok(error, `${JSON.stringify(bad)} must be rejected`);
      assert.match(error.message, /PERSISTENCE_ENABLED/);
      assert.match(error.message, /true|false/);
    }
    for (const good of ['true', 'false', 'TRUE', 'False', 'tRue']) {
      const { config, error } = withEnv({ ...BASE, PERSISTENCE_ENABLED: good });
      assert.ok(!error, error && error.message);
      assert.strictEqual(config.persistenceEnabled, good.toLowerCase() === 'true');
    }
  });

  test('defaults PERSISTENCE_ENABLED to false when unset', () => {
    const { config, error } = withEnv({ ...BASE });
    assert.ok(!error, error && error.message);
    assert.strictEqual(config.persistenceEnabled, false);
  });

  test('rejects NIM_BASE_URL with embedded credentials', () => {
    const { error } = withEnv({ ...BASE, NIM_BASE_URL: 'https://user:pass@integrate.api.nvidia.com/v1' });
    assert.ok(error, 'embedded credentials in the base URL must be rejected');
    assert.match(error.message, /NIM_BASE_URL/);
    assert.match(error.message, /credential/);
  });

  test('rejects NIM_BASE_URL with a query string', () => {
    const { error } = withEnv({ ...BASE, NIM_BASE_URL: 'https://integrate.api.nvidia.com/v1?foo=bar' });
    assert.ok(error, 'a query string in the base URL must be rejected');
    assert.match(error.message, /NIM_BASE_URL/);
    assert.match(error.message, /query/);
  });
});

describe('loadEnvFiles', () => {
  const KEYS = ['NIMGUARD_TEST_A', 'NIMGUARD_TEST_B'];

  function tempDir() {
    return mkdtempSync(join(tmpdir(), 'nimguard-env-'));
  }

  function writeEnv(dir, text) {
    writeFileSync(join(dir, '.env'), text, 'utf8');
  }

  function withKeys(fn) {
    const saved = {};
    for (const key of KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    try {
      return fn();
    } finally {
      for (const key of KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  }

  test('falls back to the install directory when the working directory has no .env', () => {
    const project = tempDir();
    const cwd = tempDir();
    try {
      writeEnv(project, 'NIMGUARD_TEST_A=installed\n');
      withKeys(() => {
        loadEnvFiles({ projectRoot: project, cwd });
        assert.strictEqual(process.env.NIMGUARD_TEST_A, 'installed');
      });
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('the working directory .env wins and the install .env fills gaps', () => {
    const project = tempDir();
    const cwd = tempDir();
    try {
      writeEnv(project, 'NIMGUARD_TEST_A=installed\nNIMGUARD_TEST_B=installed\n');
      writeEnv(cwd, 'NIMGUARD_TEST_A=local\n');
      withKeys(() => {
        loadEnvFiles({ projectRoot: project, cwd });
        assert.strictEqual(process.env.NIMGUARD_TEST_A, 'local');
        assert.strictEqual(process.env.NIMGUARD_TEST_B, 'installed');
      });
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('an explicit envFile is used instead of discovery', () => {
    const project = tempDir();
    const cwd = tempDir();
    const explicit = tempDir();
    try {
      writeEnv(project, 'NIMGUARD_TEST_A=installed\n');
      writeEnv(cwd, 'NIMGUARD_TEST_A=local\n');
      writeEnv(explicit, 'NIMGUARD_TEST_A=explicit\n');
      withKeys(() => {
        loadEnvFiles({ projectRoot: project, cwd, envFile: join(explicit, '.env') });
        assert.strictEqual(process.env.NIMGUARD_TEST_A, 'explicit');
      });
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
      rmSync(explicit, { recursive: true, force: true });
    }
  });
});
