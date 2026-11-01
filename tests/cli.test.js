/**
 * Command-line interface and log rendering tests.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { parseArgs, usage, readVersion } from '../src/cli.js';
import { renderText, logFormat } from '../src/logger.js';

test('parseArgs defaults to running the server', () => {
  assert.deepStrictEqual(parseArgs([]), {
    help: false,
    version: false,
    json: false,
    text: false,
    unknown: [],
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
  const both = parseArgs(['--json', '--text']);
  assert.strictEqual(both.json, true);
  assert.strictEqual(both.text, true);
});

test('parseArgs collects unknown options instead of ignoring them', () => {
  const opts = parseArgs(['--nope', '-x']);
  assert.deepStrictEqual(opts.unknown, ['--nope', '-x']);
  assert.strictEqual(opts.help, false);
  assert.strictEqual(opts.json, false);
});

test('usage documents the flags and key settings', () => {
  const text = usage();
  for (const expected of [
    'Usage:',
    '--help',
    '--version',
    '--json',
    '--text',
    'NIM_API_KEY',
    'LOG_FORMAT',
    'TARGET_RPM',
  ]) {
    assert.ok(text.includes(expected), `usage should mention ${expected}`);
  }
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
