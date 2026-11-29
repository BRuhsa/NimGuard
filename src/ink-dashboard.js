import React, { useState } from 'react';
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

// One-eighth block sparkline: ▁ (lowest) through █ (highest).
const SPARKLINE = '▁▂▃▄▅▆▇█';

export function sparkline(values) {
  const samples = Array.isArray(values) ? values : [];
  if (samples.length === 0) return '';
  const max = Math.max(...samples);
  if (max <= 0) return SPARKLINE[0].repeat(samples.length);
  return samples.map((v) => {
    const idx = Math.min(7, Math.floor((Number(v) / max) * 8));
    return SPARKLINE[idx];
  }).join('');
}

/** p-th percentile of a numeric sample set (null when empty). */
export function percentile(values, p) {
  const samples = Array.isArray(values)
    ? values.filter((v) => Number.isFinite(v)).slice().sort((a, b) => a - b)
    : [];
  if (samples.length === 0) return null;
  const idx = Math.min(samples.length - 1, Math.max(0, Math.ceil(p * samples.length) - 1));
  return samples[idx];
}

/**
 * Derive an at-a-glance health status from the current snapshot.
 * @param {object} s
 * @returns {{label: string, color: string}}
 */
export function healthStatus({
  status429 = 0,
  inCooldown = false,
  averageLatencyMs = 0,
  queueDepth = 0,
  maxQueued = 0,
} = {}) {
  const critical =
    status429 > 0 ||
    inCooldown ||
    averageLatencyMs > 15000 ||
    (maxQueued && queueDepth >= maxQueued);
  if (critical) return { label: 'UNHEALTHY', color: 'red' };
  const degraded =
    averageLatencyMs > 8000 ||
    (maxQueued && queueDepth >= Math.max(1, Math.floor(maxQueued * 0.75)));
  if (degraded) return { label: 'DEGRADED', color: 'yellow' };
  return { label: 'HEALTHY', color: 'green' };
}

// Fixed-width label column so metric values align vertically like a table.
const LABEL_WIDTH = 13;
const BAR_WIDTH = 12;

/** Full-width dim horizontal rule used as a section divider. */
function Divider({ columns }) {
  return e(Text, { dimColor: true }, '─'.repeat(Math.max(0, Math.floor(columns))));
}

function Metric({ label, value, color, emphasis = false }) {
  return e(Box, { flexDirection: 'row' },
    e(Box, { width: LABEL_WIDTH }, e(Text, { dimColor: true }, label)),
    e(Text, { bold: emphasis, color }, String(value))
  );
}

// Progress bar: filled blocks colored by pressure (green → yellow → red).
function Bar({ used, max, width = BAR_WIDTH }) {
  const ratio = max > 0 ? Math.max(0, Math.min(1, used / max)) : 0;
  const filled = Math.round(ratio * width);
  const color = ratio >= 1 ? 'red' : ratio >= 0.75 ? 'yellow' : 'green';
  return e(Box, { flexDirection: 'row' },
    e(Text, { color }, '█'.repeat(filled)),
    e(Text, { dimColor: true }, '░'.repeat(Math.max(0, width - filled)))
  );
}

function BarMetric({ label, used, max, suffix = '', width = BAR_WIDTH }) {
  const u = Math.max(0, Math.floor(Number(used) || 0));
  const m = Math.max(0, Math.floor(Number(max) || 0));
  return e(Box, { flexDirection: 'row', alignItems: 'center' },
    e(Box, { width: LABEL_WIDTH }, e(Text, { dimColor: true }, label)),
    e(Bar, { used: u, max: m, width }),
    e(Text, { dimColor: true }, ` ${u}/${m}${suffix}`)
  );
}

export function shouldQuitInput(input, key = {}) {
  return Boolean(input === 'q' || input === 'Q' || key.escape || (key.ctrl && input === 'c'));
}

function HealthBadge({ health }) {
  return e(Text, { bold: true, color: health.color }, `● ${health.label}`);
}

function Header({ version, origin, cfg, health, rate, rateColor, ceiling, uptime, paused, narrow }) {
  return e(Box, { borderStyle: 'double', borderColor: 'cyan', flexDirection: 'column', paddingX: 1 },
    e(Box, { flexDirection: 'row', alignItems: 'center' },
      e(Box, { flexDirection: 'column' },
        e(Text, { bold: true, color: 'cyan' }, `NimGuard v${version}`),
        e(Text, { dimColor: true }, 'Local rate-limit proxy for NVIDIA NIM')
      ),
      // flexGrow spacer pushes the badge to the right edge (justifyContent
      // spaceBetween is not honored by this Ink/Yoga build).
      e(Box, { flexGrow: 1 }),
      paused ? e(Text, { bold: true, color: 'yellow' }, '⏸ PAUSED  ') : null,
      e(HealthBadge, { health }),
      e(Text, { dimColor: true }, `   up ${uptime}`)
    ),
    e(Box, { flexDirection: narrow ? 'column' : 'row', marginTop: 1 },
      e(Box, { flexDirection: 'column', flexGrow: 1 },
        e(Metric, { label: 'Endpoint', value: `${origin}/v1`, color: 'cyan', emphasis: true }),
        e(Metric, { label: 'Status', value: `${origin}/_/status` }),
        e(Metric, { label: 'Upstream', value: cfg.baseUrl || '' })
      ),
      !narrow ? e(Text, null, ' ') : null,
      e(Box, { flexDirection: 'column' },
        e(Metric, { label: 'Rate', value: rate, color: rateColor, emphasis: true }),
        e(Metric, { label: 'Ceiling', value: `${ceiling} RPM` })
      )
    )
  );
}

// At-a-glance strip: pressure bars and key ratios with explicit units.
// A definite numeric width is required so the flexGrow spacers distribute
// free space (a shrink-wrapped parent leaves them zero width).
function StatStrip({ columns, rateUsed, rateMax, inFlight, maxInFlight, queueDepth, maxQueued, successPct, p95 }) {
  const successColor = successPct === null ? undefined : successPct >= 95 ? 'green' : successPct >= 80 ? 'yellow' : 'red';
  const p95Color = p95 === null ? undefined : p95 > 8000 ? 'red' : p95 > 4000 ? 'yellow' : undefined;
  return e(Box, { flexDirection: 'column', width: columns },
    e(Box, { flexDirection: 'row' },
      e(BarMetric, { label: 'Rate', used: rateUsed, max: rateMax, suffix: ' RPM' }),
      e(Box, { flexGrow: 1 }),
      e(BarMetric, { label: 'In flight', used: inFlight, max: maxInFlight })
    ),
    e(Box, { flexDirection: 'row', marginTop: 1 },
      e(BarMetric, { label: 'Queue', used: queueDepth, max: maxQueued }),
      e(Box, { flexGrow: 1 }),
      e(Metric, {
        label: 'Success',
        value: successPct === null ? '–' : `${successPct}%`,
        color: successColor,
      }),
      e(Box, { width: 2 }),
      e(Metric, {
        label: 'p95',
        value: p95 === null ? '–' : `${Math.round(p95)}ms`,
        color: p95Color,
      })
    )
  );
}

function Heatmap({ heatmap, maxCells }) {
  const { stdout } = useStdout();
  const columns = stdout?.columns || 80;
  const series = typeof heatmap?.series === 'function' ? heatmap.series() : [];
  // Show the whole window (one cell per second), capped so the row fits the
  // terminal on narrow screens.
  const windowSeconds = Math.max(1, Math.floor(heatmap?.windowSeconds || series.length || 30));
  const displayLength = Math.max(10, Math.min(windowSeconds, maxCells ?? columns - 12));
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
  // Time axis: mark the oldest and newest cell so the graph is anchored.
  const nowMark = columns > 60 ? e(Text, { dimColor: true }, 'now') : null;
  const startMark = columns > 60 ? e(Text, { dimColor: true }, `−${displayLength}s`) : null;
  // flexGrow: 1 so this panel stretches to fill its wrapper when placed in
  // the main-body row (without it, the inner Box stays at content width and
  // the wrapper's flexGrow has nothing to stretch into).
  return e(Box, { flexDirection: 'column', flexGrow: 1, borderStyle: 'round', borderColor: 'gray', paddingX: 1 },
    e(Text, { bold: true }, 'Requests / sec'),
    e(Box, null, ...cells),
    // Numeric width matching the cell row (one char per second) with a
    // flexGrow spacer, so the marks anchor exactly to the graph's left/right
    // edges. (justifyContent: 'spaceBetween' is not honored by this
    // Ink/Yoga build, which jammed the labels into "−30snow".)
    e(Box, { flexDirection: 'row', marginTop: 1, width: displayLength },
      startMark,
      e(Box, { flexGrow: 1 }),
      nowMark
    ),
    e(Text, { dimColor: true }, `${total} total · ${peak} peak/s · ${displayLength}-second window`),
    // Colored legend swatches matching the graph intensities.
    e(Box, { flexDirection: 'row' },
      e(Text, { dimColor: true }, 'idle '),
      e(Text, { dimColor: true }, '░'),
      e(Text, { dimColor: true }, '  1-2 '),
      e(Text, { color: 'green' }, '█'),
      e(Text, { dimColor: true }, '  3-4 '),
      e(Text, { color: 'yellow' }, '█'),
      e(Text, { dimColor: true }, '  5+ '),
      e(Text, { color: 'red' }, '█')
    )
  );
}

function LiveState({ metrics, scheduler, cfg, adaptive, cooldown }) {
  const avg = Math.round(metrics.averageLatencyMs || 0);
  return e(Box, { flexDirection: 'column', flexGrow: 1, borderStyle: 'round', borderColor: 'gray', paddingX: 1 },
    e(Text, { bold: true }, 'Live state'),
    e(Metric, {
      label: '429s',
      value: String(metrics.status429 || 0),
      color: metrics.status429 ? 'red' : undefined,
      emphasis: metrics.status429 > 0,
    }),
    e(Metric, { label: 'Retries', value: String(metrics.retries || 0) }),
    e(Metric, { label: 'Total', value: String(Number(metrics.attempts) || 0) }),
    e(Box, { flexDirection: 'row', alignItems: 'center' },
      e(Metric, {
        label: 'Avg latency',
        value: `${avg}ms`,
        color: avg > 8000 ? 'red' : avg > 4000 ? 'yellow' : undefined,
        emphasis: avg > 8000,
      }),
      e(Text, { dimColor: true }, `  ${sparkline(metrics.recentLatencyMs || [])}`)
    ),
    e(Metric, { label: 'Cooldown', value: cooldown, color: cooldown === '0s' ? undefined : 'yellow', emphasis: cooldown !== '0s' }),
    e(Metric, { label: 'Persistence', value: cfg.persistenceEnabled ? 'on' : 'off' }),
    adaptive.lastChangeReason && adaptive.lastChangeReason !== 'initialized'
      ? e(Text, { dimColor: true }, `Adaptive: ${adaptive.lastChangeReason}`)
      : null
  );
}

function RecentRequests({ snapshot }) {
  const { stdout } = useStdout();
  const columns = stdout?.columns || 80;
  const metrics = snapshot.metrics || {};
  // snapshot() serializes recentRequests as an array (newest first); show the
  // newest 8 rows and aggregate all of them for the top-endpoints line.
  const all = Array.isArray(metrics?.recentRequests) ? metrics.recentRequests : [];
  // Collapsed empty state: one dim line instead of a full panel with headers.
  if (all.length === 0) {
    return e(Text, { dimColor: true }, 'Recent requests: none');
  }
  const requests = all.slice(0, 8);
  const pathCounts = new Map();
  for (const r of all) pathCounts.set(r.path, (pathCounts.get(r.path) || 0) + 1);
  const topLine = [...pathCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([p, c]) => `${p} ×${c}`)
    .join('  ');
  // Fixed cell widths; the path column absorbs whatever width remains so the
  // row fits the terminal (narrow terminals shrink the path column).
  const fixedWidth = 9 + 8 + 8 + 9 + 8;
  const pathWidth = Math.max(16, columns - fixedWidth - 4);
  const statusColor = (status) =>
    status >= 500 ? 'red' : status >= 400 ? 'yellow' : status === 0 ? 'gray' : 'green';
  const fmtTime = (t) => new Date(t).toTimeString().slice(0, 8);

  const header = e(Box, { flexDirection: 'row', marginBottom: 1 },
    e(Box, { width: 9 }, e(Text, { dimColor: true, bold: true }, 'Time')),
    e(Box, { width: 8 }, e(Text, { dimColor: true, bold: true }, 'Method')),
    e(Box, { width: pathWidth }, e(Text, { dimColor: true, bold: true }, 'Path')),
    e(Box, { width: 8 }, e(Text, { dimColor: true, bold: true }, 'Status')),
    e(Box, { width: 9 }, e(Text, { dimColor: true, bold: true }, 'Latency')),
    e(Box, { width: 8 }, e(Text, { dimColor: true, bold: true }, 'Retries'))
  );

  const rows = requests.map((r, index) => e(Box, { key: `rr-${index}`, flexDirection: 'row' },
    e(Box, { width: 9 }, e(Text, { dimColor: true }, fmtTime(r.t))),
    e(Box, { width: 8 }, e(Text, { dimColor: true }, r.method)),
    e(Box, { width: pathWidth }, e(Text, { wrap: 'truncate' }, r.path)),
    e(Box, { width: 8 }, e(Text, { color: statusColor(r.status), bold: true }, String(r.status))),
    e(Box, { width: 9 }, e(Text, { dimColor: true }, `${r.latencyMs}ms`)),
    e(Box, { width: 8 }, e(Text, { dimColor: true }, r.retries > 0 ? String(r.retries) : '–')))
  );

  return e(Box, { flexDirection: 'column', borderStyle: 'round', borderColor: 'gray', paddingX: 1 },
    e(Text, { bold: true }, 'Recent requests'),
    e(Text, { dimColor: true, wrap: 'truncate' }, `top ${topLine}`),
    e(Box, { flexDirection: 'column', marginTop: 1 }, header, ...rows)
  );
}

function RecentLogs({ logLines }) {
  // Collapsed empty state keeps the section label but skips the panel chrome.
  if (!logLines || logLines.length === 0) {
    return e(Text, { dimColor: true }, 'Recent logs: Waiting for activity...');
  }
  return e(Box, { flexDirection: 'column', borderStyle: 'round', borderColor: 'gray', paddingX: 1 },
    e(Text, { bold: true }, 'Recent logs'),
    logLines.map((line, index) => e(Text, { key: `${index}-${line}`, wrap: 'truncate' }, line))
  );
}

export function NimGuardApp({
  getSnapshot,
  version,
  startedAt,
  logLines,
  paused = false,
  onQuit,
  onTogglePause,
  onClearLogs,
  onRefresh,
}) {
  const { stdout } = useStdout();
  const { exit } = useApp();
  const columns = stdout?.columns || 80;
  const narrow = columns < 72;
  const [isPaused, setPaused] = useState(paused);
  const [showHelp, setShowHelp] = useState(false);

  useInput((input, key) => {
    if (shouldQuitInput(input, key)) {
      if (typeof onQuit === 'function') onQuit();
      exit();
      return;
    }
    const ch = (input || '').toLowerCase();
    if (ch === 'p' && typeof onTogglePause === 'function') {
      const np = !isPaused;
      setPaused(np);
      onTogglePause();
      return;
    }
    if (ch === 'c' && typeof onClearLogs === 'function') {
      onClearLogs();
      return;
    }
    if (ch === 'r' && typeof onRefresh === 'function') {
      onRefresh();
      return;
    }
    if ((ch === 'h' || ch === '?') && !key.ctrl) {
      setShowHelp(!showHelp);
      return;
    }
  });

  const state = getSnapshot();
  const cfg = state.config || {};
  const scheduler = state.scheduler || {};
  const adaptive = state.adaptive || {};
  const metrics = state.metrics || {};
  const wildcard = cfg.listenHost === '0.0.0.0' || cfg.listenHost === '::';
  const host = wildcard ? '127.0.0.1' : cfg.listenHost;
  const origin = `http://${host}:${cfg.listenPort}`;
  const cooldown = formatCooldown(scheduler.cooldownRemainingMs || 0);
  const effectiveRpm = adaptive.effectiveRpm ?? cfg.targetRpm;
  const ceiling = cfg.effectiveRpmCeiling ?? cfg.assumedRpmCeiling ?? '–';
  const health = healthStatus({
    status429: metrics.status429,
    inCooldown: scheduler.inCooldown,
    averageLatencyMs: metrics.averageLatencyMs,
    queueDepth: scheduler.queueDepth,
    maxQueued: cfg.maxQueued,
  });
  // Rolling-window rate budget: slots used out of the target per window.
  const rateMax = Number(scheduler.targetRpm) || cfg.targetRpm || 0;
  const rateUsed = Math.max(0, rateMax - (scheduler.availableRateSlots ?? rateMax));
  // Derived request stats from the metrics snapshot.
  const attempts = Number(metrics.attempts) || 0;
  const completions = Number(metrics.completions) || 0;
  const successPct = attempts > 0 ? Math.round((completions / attempts) * 100) : null;
  const p95 = percentile(metrics.recentLatencyMs, 0.95);
  const clock = new Date().toTimeString().slice(0, 8);
  const uptime = formatDuration(Date.now() - startedAt);
  // In side-by-side mode each panel gets roughly half the width; cap the
  // heatmap so the pair fits without wrapping.
  const heatmapMaxCells = narrow ? columns - 12 : Math.floor(columns / 2) - 14;

  return e(Box, { flexDirection: 'column', width: columns },
    // Header banner: double border, identity + endpoints + health/uptime.
    e(Header, {
      version,
      origin,
      cfg,
      health,
      rate: `${effectiveRpm} / ${cfg.targetRpm} RPM`,
      rateColor: effectiveRpm < cfg.targetRpm ? 'yellow' : 'green',
      ceiling,
      uptime,
      paused: isPaused,
      narrow,
    }),

    e(Divider, { columns }),

    // At-a-glance stat strip.
    e(Box, { marginY: 1 },
      e(StatStrip, {
        columns,
        rateUsed,
        rateMax,
        inFlight: scheduler.inFlight || 0,
        maxInFlight: scheduler.maxInFlight ?? cfg.maxInFlight ?? 0,
        queueDepth: scheduler.queueDepth || 0,
        maxQueued: scheduler.maxQueued ?? cfg.maxQueued ?? 0,
        successPct,
        p95,
      })
    ),

    e(Divider, { columns }),

    // Help overlay
    showHelp ? e(Box, {
      borderStyle: 'round', borderColor: 'cyan', paddingX: 1, paddingY: 1,
      marginY: 1, backgroundColor: 'black',
    },
      e(Text, { bold: true, color: 'cyan' }, 'Key bindings'),
      e(Text, { dimColor: true }, 'q / Esc / Ctrl+C   Quit'),
      e(Text, { dimColor: true }, 'p                 Pause / resume auto-refresh'),
      e(Text, { dimColor: true }, 'c                 Clear recent logs'),
      e(Text, { dimColor: true }, 'r                 Refresh now'),
      e(Text, { dimColor: true }, 'h / ?             Show / hide this help')
    ) : null,

    // Main body: live state + heatmap side by side (stacked on narrow).
    // The row is given a definite width (from stdout.columns) so that
    // flexGrow: 1 on the children can distribute the remaining space. A
    // percentage width ('100%') on an ancestor prevents flexGrow from
    // distributing free space in this Ink/Yoga build, so we use a definite
    // numeric width instead.
    e(Box, { flexDirection: narrow ? 'column' : 'row', width: columns, marginY: 1 },
      e(LiveState, { metrics, scheduler, cfg, adaptive, cooldown }),
      // Heatmap carries its own border; the wrapper only handles layout, so
      // the panel is not drawn with a nested double border. The heatmap hugs
      // its graph width while LiveState (flexGrow: 1) absorbs the rest.
      !narrow ? e(Box, { marginLeft: 1 },
        e(Heatmap, { heatmap: state.heatmap, maxCells: heatmapMaxCells })
      ) : null
    ),

    // Heatmap on its own row when narrow
    narrow ? e(Box, { marginBottom: 1 },
      e(Heatmap, { heatmap: state.heatmap, maxCells: heatmapMaxCells })
    ) : null,

    e(Divider, { columns }),

    // Bottom panels: collapsed when empty to avoid wasting vertical space.
    e(Box, { flexDirection: 'column', marginY: 1 },
      e(RecentRequests, { snapshot: state }),
      e(RecentLogs, { logLines })
    ),

    e(Text, { dimColor: true }, `${clock} · ${columns} cols · q quit · ${isPaused ? '⏸ paused · p resume' : 'live'} · c clear · r refresh · h help`)
  );
}
