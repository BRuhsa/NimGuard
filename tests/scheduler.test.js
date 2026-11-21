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
    // Pacing requires the dispatch interval to elapse between dispatches.
    clock.advance(sched.targetIntervalMs);
    const s2 = await sched.acquire({ id: 2 });
    assert.strictEqual(sched.inFlightCount, 2);

    // Third should queue (concurrency full)
    const p3 = sched.acquire({ id: 3 });
    assert.strictEqual(sched.queueDepth, 1);

    // Free a concurrency slot once the pacing interval has elapsed.
    clock.advance(sched.targetIntervalMs);
    s1.release();
    const s3 = await p3;
    assert.strictEqual(sched.queueDepth, 0);
    assert.strictEqual(sched.inFlightCount, 2);
    s2.release();
    s3.release();
  });

  test('queue overflow throws QueueFullError', async () => {
    const clock = fakeClock();
    const sched = new Scheduler({ targetRpm: 1000, maxInFlight: 1, maxQueued: 2, clock });

    const s1 = await sched.acquire({ id: 1 });
    // Queued acquires stay pending until a slot frees up, so they are not
    // awaited yet.
    const p2 = sched.acquire({ id: 2 }); // queues
    const p3 = sched.acquire({ id: 3 }); // queues (queue now full at 2)
    assert.strictEqual(sched.queueDepth, 2);

    // Fourth should be rejected
    await assert.rejects(
      sched.acquire({ id: 4 }),
      (err) => err instanceof QueueFullError && err.statusCode === 503
    );
    assert.strictEqual(sched.stats.rejected, 1);

    // Releasing the in-flight request dispatches the queue in FIFO order.
    clock.advance(sched.targetIntervalMs);
    s1.release();
    const s2 = await p2;
    // The next dispatch needs another pacing interval and a free slot.
    clock.advance(sched.targetIntervalMs);
    s2.release();
    const s3 = await p3;
    assert.strictEqual(sched.queueDepth, 0);
    assert.strictEqual(sched.stats.dequeued, 2);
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

    // Release the in-flight request once pacing allows the next dispatch.
    clock.advance(sched.targetIntervalMs);
    s1.release();
    const s2 = await p2;
    assert.strictEqual(sched.queueDepth, 0);
    s2.release();
  });

  test('pause extends an existing cooldown instead of replacing it', () => {
    const clock = fakeClock();
    const sched = new Scheduler({ targetRpm: 1000, maxInFlight: 10, maxQueued: 10, clock });

    sched.pause(5000); // cooldownUntil = 5000
    assert.strictEqual(sched.cooldownRemaining(), 5000);
    assert.strictEqual(sched.stats.cooldowns, 1);

    clock.advance(2000); // t = 2000, 3000 ms remain
    // A longer pause must extend, not replace: max(5000, 2000 + 10000) = 12000.
    sched.pause(10000);
    assert.strictEqual(sched.cooldownRemaining(), 10000);
    assert.strictEqual(sched.cooldownUntil, 12000);
    assert.strictEqual(sched.stats.cooldowns, 2);

    // A shorter subsequent pause must not shorten the cooldown.
    clock.advance(1000); // t = 3000
    sched.pause(1000); // now + 1000 = 4000 < 12000, ignored
    assert.strictEqual(sched.cooldownRemaining(), 9000);
    assert.strictEqual(sched.stats.cooldowns, 3);

    clock.advance(9000); // t = 12000, cooldown elapsed
    assert.strictEqual(sched.cooldownRemaining(), 0);
    assert.strictEqual(sched.inCooldown, false);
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

  test('maxQueued 0 disables queueing instead of queueing silently', async () => {
    const clock = fakeClock();
    const sched = new Scheduler({ targetRpm: 60, maxInFlight: 1, maxQueued: 0, clock });

    // The first request occupies the only concurrency slot.
    const s1 = await sched.acquire({ id: 1 });
    assert.strictEqual(sched.queueDepth, 0);
    assert.strictEqual(sched.maxQueued, 0);

    // With no queue configured, the second request is rejected immediately
    // rather than waiting — and rather than silently joining a 10000-deep
    // queue as before.
    await assert.rejects(
      sched.acquire({ id: 2 }),
      (err) => err instanceof QueueFullError && err.statusCode === 503
    );
    assert.strictEqual(sched.queueDepth, 0);
    assert.strictEqual(sched.stats.rejected, 1);

    // A free slot after the pacing interval makes it accept again.
    s1.release();
    clock.advance(1000);
    const s2 = await sched.acquire({ id: 3 });
    s2.release();
  });

  test('aborting a queued request removes it from the queue', async () => {
    const clock = fakeClock();
    const sched = new Scheduler({ targetRpm: 60, maxInFlight: 1, maxQueued: 2, clock });

    const s1 = await sched.acquire({ id: 1 }); // holds the only slot
    const ac = new AbortController();
    const p2 = sched.acquire({ id: 2 }, { signal: ac.signal });
    assert.strictEqual(sched.queueDepth, 1);

    ac.abort();
    await assert.rejects(p2, (err) => err.name === 'ClientGoneError');
    assert.strictEqual(sched.queueDepth, 0);
    assert.strictEqual(sched.stats.cancelled, 1);

    // A caller that is already gone never enters the queue.
    const gone = new AbortController();
    gone.abort();
    await assert.rejects(
      sched.acquire({ id: 3 }, { signal: gone.signal }),
      (err) => err.name === 'ClientGoneError'
    );
    assert.strictEqual(sched.queueDepth, 0);

    // A live request can still queue, then dispatch once pacing allows.
    const p4 = sched.acquire({ id: 4 });
    assert.strictEqual(sched.queueDepth, 1);
    clock.advance(1000);
    s1.release();
    const s4 = await p4;
    s4.release();
    assert.strictEqual(sched.queueDepth, 0);
  });

  test('consumeRateToken spends a window token without taking a slot', () => {
    const clock = fakeClock();
    const sched = new Scheduler({ targetRpm: 60, maxInFlight: 2, maxQueued: 10, clock });

    assert.strictEqual(sched.availableRateSlots, 60);
    sched.consumeRateToken();
    assert.strictEqual(sched.availableRateSlots, 59);
    // Not a dispatch: no concurrency slot, no stats.dispatched bump.
    assert.strictEqual(sched.inFlightCount, 0);
    assert.strictEqual(sched.stats.dispatched, 0);

    for (let i = 0; i < 59; i++) sched.consumeRateToken();
    assert.strictEqual(sched.availableRateSlots, 0);

    // Tokens return once they fall out of the rolling window.
    clock.advance(60001);
    assert.ok(sched.availableRateSlots > 0);
  });

  test('msUntilNextSlot covers pacing, full windows, and cooldown', () => {
    const clock = fakeClock();
    const sched = new Scheduler({ targetRpm: 60, maxInFlight: 2, maxQueued: 10, clock });

    // Nothing dispatched: a slot is available immediately.
    assert.strictEqual(sched.msUntilNextSlot(), 0);

    // Interval pacing after a dispatch (60 RPM => 1000 ms interval).
    sched.consumeRateToken();
    assert.strictEqual(sched.msUntilNextSlot(), 1000);
    clock.advance(400);
    assert.strictEqual(sched.msUntilNextSlot(), 600);
    clock.advance(600);
    assert.strictEqual(sched.msUntilNextSlot(), 0);

    // Window full: even though the interval has elapsed, the oldest token
    // must fall out of the window first. (The old _nextSlotAt() reported 0
    // here, which let retries skip pacing on a full window.)
    for (let i = 0; i < 59; i++) sched.consumeRateToken(); // 60 tokens total: t=0, then 59 at t=1000
    clock.advance(1000); // t=2000
    // The t=0 token is evicted only when now > 0 + 60000.
    assert.strictEqual(sched.msUntilNextSlot(), 60001 - 2000);
    clock.advance(58001); // t=60001: the t=0 token has just left the window
    assert.strictEqual(sched.msUntilNextSlot(), 0);
  });

  test('msUntilNextSlot includes an active cooldown', () => {
    const clock = fakeClock();
    const sched = new Scheduler({ targetRpm: 60, maxInFlight: 2, maxQueued: 10, clock });

    sched.pause(5000);
    assert.strictEqual(sched.msUntilNextSlot(), 5000);
    clock.advance(2000);
    assert.strictEqual(sched.msUntilNextSlot(), 3000);
    clock.advance(3000);
    assert.strictEqual(sched.msUntilNextSlot(), 0);
  });
});
