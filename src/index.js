/**
 * nimvidia-limiter — application entry point.
 *
 * Wires together configuration, logging, metrics, scheduler, adaptive control,
 * upstream client, and proxy server. Handles graceful shutdown and optional
 * state persistence.
 */

import { loadDotEnv, loadConfig } from './config.js';
import { child, logFormat } from './logger.js';
import { parseArgs, usage, readVersion } from './cli.js';
import { Metrics } from './metrics.js';
import { Scheduler } from './scheduler.js';
import { AdaptiveRateController } from './adaptive.js';
import { UpstreamClient } from './upstream.js';
import * as retry from './retry.js';
import { createProxy } from './proxy.js';
import { loadState, saveState } from './persistence.js';

const logger = child({ component: 'app' });
const VERSION = readVersion();

/**
 * Human-readable startup summary, printed once the server is listening and
 * only when logs are in text mode (JSON output stays machine-parseable).
 * @param {object} config
 */
function printBanner(config) {
  const wildcard = config.listenHost === '0.0.0.0' || config.listenHost === '::';
  const host = wildcard ? '127.0.0.1' : config.listenHost;
  const origin = `http://${host}:${config.listenPort}`;
  const lines = [
    '',
    `nimvidia-limiter v${VERSION} — rate-limit proxy for NVIDIA NIM`,
    '',
    `  Endpoint      ${origin}/v1`,
    `  Status        ${origin}/_/status`,
    `  Upstream      ${config.baseUrl}`,
    `  Rate budget   ${config.targetRpm} RPM target / ${config.effectiveRpmCeiling} effective ` +
      `ceiling (${config.assumedRpmCeiling} assumed − ${Math.round(config.safetyMargin * 100)}% margin) · ` +
      `${config.maxInFlight} in flight · queue ${config.maxQueued}`,
    '  API key       configured (injected upstream; never logged)',
    `  Logging       ${logFormat()} at ${config.logLevel} — pass --json for one JSON object per line`,
    `  Persistence   ${config.persistenceEnabled ? config.persistencePath : 'disabled'}`,
    '',
    '  Point your client at the Endpoint above:',
    `  base URL ${origin}/v1, API key any non-empty placeholder.`,
    '',
    '  Press Ctrl+C to stop.',
    '',
  ];
  process.stdout.write(lines.join('\n'));
}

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
    // The safety margin keeps the effective rate below the assumed quota, so
    // the adaptive controller may only raise the rate up to that ceiling.
    maxRpm: config.effectiveRpmCeiling ?? config.assumedRpmCeiling,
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
    if (state.metrics) metrics.restore(state.metrics);
    if (state.adaptive) Object.assign(adaptive, state.adaptive);
    logger.info({ event: 'state_restored', source: persistencePath });
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn({ event: 'state_restore_failed', error: err.message });
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  // Informational flags work without a valid .env or configuration.
  if (opts.help) {
    process.stdout.write(usage());
    return;
  }
  if (opts.version) {
    process.stdout.write(VERSION + '\n');
    return;
  }
  if (opts.unknown.length > 0) {
    const plural = opts.unknown.length > 1 ? 's' : '';
    console.error(`Unknown option${plural}: ${opts.unknown.join(', ')}`);
    console.error('Run `node src/index.js --help` to see the available options.');
    process.exit(1);
  }

  // Flags win over LOG_FORMAT in .env, so `npm start -- --json` is predictable.
  if (opts.json) process.env.LOG_FORMAT = 'json';
  else if (opts.text) process.env.LOG_FORMAT = 'text';

  // Load .env if present (optional; does not override existing env vars).
  loadDotEnv('.env');

  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error('\n' + err.message + '\n');
    console.error('Fix: copy .env.example to .env, set NIM_API_KEY, then run `npm start` again.');
    console.error('     `node src/index.js --help` lists every setting.\n');
    process.exit(1);
  }

  // Suspicious-but-legal key shapes (see config.js): surface them before the
  // first request rather than as an opaque gateway error later.
  for (const warning of config.warnings ?? []) {
    logger.warn({ event: 'config_warning', warning });
  }

  logger.info({
    event: 'starting',
    version: VERSION,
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
    if (logFormat() === 'text') printBanner(config);
  });

  // Startup failures would otherwise crash as an unhandled 'error' event.
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\nPort ${config.listenPort} is already in use on ${config.listenHost}.`);
      console.error('Stop the other process, or set LISTEN_PORT in .env to a free port.\n');
      process.exit(1);
    }
    if (err.code === 'EACCES') {
      console.error(`\nPermission denied binding ${config.listenHost}:${config.listenPort}.`);
      console.error('Choose a port above 1024 via LISTEN_PORT in .env.\n');
      process.exit(1);
    }
    logger.error({ event: 'listen_failed', error: err });
    process.exit(1);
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
