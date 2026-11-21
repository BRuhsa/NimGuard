/**
 * Network-binding tests: external interfaces require an explicit
 * ALLOW_NETWORK_BIND=true opt-in because the proxy injects NIM_API_KEY into
 * every upstream request.
 */

import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isExternalListenHost } from '../src/index.js';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TESTS_DIR, '..');

describe('isExternalListenHost', () => {
  test('loopback addresses are not external', () => {
    assert.strictEqual(isExternalListenHost('127.0.0.1'), false);
    assert.strictEqual(isExternalListenHost('127.0.0.1:8765'), false); // host portion check
    assert.strictEqual(isExternalListenHost('localhost'), false);
    assert.strictEqual(isExternalListenHost('::1'), false);
  });

  test('wildcard and external addresses are external', () => {
    assert.strictEqual(isExternalListenHost('0.0.0.0'), true);
    assert.strictEqual(isExternalListenHost('::'), true);
    assert.strictEqual(isExternalListenHost(''), true);
    assert.strictEqual(isExternalListenHost('192.168.1.50'), true);
    assert.strictEqual(isExternalListenHost('10.0.0.1'), true);
    assert.strictEqual(isExternalListenHost('2001:db8::1'), true);
  });
});

/**
 * Spawn the proxy CLI with a controlled environment.
 */
function spawnProxy(extraEnv = {}) {
  const env = {
    ...process.env,
    NIM_API_KEY: 'nvapi-test-key',
    LISTEN_HOST: '0.0.0.0',
    LISTEN_PORT: '31976',
    LOG_LEVEL: 'error',
    PERSISTENCE_ENABLED: 'false',
    ...extraEnv,
  };
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d.toString(); });
  child.stderr.on('data', (d) => { output += d.toString(); });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve({ code, output })));
  return { child, exited };
}

describe('network binding startup guard', () => {
  test('refuses to bind to 0.0.0.0 without ALLOW_NETWORK_BIND', async () => {
    const { child, exited } = spawnProxy();
    const { code, output } = await exited;

    assert.strictEqual(child.exitCode !== null, true, 'expected the process to exit');
    assert.ok(code !== 0, 'expected non-zero exit code');
    assert.match(output, /ALLOW_NETWORK_BIND/, `expected ALLOW_NETWORK_BIND in output:\n${output}`);
    assert.match(output, /refusing to bind|external interface/, `expected refusal message:\n${output}`);
  });

  test('starts when ALLOW_NETWORK_BIND=true', async () => {
    const { child, exited } = spawnProxy({ ALLOW_NETWORK_BIND: 'true' });

    // Give it a moment to bind and log the listening event.
    await new Promise((r) => setTimeout(r, 1500));

    assert.strictEqual(child.exitCode, null, 'proxy should still be running with ALLOW_NETWORK_BIND=true');
    child.kill();
    await exited;
  });
});
