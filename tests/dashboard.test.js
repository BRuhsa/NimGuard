/**
 * Pinned dashboard tests: panel contents, layout, and log/erase sequencing.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { Dashboard, fitLine, formatDuration, formatCooldown } from '../src/dashboard.js';
import { RequestHeatmap } from '../src/heatmap.js';

class FakeStream {
  constructor(columns = 80) {
    this.columns = columns;
    this.isTTY = true;
    this.writes = [];
  }

  write(chunk) {
    this.writes.push(String(chunk));
    return true;
  }

  on() {}
  off() {}

  get text() {
    return this.writes.join('');
  }

  clear() {
    this.writes = [];
  }
}

function fixture(overrides = {}) {
  const config = {
    listenHost: '127.0.0.1',
    listenPort: 8765,
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    targetRpm: 30,
    effectiveRpmCeiling: 30,
    maxInFlight: 2,
    maxQueued: 20,
    persistenceEnabled: false,
    ...overrides,
  };
  const metrics = { snapshot: () => ({ status429: 2, retries: 1, averageLatencyMs: 120 }) };
  const scheduler = { snapshot: () => ({ inFlight: 1, queueDepth: 3, cooldownRemainingMs: 0 }) };
  const adaptive = { snapshot: () => ({ effectiveRpm: 28 }) };
  const heatmap = {
    render: ({ label, columns, rows }) =>
      `${label} — 0 total · 0 peak/s (last 60s)\n${'█ '.repeat(columns).trim()}\n${rows > 1 ? '█\n' : ''}`,
  };
  return { config, metrics, scheduler, adaptive, heatmap };
}

describe('dashboard', () => {
  test('renders the banner, live counters, and heatmap', () => {
    let clock = 1000;
    const out = new FakeStream(100);
    const d = new Dashboard({
      ...fixture(),
      version: '0.1.0',
      output: out,
      color: false,
      now: () => clock,
    });
    clock = 5000; // four seconds after construction

    const text = d.render();
    for (const expected of [
      'nimvidia-limiter v0.1.0',
      '127.0.0.1:8765/v1',
      'https://integrate.api.nvidia.com/v1',
      '28→30 RPM',
      'in-flight 1',
      'queued 3',
      '429s 2',
      'retries 1',
      'avg 120ms',
      'cooldown 0s',
      'up 00:04',
      'requests/sec',
    ]) {
      assert.ok(text.includes(expected), `dashboard should include "${expected}":\n${text}`);
    }
  });

  test('height matches the rendered line count', () => {
    const d = new Dashboard({ ...fixture(), output: new FakeStream(100), color: false });
    assert.strictEqual(d.height, d.render().split('\n').length);
  });

  test('every panel line fits the terminal width', () => {
    const width = 42;
    const d = new Dashboard({ ...fixture(), output: new FakeStream(width), color: false });
    for (const line of d.render().split('\n')) {
      const visible = line.replace(/\u001b\[[0-9;]*m/g, '').length;
      assert.ok(visible <= width, `line is ${visible} chars (limit ${width}): ${line}`);
    }
  });

  test('log() writes a line just above the panel and redraws in place without pushing the panel down', () => {
    const out = new FakeStream(100);
    const d = new Dashboard({ ...fixture(), output: out, color: false });
    d.draw();
    const beforeHeight = d.visibleHeight;
    out.clear();

    d.log('INFO [app] upstream_success');

    const sequence = out.writes.join('');
    assert.ok(sequence.includes('upstream_success'), 'log line is written');
    // Cursor moves up over the previous region height (panel height before this log line)
    assert.match(sequence, new RegExp(`\\u001b\\[${beforeHeight}A`), 'cursor moves up to one above the panel');
    assert.ok(!sequence.includes('\u001b[J'), 'no full-screen clear; panel stays pinned');
    // The panel lines are redrawn below the log line (region grew by one line)
    assert.ok(sequence.includes('nimvidia-limiter'), 'panel is redrawn after the log line');
    // After logging, the region includes the log line; height should be stable on further logs
    assert.strictEqual(d.visibleHeight, beforeHeight + 1, 'region grows by exactly one log line');
    d.stop();
  });

  test('log() does not push the panel down on repeated calls', () => {
    const out = new FakeStream(100);
    const d = new Dashboard({ ...fixture(), output: out, color: false });
    d.draw();
    out.clear();

    // Pre-fill the bounded log buffer so the region height is stable.
    for (let i = 0; i < 10; i++) d.log(`buffer line ${i}`);
    out.clear();

    d.log('line one');
    const first = out.writes.join('');
    out.clear();
    d.log('line two');
    const second = out.writes.join('');

    // Both log() calls move the cursor up by the same amount (stable region height),
    // so the panel stays at the same screen rows instead of creeping down.
    const firstMove = first.match(/\u001b\[(\d+)A/);
    const secondMove = second.match(/\u001b\[(\d+)A/);
    assert.ok(firstMove && secondMove, 'both calls move the cursor up');
    assert.strictEqual(firstMove[1], secondMove[1], 'same cursor-up distance = no panel creep');
    d.stop();
  });

  test('draw() rewrites only changed lines', () => {
    let clock = 1000;
    const out = new FakeStream(100);
    const d = new Dashboard({ ...fixture(), output: out, color: false, now: () => clock });
    d.draw();
    out.clear();

    d.draw(); // identical state and clock: nothing should be repainted
    const unchanged = out.writes.join('');
    assert.ok(!unchanged.includes('\u001b[2K'), 'unchanged lines are not cleared/rewritten');

    out.clear();
    clock = 2000; // the uptime line changes
    d.draw();
    assert.ok(out.writes.join('').includes('\u001b[2K'), 'changed lines are repainted');
    d.stop();
  });

  test('stop() erases the panel', () => {
    const out = new FakeStream(100);
    const d = new Dashboard({ ...fixture(), output: out, color: false });
    d.draw();
    out.clear();
    d.stop();
    const sequence = out.writes.join('');
    assert.match(sequence, /\u001b\[\d+A/);
    assert.ok(sequence.includes('\u001b[J'));
  });

  test('color: false leaves the panel free of ANSI escapes', () => {
    const heatmap = new RequestHeatmap({ windowSeconds: 60 });
    const d = new Dashboard({ ...fixture(), heatmap, output: new FakeStream(100), color: false });
    assert.ok(!d.render().includes('\u001b['), 'no escape sequences when color is off');
  });

  test('heatmap columns scale with terminal width', () => {
    let received = null;
    const heatmap = {
      render: (opts) => {
        received = opts;
        return 'heat';
      },
    };
    const wide = new Dashboard({ ...fixture(), heatmap, output: new FakeStream(120), color: false });
    wide.render();
    const wideColumns = received.columns;

    const narrow = new Dashboard({ ...fixture(), heatmap, output: new FakeStream(30), color: false });
    narrow.render();
    const narrowColumns = received.columns;

    assert.ok(wideColumns > narrowColumns, 'wider terminal uses more columns');
    assert.ok(narrowColumns >= 10, 'narrow terminal still shows a usable grid');
    assert.ok(received.rows >= 1);
  });
});

describe('dashboard formatting helpers', () => {
  test('fitLine truncates on visible width and closes styles', () => {
    assert.strictEqual(fitLine('ab', 3), 'ab');
    assert.strictEqual(fitLine('abcdef', 3), 'abc');
    assert.strictEqual(fitLine('\u001b[31mabcdef\u001b[0m', 3), '\u001b[31mabc\u001b[0m');
  });

  test('formatDuration and formatCooldown', () => {
    assert.strictEqual(formatDuration(4000), '00:04');
    assert.strictEqual(formatDuration(65000), '01:05');
    assert.strictEqual(formatDuration(3725000), '1:02:05');
    assert.strictEqual(formatCooldown(0), '0s');
    assert.strictEqual(formatCooldown(1500), '1.5s');
    assert.strictEqual(formatCooldown(12000), '12s');
  });
});
