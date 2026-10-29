import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import { AdaptiveRateController } from '../src/adaptive.js';

describe('adaptive rate control', () => {
  test('starts at configured target RPM', () => {
    const c = new AdaptiveRateController({ targetRpm: 30, maxRpm: 40 });
    assert.strictEqual(c.effectiveRpm, 30);
  });

  test('never exceeds configured maximum', () => {
    const c = new AdaptiveRateController({ targetRpm: 30, maxRpm: 40 });
    // Many successes should not push beyond maxRpm
    for (let i = 0; i < 100; i++) c.onSuccess();
    assert.ok(c.effectiveRpm <= 40);
    assert.strictEqual(c.effectiveRpm, 40);
  });

  test('lowers rate after throttle', () => {
    const c = new AdaptiveRateController({ targetRpm: 30, maxRpm: 40, decreaseFactor: 0.5 });
    c.onThrottle();
    assert.strictEqual(c.effectiveRpm, 15); // 30 * 0.5
    assert.strictEqual(c.consecutiveThrottles, 1);
  });

  test('respects the min RPM floor', () => {
    const c = new AdaptiveRateController({ targetRpm: 30, maxRpm: 40, minRpm: 5, decreaseFactor: 0.1 });
    for (let i = 0; i < 10; i++) c.onThrottle();
    assert.ok(c.effectiveRpm >= 5);
  });

  test('increases gradually after sustained success', () => {
    const c = new AdaptiveRateController({
      targetRpm: 10, maxRpm: 40, increaseStep: 2, successWindow: 5,
    });
    const before = c.effectiveRpm;
    // fewer than successWindow successes: no increase yet
    for (let i = 0; i < 4; i++) c.onSuccess();
    assert.strictEqual(c.effectiveRpm, before);
    // 5th success triggers increase
    c.onSuccess();
    assert.strictEqual(c.effectiveRpm, before + 2);
  });

  test('throttle resets success counter', () => {
    const c = new AdaptiveRateController({ targetRpm: 20, maxRpm: 40, successWindow: 3 });
    c.onSuccess();
    c.onSuccess();
    c.onThrottle();
    assert.strictEqual(c.consecutiveSuccesses, 0);
    assert.ok(c.effectiveRpm < 20);
  });

  test('applies to scheduler recomputing interval', () => {
    const c = new AdaptiveRateController({ targetRpm: 30, maxRpm: 40 });
    // Minimal scheduler-like object
    const sched = { targetRatePerWindow: 0, targetIntervalMs: 0, windowMs: 60000 };
    const rpm = c.applyTo(sched);
    assert.strictEqual(rpm, 30);
    assert.strictEqual(sched.targetRatePerWindow, 30); // 30 * 60000 / 60000
    assert.ok(sched.targetIntervalMs > 0);
  });

  test('snapshot is observable', () => {
    const c = new AdaptiveRateController({ targetRpm: 30, maxRpm: 40 });
    const snap = c.snapshot();
    assert.strictEqual(snap.effectiveRpm, 30);
    assert.strictEqual(snap.maxRpm, 40);
    assert.ok(typeof snap.lastChangeReason === 'string');
  });
});
