/**
 * nimvidia-limiter — application entry point.
 *
 * Wires together configuration, logging, metrics, scheduler, adaptive control,
 * upstream client, and proxy server. Handles graceful shutdown and optional
 * state persistence.
 */

import { loadDotEnv, loadConfig } from './config.js';
import { child } from './logger.js';
import { Metrics } from './metrics.js';
import { Scheduler } from './scheduler.js';
import { AdaptiveRateController } from './adaptive.js';
import { UpstreamClient } from './upstream.js';
import * as retry from './retry.js';
import { createProxy } from './proxy.js';
import { loadState, saveState } from './persistence.js';

const logger = child({ component: 'app' });

/**
 * Build all runtime components from configuration.
 * @param {object} config
 * @returns {object}
 */
function buildComponents(config) {
  const metrics = new Metrics();
  const scheduler = new Scheduler({
    targetRpm: config.targetRpm,
    maxInFlight: config.maxInFlight,
    maxQueued: config.maxQueued,
    windowMs: 60000,
  });
  const adaptive = new AdaptiveRateController({
    targetRpm: config.targetRpm,
    maxRpm: config.assumedRpmCeiling,
  });
  const upstream = new UpstreamClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    requestTimeoutMs: config.requestTimeoutMs,
  });
  const proxy = createProxy({
    config,
    scheduler,
    adaptive,
    retry,
    upstream,
    metrics,
    logger,
  });
  return { metrics, scheduler, adaptive, upstream, proxy };
}

/**
 * Restore persisted metrics/adaptive state (safe-to-resume only).
 * Queued/in-flight requests are intentionally NOT restored, since it is
 * uncertain whether the upstream completed them after a crash.
 */
async function restoreState(persistencePath, metrics, adaptive) {
  try {
    const state = await loadState(persistencePath);
    if (!state) return;
    if (state.metrics) Object.assign(metrics, state.metrics);
    if (state.adaptive) Object.assign(adaptive, state.adaptive);
    logger.info({ event: 'state_restored', source: persistencePath });
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn({ event: 'state_restore_failed', error: err.message });
    }
  }
}

async function main() {
  // Load .env if present (optional; does not override existing env vars).
  loadDotEnv('.env');

  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(`Configuration error: ${err.message}`);
    process.exit(1);
  }

  logger.info({
    event: 'starting',
    version: '0.1.0',
    listen: `${config.listenHost}:${config.listenPort}`,
    upstream: config.baseUrl,
    targetRpm: config.targetRpm,
    assumedCeiling: config.assumedRpmCeiling,
  });

  const { metrics, scheduler, adaptive, proxy } = buildComponents(config);

  // Restore safe state if persistence is enabled.
  if (config.persistenceEnabled) {
    await restoreState(config.persistencePath, metrics, adaptive);
  }

  const server = proxy.listen(config.listenPort, config.listenHost, () => {
    logger.info({
      event: 'listening',
      address: `${config.listenHost}:${config.listenPort}`,
    });
  });

  let shuttingDown = false;

  /**
   * Graceful shutdown: stop accepting new connections, let in-flight requests
   * complete, persist state, then exit.
   */
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ event: 'shutting_down', signal });

    return new Promise((resolve) => {
      server.close(() => {
        logger.info({ event: 'server_closed' });
        resolve();
      });
      // Safety net: force exit if shutdown hangs.
      setTimeout(() => resolve(), 10000).unref?.();
    }).then(async () => {
      // Persist safe state (not queued/in-flight requests).
      if (config.persistenceEnabled) {
        try {
          const state = {
            timestamps: [], // intentionally empty; conservative on restart
            metrics: metrics.snapshot(),
            adaptive: adaptive.snapshot(),
          };
          await saveState(config.persistencePath, state);
          logger.info({ event: 'state_saved', target: config.persistencePath });
        } catch (err) {
          logger.warn({ event: 'state_save_failed', error: err.message });
        }
      }
      process.exit(0);
    });
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  process.on('unhandledRejection', (err) => {
    logger.error({
      event: 'unhandled_rejection',
      error: err && err.message ? err.message : String(err),
    });
  });
}

main().catch((err) => {
  console.error(`Fatal startup error: ${err.message}`);
  process.exit(1);
});
