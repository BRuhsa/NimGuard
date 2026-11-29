#!/usr/bin/env node
/**
 * NimGuard - application entry point.
 *
 * Wires together configuration, logging, metrics, scheduler, adaptive control,
 * upstream client, and proxy server. Handles graceful shutdown and optional
 * state persistence.
 */

import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadEnvFiles, loadConfig } from './config.js';
import { child, logFormat, setTextSink, resetTextSink } from './logger.js';
import { parseArgs, usage, readVersion, nearestFlag, resolveMode } from './cli.js';
import { colorEnabled, createStyler, padRight } from './terminal.js';
import { Metrics } from './metrics.js';
import { Scheduler } from './scheduler.js';
import { AdaptiveRateController } from './adaptive.js';
import { UpstreamClient } from './upstream.js';
import * as retry from './retry.js';
import { createProxy } from './proxy.js';
import { loadState, saveState } from './persistence.js';
import { heatmap } from './heatmap.js';
import { Dashboard } from './dashboard.js';

const logger = child({ component: 'app' });
const VERSION = readVersion();
const PROJECT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/**
 * Whether LISTEN_HOST binds to an external (non-loopback) interface.
 * Wildcard addresses (0.0.0.0, ::, empty) and any specific LAN/public IP
 * expose the proxy to the network; loopback addresses (127.*, ::1,
 * localhost) do not.
 * @param {string} host
 * @returns {boolean}
 */
export function isExternalListenHost(host) {
  const h = String(host || '').toLowerCase();
  if (h === '0.0.0.0' || h === '::' || h === '') return true;
  if (h === 'localhost' || h === '::1') return false;
  if (h.startsWith('127.')) return false;
  return true;
}

/**
 * Human-readable startup summary, printed once the server is listening,
 * only when logs are in text mode, and only when the banner is not quieted.
 * JSON output stays machine-parseable.
 * @param {object} config
 * @param {{quiet?: boolean, banner?: boolean}} [opts]
 */
function printBanner(config, { quiet = false, banner = true } = {}) {
  if (quiet || !banner) return;

  const styler = createStyler({ color: colorEnabled(process.stdout) });
  const wildcard = config.listenHost === '0.0.0.0' || config.listenHost === '::';
  const host = wildcard ? '127.0.0.1' : config.listenHost;
  const origin = `http://${host}:${config.listenPort}`;

  const rows = [
    ['Endpoint', `${origin}/v1`],
    ['Status', `${origin}/_/status`],
    ['Upstream', config.baseUrl],
    ['Rate budget', `${config.targetRpm} RPM target / ${config.effectiveRpmCeiling} effective ceiling`],
    ['Safety margin', `${config.assumedRpmCeiling} assumed − ${Math.round(config.safetyMargin * 100)}% margin`],
    ['Concurrency', `${config.maxInFlight} in flight · queue ${config.maxQueued}`],
    ['API key', 'configured (injected upstream; never logged)'],
    ['Logging', `${logFormat()} at ${config.logLevel}`],
    ['Persistence', config.persistenceEnabled ? config.persistencePath : 'disabled'],
  ];
  const labelWidth = Math.max(...rows.map(([label]) => label.length));

  const lines = [
    '',
    `${styler.bold(`NimGuard v${VERSION}`)}${styler.dim('  rate-limit proxy for NVIDIA NIM')}`,
    '',
    ...rows.map(([label, value]) => `  ${styler.cyan(padRight(label, labelWidth))}  ${value}`),
    '',
    styler.dim(`  Point your client at ${origin}/v1 with any non-empty API key placeholder.`),
    styler.dim('  Press Ctrl+C to stop.'),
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
 *
 * The restored adaptive rate is applied to the scheduler so pacing reflects
 * the persisted rate, and dispatch timestamps are restored so the rolling
 * window retains continuity across restarts (stale timestamps fall out of
 * the window on first use).
 * @param {string} persistencePath
 * @param {import('./metrics.js').Metrics} metrics
 * @param {import('./adaptive.js').AdaptiveRateController} adaptive
 * @param {import('./scheduler.js').Scheduler} scheduler
 */
async function restoreState(persistencePath, metrics, adaptive, scheduler) {
  try {
    const state = await loadState(persistencePath);
    if (!state) return;
    if (state.metrics) metrics.restore(state.metrics);
    if (state.adaptive) {
      // Restore through a dedicated method that re-clamps invariants so a
      // corrupted or hand-edited state file cannot program the scheduler
      // with an invalid rate (effectiveRpm above maxRpm, minRpm above
      // maxRpm).
      adaptive.restore(state.adaptive);
      // Apply the restored effective RPM to the scheduler so the rolling
      // window pacing reflects the persisted rate instead of starting fresh.
      adaptive.applyTo(scheduler);
    }
    if (Array.isArray(state.timestamps)) {
      scheduler.timestamps = state.timestamps
        .filter((ts) => Number.isFinite(ts))
        .sort((a, b) => a - b);
    }
    logger.info({ event: 'state_restored', source: persistencePath });
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn({ event: 'state_restore_failed', error: err.message });
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const stderrStyle = createStyler({ color: colorEnabled(process.stderr) });

  // Informational flags work without a valid .env or configuration.
  if (opts.help) {
    process.stdout.write(usage({ color: colorEnabled(process.stdout) }));
    return;
  }
  if (opts.version) {
    process.stdout.write(VERSION + '\n');
    return;
  }

  if (opts.errors.length > 0) {
    for (const message of opts.errors) {
      console.error(`${stderrStyle.red('error:')} ${message}`);
    }
    console.error(`${stderrStyle.dim('hint:')} run \`npm start -- --help\` to see the available options.`);
    process.exit(1);
  }

  if (opts.unknown.length > 0) {
    for (const arg of opts.unknown) {
      if (arg.startsWith('-')) {
        const suggestion = nearestFlag(arg);
        const suffix = suggestion ? ` — did you mean \`${suggestion}\`?` : '';
        console.error(`${stderrStyle.red('error:')} unknown option \`${arg}\`${suffix}`);
      } else {
        console.error(`${stderrStyle.red('error:')} unexpected argument \`${arg}\``);
      }
    }
    console.error(`${stderrStyle.dim('hint:')} run \`npm start -- --help\` to see the available options.`);
    process.exit(1);
  }

  // Load .env if present (optional; does not override existing env vars), then
  // apply CLI overrides directly so a flag beats both .env and the environment.
  loadEnvFiles({ projectRoot: PROJECT_ROOT, envFile: opts.envFile });
  for (const [key, value] of Object.entries(opts.overrides)) {
    process.env[key] = value;
  }

  // Resolve the presentation mode now that .env has been loaded, so an explicit
  // LOG_FORMAT is honored. The logger only knows text|json; the dashboard is a
  // text-mode presentation that owns the terminal's bottom region.
  const mode = resolveMode(opts, {
    tty: Boolean(process.stdout.isTTY),
    envFormat: process.env.LOG_FORMAT,
  });
  process.env.LOG_FORMAT = mode === 'json' ? 'json' : 'text';

  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error('\n' + stderrStyle.red(err.message) + '\n');
    console.error(`${stderrStyle.dim('hint:')} copy .env.example to .env, set NIM_API_KEY, then run \`npm start\` again.`);
    console.error(`${stderrStyle.dim('hint:')} \`npm start -- --help\` lists every setting and override flag.\n`);
    process.exit(1);
  }

  // Suspicious-but-legal key shapes (see config.js): surface them before the
  // first request rather than as an opaque gateway error later.
  for (const warning of config.warnings ?? []) {
    logger.warn({ event: 'config_warning', warning });
  }

  // The proxy injects NIM_API_KEY into every upstream request, so exposing it
  // on a network interface is a credential-exposure risk. Binding to an
  // external interface requires an explicit opt-in (ALLOW_NETWORK_BIND=true);
  // localhost (the default) is always allowed.
  if (isExternalListenHost(config.listenHost)) {
    logger.warn({
      event: 'network_bind_warning',
      listen: `${config.listenHost}:${config.listenPort}`,
      warning:
        'Binding to an external interface makes the API-key-injecting proxy remotely reachable. ' +
        'Bind to 127.0.0.1 unless you intend to expose it.',
    });
    if (process.env.ALLOW_NETWORK_BIND !== 'true') {
      console.error(
        `${stderrStyle.red('error:')} refusing to bind to external interface ${config.listenHost}: ` +
          'the proxy injects NIM_API_KEY into every upstream request and must not be exposed remotely. ' +
          'Set ALLOW_NETWORK_BIND=true to explicitly opt in to network binding.'
      );
      process.exit(1);
    }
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
    await restoreState(config.persistencePath, metrics, adaptive, scheduler);
  }

  // Interactive dashboard: a pinned bottom region holding the banner, live
  // counters, and the 30-second request heatmap. Log lines scroll above it
  // via the logger's text sink.
  // Non-TTY / --text / --json modes never create one.
  let dashboard = null;
  if (mode === 'dashboard') {
    dashboard = new Dashboard({
      config,
      metrics,
      scheduler,
      adaptive,
      heatmap,
      version: VERSION,
      onQuit: () => void shutdown('TUI'),
    });
  }

  const server = proxy.listen(config.listenPort, config.listenHost, () => {
    logger.info({
      event: 'listening',
      address: `${config.listenHost}:${config.listenPort}`,
    });
    if (dashboard) {
      // Route subsequent text log lines through the dashboard so they appear
      // above the pinned panel, then draw the panel itself.
      setTextSink((line) => dashboard.log(line));
      dashboard.start();
    } else if (logFormat() === 'text') {
      // --quiet suppresses the banner; --no-banner suppresses only the banner
      // (leaving the dashboard/text mode decision to resolveMode).
      printBanner(config, { quiet: opts.quiet, banner: opts.banner !== false });
    }
  });

  // Startup failures would otherwise crash as an unhandled 'error' event.
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n${stderrStyle.red('error:')} port ${config.listenPort} is already in use on ${config.listenHost}.`);
      console.error(`${stderrStyle.dim('hint:')} stop the other process, or pass \`--port <n>\` (or set LISTEN_PORT).\n`);
      process.exit(1);
    }
    if (err.code === 'EACCES') {
      console.error(`\n${stderrStyle.red('error:')} permission denied binding ${config.listenHost}:${config.listenPort}.`);
      console.error(`${stderrStyle.dim('hint:')} choose a port above 1024 via \`--port <n>\` (or LISTEN_PORT).\n`);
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

    resetTextSink();
    if (dashboard) {
      dashboard.stop();
      dashboard = null;
    }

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
          // Dispatch timestamps are restored on startup so the rolling window
          // retains rate-budget continuity across restarts (stale timestamps
          // are evicted on first use). Queued/in-flight requests are not saved.
          const state = {
            timestamps: [...scheduler.timestamps],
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

// Only run the entry point when this module is executed directly (e.g.
// `node src/index.js`), not when imported by the test suite. Compare canonical
// paths so symlinked or junctioned installs (such as `npm link` on Windows)
// still count as direct execution.
function isDirectExecution() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return realpathSync(process.argv[1]) === realpathSync(self);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(self);
  }
}

if (isDirectExecution()) {
  main().catch((err) => {
    console.error(`Fatal startup error: ${err.message}`);
    process.exit(1);
  });
}

export { buildComponents, restoreState };
