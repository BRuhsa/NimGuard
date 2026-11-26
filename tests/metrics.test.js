import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Metrics } from '../src/metrics.js';

describe('metrics recent-requests recording', () => {
  test('recordRequest stores and returns newest-first with defaults', () => {
    const m = new Metrics();
    m.recordRequest({ path: '/v1/chat/completions', method: 'POST', status: 200, latencyMs: 1234, retries: 1 });
    m.recordRequest({ path: '/_/status', method: 'GET', status: 200, latencyMs: 45 });

    const recent = m.recentRequests();
    assert.strictEqual(recent.length, 2);
    // newest first
    assert.strictEqual(recent[0].path, '/_/status');
    assert.strictEqual(recent[0].method, 'GET');
    assert.strictEqual(recent[0].status, 200);
    assert.strictEqual(recent[0].latencyMs, 45);
    assert.strictEqual(recent[0].retries, 0);
    assert.strictEqual(recent[1].path, '/v1/chat/completions');
    assert.strictEqual(recent[1].retries, 1);
    assert.ok(typeof recent[0].t === 'number' && recent[0].t > 0);
  });

  test('recordRequest normalizes missing fields and caps the buffer', () => {
    const m = new Metrics();
    m.recordRequest({ path: '/a' });
    assert.strictEqual(m.recentRequests()[0].method, '–');
    assert.strictEqual(m.recentRequests()[0].status, 0);
    assert.strictEqual(m.recentRequests()[0].latencyMs, 0);
    assert.strictEqual(m.recentRequests()[0].retries, 0);

    // Cap at maxRequestSamples (50): record 70, expect 50 newest.
    for (let i = 0; i < 70; i++) m.recordRequest({ path: `/p/${i}` });
    const capped = m.recentRequests(60);
    assert.strictEqual(capped.length, 50);
    assert.strictEqual(capped[0].path, '/p/69');
    assert.strictEqual(capped[49].path, '/p/20');
  });

  test('snapshot includes recentRequests', () => {
    const m = new Metrics();
    m.recordRequest({ path: '/v1/chat/completions', status: 200 });
    const snap = m.snapshot();
    assert.ok(Array.isArray(snap.recentRequests));
    assert.strictEqual(snap.recentRequests[0].path, '/v1/chat/completions');
    assert.strictEqual(snap.recentRequests[0].status, 200);
  });
});
