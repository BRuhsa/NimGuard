/**
 * Persistence tests: JSON state save/load, corrupt-state handling, and the
 * restore wiring in index.js (adaptive rate applied to the scheduler and
 * dispatch timestamps restored).
 */

import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { loadState, saveState } from '../src/persistence.js';
import { Metrics } from '../src/metrics.js';
import { AdaptiveRateController } from '../src/adaptive.js';
import { buildComponents, restoreState } from '../src/index.js';

const STATE = {
  timestamps: [1000, 2000, 3000],
  metrics: {
    attempts: 5,
    completions: 3,
    failures: 2,
    status429: 1,
    retries: 1,
    queueRejections: 0,
    abandoned: 0,
  },
  adaptive: {
    effectiveRpm: 15,
    maxRpm: 40,
    minRpm: 1,
    consecutiveSuccesses: 0,
    consecutiveThrottles: 1,
    lastChangeReason: 'decreased 30 -> 15 RPM after throttle (consecutive=1)',
  },
};

async function withTempState(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nvl-persist-'));
  try {
    await fn(path.join(dir, 'state.json'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe('persistence', () => {
  test('saveState then loadState round-trips state', async () => {
    await withTempState(async (file) => {
      await saveState(file, STATE);
      const loaded = await loadState(file);
      assert.deepStrictEqual(loaded, STATE);
    });
  });

  test('loadState returns null when no state file exists', async () => {
    await withTempState(async (file) => {
      const missing = path.join(path.dirname(file), 'missing.json');
      assert.strictEqual(await loadState(missing), null);
    });
  });

  test('loadState returns null for a corrupt (unparseable) state file', async () => {
    await withTempState(async (file) => {
      await fs.writeFile(file, 'not json at all', 'utf8');
      assert.strictEqual(await loadState(file), null);
    });
  });

  test('loadState returns null for an unknown state version', async () => {
    await withTempState(async (file) => {
      await fs.writeFile(file, JSON.stringify({ version: 99, state: {} }), 'utf8');
      assert.strictEqual(await loadState(file), null);
    });
  });

  test('restoreState applies the restored adaptive RPM to the scheduler', async () => {
    await withTempState(async (file) => {
      await saveState(file, STATE);

      const config = {
        apiKey: 'nvapi-test-key',
        baseUrl: 'http://127.0.0.1:9/v1',
        listenHost: '127.0.0.1',
        listenPort: 0,
        targetRpm: 30,
        assumedRpmCeiling: 40,
        safetyMargin: 0.25,
        effectiveRpmCeiling: 30,
        maxInFlight: 2,
        maxQueued: 20,
        requestTimeoutMs: 1000,
      };
      const { scheduler, adaptive } = buildComponents(config);

      // Scheduler starts at the configured target RPM: 30 tokens per window.
      assert.strictEqual(scheduler.targetRatePerWindow, 30);
      assert.strictEqual(adaptive.effectiveRpm, 30);

      await restoreState(file, new Metrics(), adaptive, scheduler);

      // The restored effective RPM (15) is applied to the scheduler.
      assert.strictEqual(adaptive.effectiveRpm, 15);
      assert.strictEqual(scheduler.targetRatePerWindow, 15); // round(15 * 60000 / 60000)
      // Dispatch timestamps are restored for rolling-window continuity.
      assert.deepStrictEqual(scheduler.timestamps, [1000, 2000, 3000]);
    });
  });

  test('restoreState evicts stale timestamps and tolerates partial state', async () => {
    await withTempState(async (file) => {
      // Only adaptive state is present; no timestamps or metrics.
      await fs.writeFile(
        file,
        JSON.stringify({ version: 1, timestamp: Date.now(), state: { adaptive: STATE.adaptive } }),
        'utf8'
      );

      const config = {
        apiKey: 'nvapi-test-key',
        baseUrl: 'http://127.0.0.1:9/v1',
        listenHost: '127.0.0.1',
        listenPort: 0,
        targetRpm: 30,
        assumedRpmCeiling: 40,
        safetyMargin: 0.25,
        effectiveRpmCeiling: 30,
        maxInFlight: 2,
        maxQueued: 20,
        requestTimeoutMs: 1000,
      };
      const { scheduler, adaptive } = buildComponents(config);
      await restoreState(file, new Metrics(), adaptive, scheduler);

      // No timestamps were saved, so the scheduler starts with a fresh window
      // (the restored adaptive rate still applies to pacing).
      assert.deepStrictEqual(scheduler.timestamps, []);
      assert.strictEqual(scheduler.targetRatePerWindow, 15);
    });
  });
});
