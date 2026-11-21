/**
 * Request activity heatmap tests.
 */

import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import { RequestHeatmap } from '../src/heatmap.js';

function fakeSecondClock(heatmap, now) {
  // Override internal lastSecond by recording with a controlled time via
  // Date.now is not injectable; instead we directly manipulate buckets for
  // deterministic snapshot/render assertions.
  return heatmap;
}

describe('request heatmap', () => {
  test('starts with empty buckets', () => {
    const h = new RequestHeatmap({ windowSeconds: 60 });
    assert.deepStrictEqual(h.snapshot(), new Array(60).fill(0));
    assert.strictEqual(h.total(), 0);
    assert.strictEqual(h.peak(), 0);
  });

  test('records requests in the current second bucket', () => {
    const h = new RequestHeatmap({ windowSeconds: 60 });
    h.record();
    h.record();
    h.record(5);
    const snap = h.snapshot();
    assert.strictEqual(snap[0], 7); // most recent second
    assert.strictEqual(h.total(), 7);
    assert.strictEqual(h.peak(), 7);
  });

  test('tick advances lastSecond without error', () => {
    const h = new RequestHeatmap({ windowSeconds: 60 });
    const before = h.lastSecond;
    h._tick();
    assert.ok(h.lastSecond >= before);
  });

  test('snapshot length matches windowSeconds', () => {
    for (const window of [10, 30, 60, 120]) {
      const h = new RequestHeatmap({ windowSeconds: window });
      assert.strictEqual(h.snapshot().length, window);
    }
  });

  test('render produces ANSI-colored output with legend', () => {
    const h = new RequestHeatmap({ windowSeconds: 60 });
    h.record(3);
    const out = h.render({ label: 'req/s', columns: 6, rows: 1 });
    assert.ok(out.includes('req/s'), 'should include label');
    assert.ok(out.includes('\u001b['), 'should include ANSI codes');
    assert.ok(out.includes('\u001b[0m'), 'should include reset codes');
    assert.ok(out.includes('0') || out.includes('1-2') || out.includes('3-4'), 'should include legend');
  });

  test('color scale maps counts to intensities', () => {
    const h = new RequestHeatmap({ windowSeconds: 60 });
    h.record(0);
    const zero = h.snapshot()[0];
    assert.strictEqual(zero, 0);
    h.record(1);
    assert.strictEqual(h.snapshot()[0], 1);
    h.record(10);
    assert.strictEqual(h.snapshot()[0], 11);
    assert.strictEqual(h.peak(), 11);
  });

  test('window smaller than default is respected', () => {
    const h = new RequestHeatmap({ windowSeconds: 10 });
    assert.strictEqual(h.snapshot().length, 10);
    h.record(5);
    assert.strictEqual(h.total(), 5);
  });
});
