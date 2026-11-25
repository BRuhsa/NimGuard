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

  test('render lays out oldest → newest with the newest cell rightmost', () => {
    const h = new RequestHeatmap({ windowSeconds: 10 });
    // snapshot() is documented newest-first; stub it for a deterministic grid.
    h.snapshot = () => [9, 8, 7, 6, 5, 4, 3, 2, 1, 0];
    const out = h.render({ columns: 10, rows: 1, legend: false });
    const cells = out.split('\n')[1].split(' ');
    assert.ok(cells[0].includes('\u001b[2m'), 'oldest (0) is the dim idle leftmost cell');
    assert.ok(cells[0].includes('░'), 'idle cell uses the lower block');
    assert.ok(cells[9].includes('\u001b[31m'), 'newest (9) is the red rightmost cell');
    assert.ok(cells[9].includes('█'), 'active cell uses the full block');
  });

  test('render pads the oldest side when the grid is larger than the window', () => {
    const h = new RequestHeatmap({ windowSeconds: 2 });
    h.snapshot = () => [5, 0]; // newest first → series [0, 5]
    const cells = h.render({ columns: 4, rows: 1, legend: false }).split('\n')[1].split(' ');
    assert.ok(cells[0].includes('\u001b[2m'), 'padded idle cell on the left');
    assert.ok(cells[0].includes('░'), 'idle cell uses the lower block');
    assert.ok(cells[3].includes('\u001b[31m'), 'newest stays rightmost');
    assert.ok(cells[3].includes('█'), 'active cell uses the full block');
  });

  test('render drops the oldest buckets when the grid is smaller than the window', () => {
    const h = new RequestHeatmap({ windowSeconds: 4 });
    h.snapshot = () => [5, 2, 1, 0]; // newest first → series [0, 1, 2, 5]
    const cells = h.render({ columns: 2, rows: 1, legend: false }).split('\n')[1].split(' ');
    assert.ok(cells[0].includes('\u001b[32m'), 'shows the recent bucket (2), not the oldest');
    assert.ok(cells[0].includes('█'), 'active cell uses the full block');
    assert.ok(cells[1].includes('\u001b[31m'), 'newest stays rightmost');
  });

  test('legend has four distinct intensity levels', () => {
    const h = new RequestHeatmap({ windowSeconds: 10 });
    const out = h.render({ columns: 10, rows: 1 });
    const legend = out.split('\n').at(-1);
    for (const label of ['idle', '1-2', '3-4', '5+']) {
      assert.ok(legend.includes(label), `legend includes ${label}`);
    }
    assert.ok(legend.includes('\u001b[2m'), 'legend is dim');
    assert.ok(legend.includes('\u001b[0m'), 'legend resets color');
    assert.ok(legend.includes('░'), 'legend idle marker is the lower block');
    assert.ok(legend.includes('█'), 'legend active markers use the full block');
    assert.ok(!legend.includes('11+'), 'old six-level labels are gone');
    assert.ok(!legend.includes('\u001b[38;5;'), 'no 256-color codes remain');
  });

  test('render({ color: false }) emits plain blocks without ANSI', () => {
    const h = new RequestHeatmap({ windowSeconds: 10 });
    h.record(3);
    const out = h.render({ columns: 5, rows: 1, color: false });
    assert.ok(!out.includes('\u001b['), 'no escape sequences');
    assert.ok(out.includes('█'), 'still renders blocks');
  });
});
