/**
 * Command-line interface and log rendering tests.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { parseArgs, usage, readVersion, nearestFlag, resolveMode } from '../src/cli.js';
import { renderText, logFormat } from '../src/logger.js';

test('parseArgs defaults to running the server', () => {
  assert.deepStrictEqual(parseArgs([]), {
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
  });
});

test('parseArgs accepts help and version flags', () => {
  assert.strictEqual(parseArgs(['-h']).help, true);
  assert.strictEqual(parseArgs(['--help']).help, true);
  assert.strictEqual(parseArgs(['-V']).version, true);
  assert.strictEqual(parseArgs(['--version']).version, true);
});

test('parseArgs accepts log format flags', () => {
  assert.strictEqual(parseArgs(['--json']).json, true);
  assert.strictEqual(parseArgs(['--text']).text, true);
  assert.strictEqual(parseArgs(['--dashboard']).dashboard, true);
  const both = parseArgs(['--json', '--text']);
  assert.strictEqual(both.json, true);
  assert.strictEqual(both.text, true);
});

test('resolveMode picks the presentation mode with clear precedence', () => {
  // Explicit flags win.
  assert.strictEqual(resolveMode({ json: true }, { tty: true }), 'json');
  assert.strictEqual(resolveMode({ text: true }, { tty: true }), 'text');
  assert.strictEqual(resolveMode({ dashboard: true }, { tty: true }), 'dashboard');
  // --quiet means no banner and no dashboard.
  assert.strictEqual(resolveMode({ quiet: true }, { tty: true }), 'text');
  assert.strictEqual(resolveMode({ quiet: true }, { tty: false }), 'json');
  // --dashboard needs a TTY; otherwise it degrades to scrolling text.
  assert.strictEqual(resolveMode({ dashboard: true }, { tty: false }), 'text');
  // LOG_FORMAT is honored when no presentation flag is given.
  assert.strictEqual(resolveMode({}, { tty: true, envFormat: 'json' }), 'json');
  assert.strictEqual(resolveMode({}, { tty: true, envFormat: 'text' }), 'text');
  // Default: dashboard on a terminal, JSON when piped.
  assert.strictEqual(resolveMode({}, { tty: true, envFormat: '' }), 'dashboard');
  assert.strictEqual(resolveMode({}, { tty: false, envFormat: '' }), 'json');
});

test('parseArgs maps override flags to env values', () => {
  const opts = parseArgs(['--port', '9000', '--target-rpm=15', '--log-level', 'DEBUG']);
  assert.deepStrictEqual(opts.overrides, {
    LISTEN_PORT: '9000',
    TARGET_RPM: '15',
    LOG_LEVEL: 'debug',
  });
  assert.deepStrictEqual(opts.errors, []);
});

test('parseArgs accepts short aliases and address flags', () => {
  const opts = parseArgs(['-p', '9001', '--host', '0.0.0.0', '--base-url', 'http://localhost:1234/v1']);
  assert.strictEqual(opts.overrides.LISTEN_PORT, '9001');
  assert.strictEqual(opts.overrides.LISTEN_HOST, '0.0.0.0');
  assert.strictEqual(opts.overrides.NIM_BASE_URL, 'http://localhost:1234/v1');
  assert.deepStrictEqual(opts.errors, []);
});

test('parseArgs handles persistence and env-file', () => {
  const enabled = parseArgs(['--persistence', './state.json']);
  assert.deepStrictEqual(enabled.overrides, {
    PERSISTENCE_ENABLED: 'true',
    PERSISTENCE_PATH: './state.json',
  });

  const disabled = parseArgs(['--no-persistence']);
  assert.deepStrictEqual(disabled.overrides, { PERSISTENCE_ENABLED: 'false' });

  const envFile = parseArgs(['--env-file', '.env.test']);
  assert.strictEqual(envFile.envFile, '.env.test');
});

test('parseArgs sets quiet for --quiet and banner for --no-banner', () => {
  assert.strictEqual(parseArgs(['-q']).quiet, true);
  assert.strictEqual(parseArgs(['--quiet']).quiet, true);
  // --no-banner suppresses only the banner; it must not force quiet mode
  // (which would also disable the dashboard).
  assert.strictEqual(parseArgs(['--no-banner']).banner, false);
  assert.strictEqual(parseArgs(['--no-banner']).quiet, false);
});

test('parseArgs reports invalid override values as errors', () => {
  const opts = parseArgs(['--port', 'abc', '--log-level', 'loud', '--safety-margin', 'x']);
  assert.strictEqual(opts.errors.length, 3);
  assert.match(opts.errors[0], /--port expects an integer/);
  assert.match(opts.errors[1], /--log-level expects one of/);
  assert.match(opts.errors[2], /--safety-margin expects a number/);
  assert.deepStrictEqual(opts.overrides, {});
});

test('parseArgs reports a missing flag value', () => {
  const opts = parseArgs(['--port']);
  assert.deepStrictEqual(opts.errors, ['--port expects a value']);
  assert.deepStrictEqual(opts.overrides, {});
});

test('parseArgs collects unknown options instead of ignoring them', () => {
  const opts = parseArgs(['--nope', '-x']);
  assert.deepStrictEqual(opts.unknown, ['--nope', '-x']);
  assert.strictEqual(opts.help, false);
  assert.strictEqual(opts.json, false);
});

test('parseArgs preserves the =value form when reporting unknown options', () => {
  assert.deepStrictEqual(parseArgs(['--nope=1']).unknown, ['--nope=1']);
});

test('parseArgs treats arguments after -- as positional', () => {
  const opts = parseArgs(['--json', '--', 'extra']);
  assert.strictEqual(opts.json, true);
  assert.deepStrictEqual(opts.unknown, ['extra']);
});

test('nearestFlag suggests a close spelling, or nothing when far off', () => {
  assert.strictEqual(nearestFlag('--por'), '--port');
  assert.strictEqual(nearestFlag('--targt-rpm'), '--target-rpm');
  assert.strictEqual(nearestFlag('--zzzzzzzz'), null);
});

test('usage documents flags, overrides, and environment', () => {
  const text = usage({ color: false });
  for (const expected of [
    'Usage:',
    'Flags:',
    'Configuration overrides',
    'Environment',
    'Examples:',
    '--help',
    '--version',
    '--json',
    '--text',
    '--dashboard',
    '--port',
    '--target-rpm',
    '--log-level',
    '--env-file',
    '--quiet',
    'NIM_API_KEY',
    'LOG_FORMAT',
    'TARGET_RPM',
  ]) {
    assert.ok(text.includes(expected), `usage should mention ${expected}`);
  }
});

test('usage is colorized only when asked', () => {
  assert.ok(!usage({ color: false }).includes('\u001b['), 'plain help must have no ANSI codes');
  assert.ok(usage({ color: true }).includes('\u001b['), 'colored help should have ANSI codes');
});

test('readVersion matches package.json', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.strictEqual(readVersion(), pkg.version);
});

test('renderText produces one readable line', () => {
  const line = renderText('info', {
    component: 'app',
    event: 'listening',
    address: '127.0.0.1:8765',
  });
  assert.match(
    line,
    /^\d{2}:\d{2}:\d{2} INFO {2}\[app\] listening address=127\.0\.0\.1:8765$/
  );
});

test('renderText quotes spaced values, renders errors, and can colorize', () => {
  const quoted = renderText('warn', { event: 'x', reason: 'slow down' });
  assert.ok(quoted.includes('reason="slow down"'), quoted);

  const errLine = renderText('error', { event: 'boom', error: new Error('bad') });
  assert.ok(errLine.includes('error=bad'), errLine);

  const colored = renderText('error', { event: 'boom' }, { color: true });
  assert.ok(colored.includes('\u001b[31m'), 'error level should be red');

  const plain = renderText('error', { event: 'boom' }, { color: false });
  assert.ok(!plain.includes('\u001b['), 'no ANSI codes without a TTY');
});

test('logFormat honors LOG_FORMAT and falls back to the terminal', () => {
  const previous = process.env.LOG_FORMAT;
  try {
    process.env.LOG_FORMAT = 'json';
    assert.strictEqual(logFormat(), 'json');

    process.env.LOG_FORMAT = 'text';
    assert.strictEqual(logFormat(), 'text');

    delete process.env.LOG_FORMAT;
    const fallback = logFormat();
    assert.ok(fallback === 'text' || fallback === 'json');
    // Piped output (tests, CI, log files) must stay machine-readable.
    if (!process.stdout.isTTY) {
      assert.strictEqual(fallback, 'json');
    }
  } finally {
    if (previous === undefined) delete process.env.LOG_FORMAT;
    else process.env.LOG_FORMAT = previous;
  }
});
