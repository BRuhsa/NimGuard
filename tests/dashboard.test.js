import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { render as renderInk, cleanup } from 'ink-testing-library';

import { Dashboard, fitLine, formatDuration, formatCooldown } from '../src/dashboard.js';
import { NimGuardApp, shouldQuitInput } from '../src/ink-dashboard.js';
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

  get rows() {
    return 24;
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
  const heatmap = new RequestHeatmap({ windowSeconds: 30 });
  return { config, metrics, scheduler, adaptive, heatmap };
}

afterEach(() => cleanup());

describe('dashboard', () => {
  test('renders the banner, live counters, and heatmap', () => {
    let clock = 1000;
    const d = new Dashboard({
      ...fixture(),
      version: '0.1.0',
      output: new FakeStream(100),
      color: false,
      now: () => clock,
    });
    clock = 5000;

    const text = d.render();
    for (const expected of [
      'NimGuard v0.1.0',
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
      '30-second activity',
    ]) {
      assert.ok(text.includes(expected), `dashboard should include "${expected}":\n${text}`);
    }
  });

  test('height matches the rendered line count', () => {
    const d = new Dashboard({ ...fixture(), output: new FakeStream(100), color: false });
    assert.strictEqual(d.height, d.render().split('\n').length);
  });

  test('log() keeps only the most recent bounded lines', () => {
    const d = new Dashboard({ ...fixture(), output: new FakeStream(100), color: false });
    for (let i = 0; i < 12; i++) d.log(`buffer line ${i}`);
    assert.strictEqual(d.logLines[0], 'buffer line 2');
    assert.strictEqual(d.logLines.length, 10);
  });

  test('draw rerenders and stop unmounts the Ink instance', () => {
    const d = new Dashboard({ ...fixture(), output: new FakeStream(100), color: false });
    d.start();
    assert.ok(d.instance);
    d.log('INFO [app] upstream_success');
    d.draw();
    d.stop();
    assert.strictEqual(d.running, false);
    assert.strictEqual(d.instance, null);
  });

  test('Ink component renders operational status', () => {
    const state = fixture();
    const view = renderInk(
      React.createElement(NimGuardApp, {
        getSnapshot: () => ({
          config: state.config,
          scheduler: state.scheduler.snapshot(),
          adaptive: state.adaptive.snapshot(),
          metrics: state.metrics.snapshot(),
          heatmap: state.heatmap,
        }),
        version: '0.1.0',
        startedAt: Date.now(),
        logLines: ['INFO [app] listening'],
      })
    );

    const frame = view.lastFrame();
    assert.match(frame, /NimGuard v0\.1\.0/);
    assert.match(frame, /28 \/ 30 RPM/);
    assert.match(frame, /Live state/);
    assert.match(frame, /Requests \/ sec/);
    assert.match(frame, /Recent logs/);
    assert.match(frame, /INFO \[app\] listening/);
    assert.match(frame, /q quit/);
  });

  test('compact dashboard labels the actual activity window and request totals', () => {
    const state = fixture();
    state.heatmap = new RequestHeatmap({ windowSeconds: 10 });
    const view = renderInk(
      React.createElement(NimGuardApp, {
        getSnapshot: () => ({
          config: state.config,
          scheduler: state.scheduler.snapshot(),
          adaptive: state.adaptive.snapshot(),
          metrics: { ...state.metrics.snapshot(), attempts: 4, completions: 3, failures: 1 },
          heatmap: state.heatmap,
        }),
        version: '0.1.0',
        startedAt: Date.now(),
        logLines: [],
      })
    );

    const frame = view.lastFrame();
    assert.match(frame, /10-second window/);
    assert.match(frame, /4 attempts · 3 completed · 1 failed/);
    assert.match(frame, /UPSTREAM/);
  });

  test('Ink quit shortcuts include q, Escape, and Ctrl+C', () => {
    assert.strictEqual(shouldQuitInput('q'), true);
    assert.strictEqual(shouldQuitInput('Q'), true);
    assert.strictEqual(shouldQuitInput('', { escape: true }), true);
    assert.strictEqual(shouldQuitInput('c', { ctrl: true }), true);
    assert.strictEqual(shouldQuitInput('x'), false);
  });
});

describe('dashboard formatting helpers', () => {
  test('fitLine truncates on visible width', () => {
    assert.strictEqual(fitLine('ab', 3), 'ab');
    assert.strictEqual(fitLine('abcdef', 3), 'abc');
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
