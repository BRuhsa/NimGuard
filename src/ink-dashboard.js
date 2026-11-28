import React from 'react';
import { Box, Text, useApp, useInput, useStdout } from 'ink';

const e = React.createElement;

export function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}

export function formatCooldown(ms) {
  if (!(ms > 0)) return '0s';
  return ms >= 10000 ? `${Math.round(ms / 1000)}s` : `${(ms / 1000).toFixed(1)}s`;
}

function progressBar(value, max, width = 12) {
  const ratio = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  const filled = Math.round(ratio * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

function Metric({ label, value, color, emphasis = false }) {
  return e(Box, null,
    e(Text, { dimColor: true }, `${label} `),
    e(Text, { bold: emphasis, color }, value)
  );
}

function StatCard({ label, value, detail, color, ratio }) {
  return e(Box, {
    flexDirection: 'column',
    flexGrow: 1,
    borderStyle: 'round',
    borderColor: 'gray',
    paddingX: 1,
  },
  e(Text, { dimColor: true, bold: true }, label),
  e(Text, { bold: true, color }, value),
  e(Text, { color: color || 'cyan' }, progressBar(ratio, 1)),
  e(Text, { dimColor: true, wrap: 'truncate' }, detail));
}

export function shouldQuitInput(input, key = {}) {
  return Boolean(input === 'q' || input === 'Q' || key.escape || (key.ctrl && input === 'c'));
}

function Heatmap({ heatmap, columns = 30 }) {
  const series = typeof heatmap?.series === 'function' ? heatmap.series() : [];
  const displayLength = Math.max(1, Math.min(30, columns));
  const padded = [
    ...new Array(Math.max(0, displayLength - series.length)).fill(0),
    ...series.slice(-displayLength),
  ];

  const cells = padded.map((count, index) => {
    if (count >= 5) return e(Text, { key: `h-${index}-r`, color: 'red' }, '█');
    if (count >= 3) return e(Text, { key: `h-${index}-y`, color: 'yellow' }, '█');
    if (count >= 1) return e(Text, { key: `h-${index}-g`, color: 'green' }, '█');
    return e(Text, { key: `h-${index}-d`, dimColor: true }, '░');
  });

  const peak = series.length > 0 ? Math.max(...series) : 0;
  const total = series.reduce((sum, count) => sum + count, 0);
  const windowSeconds = heatmap?.windowSeconds || series.length || 10;

  return e(Box, { flexDirection: 'column' },
    e(Text, { bold: true }, 'Requests / sec'),
    e(Box, null, ...cells),
    e(Text, { dimColor: true }, `${total} total · ${peak} peak/s · ${windowSeconds}-second window`),
    e(Text, { dimColor: true }, 'idle ░  1-2 █  3-4 █  5+ █')
  );
}

function CompactDashboard({ state, version, startedAt, logLines, columns, rows }) {
  const cfg = state.config || {};
  const scheduler = state.scheduler || {};
  const adaptive = state.adaptive || {};
  const metrics = state.metrics || {};
  const wildcard = cfg.listenHost === '0.0.0.0' || cfg.listenHost === '::';
  const host = wildcard ? '127.0.0.1' : cfg.listenHost;
  const origin = `http://${host}:${cfg.listenPort}`;
  const effectiveRpm = adaptive.effectiveRpm ?? cfg.targetRpm ?? 0;
  const targetRpm = cfg.targetRpm ?? effectiveRpm;
  const maxInFlight = cfg.maxInFlight ?? scheduler.maxInFlight ?? 0;
  const maxQueued = cfg.maxQueued ?? scheduler.maxQueued ?? 0;
  const cooldown = formatCooldown(scheduler.cooldownRemainingMs || 0);
  const displayCells = Math.max(8, Math.min(30, columns - 42));
  const logLimit = Math.max(0, Math.min(3, rows - 21));
  const logs = logLimit === 0 ? [] : logLines.slice(-logLimit);
  const footer = columns < 72
    ? 'q quit · Esc quit · Ctrl+C quit'
    : 'q quit · Esc quit · Ctrl+C quit · live · refreshes every second';

  if (rows < 20) {
    return e(Box, { flexDirection: 'column', width: '100%' },
      e(Box, { flexDirection: 'row', justifyContent: 'space-between' },
        e(Text, { bold: true, color: 'cyan' }, `NimGuard v${version}`),
        e(Text, { bold: true, color: 'green' }, '● RUNNING')
      ),
      e(Text, { wrap: 'truncate' }, `${origin}/v1 · ${cfg.baseUrl || 'upstream not configured'}`),
      e(Text, { wrap: 'truncate' },
        `${effectiveRpm}/${targetRpm} RPM · ${scheduler.inFlight || 0}/${maxInFlight} active · ` +
        `${scheduler.queueDepth || 0}/${maxQueued} queued · ${metrics.status429 || 0} throttles`),
      e(Heatmap, { heatmap: state.heatmap, columns: displayCells }),
      e(Text, { dimColor: true },
        `${metrics.attempts || 0} attempts · ${metrics.completions || 0} completed · ${metrics.failures || 0} failed`),
      e(Text, { wrap: 'truncate' }, logs[0] || 'Waiting for activity...'),
      e(Text, { dimColor: true }, footer)
    );
  }

  return e(Box, { flexDirection: 'column', width: '100%' },
    e(Box, { flexDirection: 'row', justifyContent: 'space-between' },
      e(Text, { bold: true, color: 'cyan' }, `NimGuard v${version}`),
      e(Text, { bold: true, color: 'green' }, '● RUNNING')
    ),
    e(Text, { wrap: 'truncate' }, `API       ${origin}/v1`),
    e(Text, { dimColor: true, wrap: 'truncate' }, `STATUS    ${origin}/_/status`),
    e(Text, { dimColor: true, wrap: 'truncate' }, `UPSTREAM  ${cfg.baseUrl || 'not configured'}`),
    e(Box, { marginTop: 1, flexDirection: 'column' },
      e(Text, { bold: true, color: 'cyan' }, 'Live state'),
      e(Text, null,
        e(Text, { dimColor: true }, 'Rate '),
        e(Text, { bold: true, color: effectiveRpm < targetRpm ? 'yellow' : 'green' },
          `${effectiveRpm} / ${targetRpm} RPM`),
        e(Text, { dimColor: true }, `  ·  In flight ${scheduler.inFlight || 0}/${maxInFlight}`)
      ),
      e(Text, null,
        e(Text, { dimColor: true }, 'Queued '),
        e(Text, { color: (scheduler.queueDepth || 0) > 0 ? 'yellow' : undefined },
          `${scheduler.queueDepth || 0}/${maxQueued}`),
        e(Text, { dimColor: true },
          `  ·  429s ${metrics.status429 || 0}  ·  Retries ${metrics.retries || 0}`)
      ),
      e(Text, { dimColor: true, wrap: 'truncate' },
        `Latency ${Math.round(metrics.averageLatencyMs || 0)}ms  ·  Cooldown ${cooldown}  ·  ` +
        `Persistence ${cfg.persistenceEnabled ? 'on' : 'off'}  ·  Up ${formatDuration(Date.now() - startedAt)}`)
    ),
    e(Box, { marginTop: 1, flexDirection: 'column' },
      e(Heatmap, { heatmap: state.heatmap, columns: displayCells }),
      e(Text, { dimColor: true },
        `${metrics.attempts || 0} attempts · ${metrics.completions || 0} completed · ` +
        `${metrics.failures || 0} failed`)
    ),
    e(Box, { marginTop: 1, flexDirection: 'column' },
      e(Text, { bold: true, color: 'cyan' }, 'Recent logs'),
      logs.length === 0
        ? e(Text, { dimColor: true }, 'Waiting for activity...')
        : logs.map((line, index) => e(Text, {
          key: `${index}-${line}`,
          wrap: 'truncate',
        }, line))
    ),
    e(Box, { marginTop: 1 },
      e(Text, { dimColor: true }, footer)
    )
  );
}

export function NimGuardApp({
  getSnapshot,
  version,
  startedAt,
  logLines,
  onQuit,
}) {
  const { stdout } = useStdout();
  const { exit } = useApp();
  const columns = stdout?.columns || 80;
  const rows = stdout?.rows || 24;
  const compact = columns < 100 || rows < 28;

  useInput((input, key) => {
    if (shouldQuitInput(input, key)) {
      if (typeof onQuit === 'function') onQuit();
      exit();
    }
  });

  const state = getSnapshot();
  if (compact) {
    return e(CompactDashboard, { state, version, startedAt, logLines, columns, rows });
  }

  const cfg = state.config || {};
  const scheduler = state.scheduler || {};
  const adaptive = state.adaptive || {};
  const metrics = state.metrics || {};
  const wildcard = cfg.listenHost === '0.0.0.0' || cfg.listenHost === '::';
  const host = wildcard ? '127.0.0.1' : cfg.listenHost;
  const origin = `http://${host}:${cfg.listenPort}`;
  const effectiveRpm = adaptive.effectiveRpm ?? cfg.targetRpm ?? 0;
  const targetRpm = cfg.targetRpm ?? effectiveRpm;
  const maxInFlight = cfg.maxInFlight ?? scheduler.maxInFlight ?? 0;
  const maxQueued = cfg.maxQueued ?? scheduler.maxQueued ?? 0;
  const queuePressure = maxQueued > 0 && (scheduler.queueDepth || 0) >= maxQueued * 0.75;
  const cooldown = formatCooldown(scheduler.cooldownRemainingMs || 0);
  const logLimit = Math.max(1, Math.min(5, Math.floor((rows - 20) / 2)));
  const logs = logLines.slice(-logLimit);

  return e(Box, { flexDirection: 'column', width: '100%' },
    e(Box, {
      borderStyle: 'round',
      borderColor: 'cyan',
      flexDirection: 'column',
      paddingX: 1,
      marginBottom: 1,
    },
    e(Box, { flexDirection: 'row', justifyContent: 'space-between' },
      e(Text, { bold: true, color: 'cyan' }, `NimGuard v${version} · NVIDIA NIM proxy`),
      e(Box, null,
        e(Text, { color: 'green', bold: true }, '● RUNNING'),
        e(Text, { dimColor: true }, `  ${formatDuration(Date.now() - startedAt)}`)
      )
    ),
    e(Box, { flexDirection: 'row', justifyContent: 'space-between' },
      e(Text, { bold: true }, `API  ${origin}/v1`),
      e(Text, { dimColor: true }, `STATUS  ${origin}/_/status`)
    ),
    e(Text, { dimColor: true, wrap: 'truncate' }, `UPSTREAM  ${cfg.baseUrl || 'not configured'}`)
    ),

    e(Box, { flexDirection: 'row', marginBottom: 1 },
      e(StatCard, {
        label: 'RATE BUDGET',
        value: `${effectiveRpm} / ${targetRpm} RPM`,
        detail: `Ceiling ${cfg.effectiveRpmCeiling ?? cfg.assumedRpmCeiling ?? targetRpm} RPM`,
        color: effectiveRpm < targetRpm ? 'yellow' : 'green',
        ratio: targetRpm > 0 ? effectiveRpm / targetRpm : 0,
      }),
      e(Box, { width: 1 }),
      e(StatCard, {
        label: 'CAPACITY',
        value: `${scheduler.inFlight || 0} / ${maxInFlight} active`,
        detail: `${scheduler.queueDepth || 0} / ${maxQueued} queued`,
        color: queuePressure ? 'yellow' : 'cyan',
        ratio: maxInFlight > 0 ? (scheduler.inFlight || 0) / maxInFlight : 0,
      }),
      e(Box, { width: 1 }),
      e(StatCard, {
        label: 'TRAFFIC',
        value: `${metrics.attempts || 0} attempts`,
        detail: `${metrics.status429 || 0} throttles · ${metrics.retries || 0} retries`,
        color: metrics.status429 ? 'yellow' : 'green',
        ratio: 1,
      })
    ),

    e(Box, { flexDirection: 'row', marginBottom: 1 },
      e(Box, {
        flexDirection: 'column',
        flexGrow: 1,
        borderStyle: 'round',
        borderColor: 'gray',
        paddingX: 1,
      },
      e(Text, { bold: true }, 'Live state'),
      e(Metric, { label: 'Avg latency', value: `${Math.round(metrics.averageLatencyMs || 0)}ms` }),
      e(Metric, {
        label: 'Cooldown',
        value: cooldown,
        color: cooldown === '0s' ? undefined : 'yellow',
        emphasis: cooldown !== '0s',
      }),
      e(Metric, { label: 'Completed', value: String(metrics.completions || 0), color: 'green' }),
      e(Metric, { label: 'Failed', value: String(metrics.failures || 0), color: metrics.failures ? 'red' : undefined }),
      e(Metric, { label: 'Persistence', value: cfg.persistenceEnabled ? 'on' : 'off' })
      ),
      e(Box, { width: 1 }),
      e(Box, {
        flexDirection: 'column',
        flexGrow: 2,
        borderStyle: 'round',
        borderColor: 'gray',
        paddingX: 1,
      },
      e(Heatmap, { heatmap: state.heatmap, columns: 30 })
      )
    ),

    e(Box, {
      flexDirection: 'column',
      borderStyle: 'round',
      borderColor: 'gray',
      paddingX: 1,
      marginBottom: 1,
    },
    e(Box, { flexDirection: 'row', justifyContent: 'space-between' },
      e(Text, { bold: true }, 'Recent logs'),
      e(Text, { dimColor: true }, `${logLines.length} buffered`)
    ),
    logs.length === 0
      ? e(Text, { dimColor: true }, 'Waiting for activity...')
      : logs.map((line, index) => e(Text, {
        key: `${index}-${line}`,
        wrap: 'truncate',
      }, line))
    ),

    e(Text, { dimColor: true }, 'q quit · Esc quit · Ctrl+C quit · live · refreshes every second')
  );
}
