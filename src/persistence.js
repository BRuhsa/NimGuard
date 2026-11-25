/**
 * Optional persistence of rate-accounting state.
 *
 * Persists only safe-to-resume information: dispatch timestamps (so the
 * rolling-window rate limiter retains continuity across restarts), metrics
 * counters, and adaptive controller state.
 *
 * Queued/in-flight requests are NOT persisted: after a crash it is uncertain
 * whether the upstream completed them, so they must not be blindly replayed.
 * Callers must resubmit those requests themselves.
 */

import fs from 'node:fs/promises';

const STATE_VERSION = 1;

/**
 * Load persisted state, or return null if none / unreadable.
 * @param {string} path
 * @returns {Promise<object|null>}
 */
export async function loadState(path) {
  try {
    const text = await fs.readFile(path, 'utf8');
    const parsed = JSON.parse(text);
    if (!parsed || parsed.version !== STATE_VERSION) return null;
    return parsed.state;
  } catch (err) {
    // A missing or unreadable/corrupt state file is treated as "no state":
    // a bad persistence file must never disrupt startup.
    if (err.code === 'ENOENT') return null;
    return null;
  }
}

/**
 * Save state atomically (write to temp, then rename).
 * @param {string} path
 * @param {object} state
 * @returns {Promise<void>}
 */
export async function saveState(path, state) {
  const payload = { version: STATE_VERSION, timestamp: Date.now(), state };
  const tmp = path + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
  await fs.rename(tmp, path);
}
