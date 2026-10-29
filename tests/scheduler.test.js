import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import { Scheduler, QueueFullError } from '../src/scheduler.js';

function fakeClock() {
  let now = 0;
  return {
    now: () => now,
    advance: (ms) => { now += ms; },
    set: (ms) => { now = ms; },
  };
}

describe('scheduler', () => {
  test('dispatches first request immediately', async () => {
    const clock = fakeClock();
    const sched = new Scheduler({ targetRpm: 60, maxInFlight: 1, maxQueued: 10, clock });
    const slot = await sched.acquire({ id: 1 });
    assert.ok(slot);
    assert.strictEqual(sched.inFlightCount, 1);
    slot.release();
  });

  test('paces requests according to target RPM (interval spacing)', async () => {
    const clock = fakeClock();
    // 60 RPM => one slot per 1000 ms
    const sched = new Scheduler({ targetRpm: 60, maxInFlight: 100, maxQueued: 10, clock });

    const s1 = await sched.acquire({ id: 1 }); // immediate at t=0
    assert.strictEqual(sched.availableRateSlots, sched.targetRatePerWindow - 1);

    // Second request immediately: interval not elapsed, should queue
    const p2 = sched.acquire({ id: 2 });
    assert.strictEqual(sched.queueDepth, 1);

    // Advance just under the interval: still queued
    clock.advance(999);
    assert.strictEqual(sched.queueDepth, 1);

    // Advance to the interval: drains
    clock.advance(1);
    // drain happens on release; release s1 then drain
    s1.release();
    // Give microtask a moment for drain
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(sched.queueDepth, 0);
    assert.strictEqual(sched.inFlightCount, 1);
  });

  test('rolling window evicts old timestamps', async () => {
    const clock = fakeClock();
    // 60 RPM in 60s window => 60 slots per window, 1000 ms interval
    const sched = new Scheduler({ targetRpm: 60, maxInFlight: 100, maxQueued: 100, clock, windowMs: 60000 });

    // Fill the window with dispatches, advancing the interval each time
    const slots = [];
    for (let i = 0; i < sched.targetRatePerWindow; i++) {
      const s = await sched.acquire({ id: i });
      slots.push(s);
      clock.advance(sched.targetIntervalMs);
    }
    assert.strictEqual(sched.availableRateSlots, 0);

    // Release all (in-flight doesn't affect rate slots, just concurrency)
    for (const s of slots) s.release();
    await new Promise((r) => setTimeout(r, 0));

    // Advance beyond the window: timestamps evict, slots free
    clock.advance(60001);
    sched._evictStale();
    assert.ok(sched.availableRateSlots > 0);
  });

  test('concurrency ceiling is respected', async () => {
    const clock = fakeClock();
    const sched = new Scheduler({ targetRpm: 1000, maxInFlight: 2, maxQueued: 10, clock });

    const s1 = await sched.acquire({ id: 1 });
    const s2 = await sched.acquire({ id: 2 });
    assert.strictEqual(sched.inFlightCount, 2);

    // Third should queue (concurrency full)
    const p3 = sched.acquire({ id: 3 });
    assert.strictEqual(sched.queueDepth, 1);

    s1.release();
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(sched.queueDepth, 0);
    assert.strictEqual(sched.inFlightCount, 2);
    s2.release();
  });

  test('queue overflow throws QueueFullError', async () => {
    const clock = fakeClock();
    const sched = new Scheduler({ targetRpm: 1000, maxInFlight: 1, maxQueued: 2, clock });

    const s1 = await sched.acquire({ id: 1 });
    const s2 = await sched.acquire({ id: 2 }); // queues
    const s3 = await sched.acquire({ id: 3 }); // queues (queue now full at 2)
    assert.strictEqual(sched.queueDepth, 2);

    // Fourth should be rejected
    await assert.rejects(
      sched.acquire({ id: 4 }),
      (err) => err instanceof QueueFullError && err.statusCode === 503
    );

    s1.release();
    s2.release();
    s3.release();
  });

  test('cooldown pauses dispatching', async () => {
    const clock = fakeClock();
    const sched = new Scheduler({ targetRpm: 1000, maxInFlight: 10, maxQueued: 10, clock });

    const s1 = await sched.acquire({ id: 1 });
    schedulerPause:
    sched.pause(5000);

    // Even though rate slots are available, cooldown blocks dispatch
    const p2 = sched.acquire({ id: 2 });
    assert.strictEqual(sched.queueDepth, 1);
    assert.strictEqual(sched.inCooldown, true);
    assert.strictEqual(sched.cooldownRemaining(), 5000);

    clock.advance(5000);
    assert.strictEqual(sched.cooldownRemaining(), 0);
    assert.strictEqual(sched.inCooldown, false);

    s1.release();
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(sched.queueDepth, 0);
  });

  test('acquire returns release slot and tracks stats', async () => {
    const clock = fakeClock();
    const sched = new Scheduler({ targetRpm: 1000, maxInFlight: 10, maxQueued: 10, clock });

    const s1 = await sched.acquire({ id: 1 });
    assert.strictEqual(sched.stats.dispatched, 1);
    s1.release();
    sched.recordOutcome(true);
    assert.strictEqual(sched.stats.completed, 1);

    const snap = sched.snapshot();
    assert.ok(snap.targetRpm > 0);
    assert.ok('inFlight' in snap);
    assert.ok('queueDepth' in snap);
    assert.ok('availableRateSlots' in snap);
    assert.ok('stats' in snap);
  });
});
