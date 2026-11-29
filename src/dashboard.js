import React from 'react';
import { render } from 'ink';
import { execSync } from 'child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NimGuardApp, formatDuration, formatCooldown, healthStatus, percentile } from './ink-dashboard.js';

const MAX_LOG_LINES = 10;
const REFRESH_MS = 1000;

// ANSI escape sequences for terminal control.
const CLEAR_SCREEN = '\u001b[2J';
const CURSOR_HOME = '\u001b[H';
const HIDE_CURSOR = '\u001b[?25l';
const SHOW_CURSOR = '\u001b[?25h';

export function fitLine(text, width) {
  const value = String(text == null ? '' : text);
  return value.length <= width ? value : value.slice(0, Math.max(0, width));
}

export { formatDuration, formatCooldown };

/**
 * Enable VT100 virtual terminal processing on Windows consoles so ANSI
 * cursor-movement and color codes are interpreted instead of printed literally.
 * Writes a small PowerShell script to a temp file (avoids shell quoting issues)
 * and calls the Windows Console API to set ENABLE_VIRTUAL_TERMINAL_PROCESSING.
 * Best-effort; safe to call on non-Windows or if the call fails.
 */
function enableVT100() {
  if (process.platform !== 'win32') return;
  try {
    const script = join(tmpdir(), 'nimguard-enable-vt100.ps1');
    const ps = `Add-Type -Name P -MemberDef @'
[DllImport("kernel32.dll")]
public static extern IntPtr GetStdHandle(int n);
[DllImport("kernel32.dll")]
public static extern bool GetConsoleMode(IntPtr h, out uint m);
[DllImport("kernel32.dll")]
public static extern bool SetConsoleMode(IntPtr h, uint m);
public static void Main(){
    var h = GetStdHandle(-11);
    uint m = 0;
    GetConsoleMode(h, out m);
    SetConsoleMode(h, m | 4);
}
'@
[P]::Main()
`;
    writeFileSync(script, ps);
    execSync(`powershell -NoProfile -ExecutionPolicy Bypass -File "${script}"`, {
      stdio: 'ignore'
    });
    unlinkSync(script);
  } catch (_) {
    // VT100 enablement is best-effort; the dashboard degrades gracefully.
  }
}

export class Dashboard {
  constructor({
    config,
    metrics,
    scheduler,
    adaptive,
    heatmap,
    version = '',
    output = process.stdout,
    color = true,
    now = () => Date.now(),
    onQuit,
  } = {}) {
    this.config = config;
    this.metrics = metrics;
    this.scheduler = scheduler;
    this.adaptive = adaptive;
    this.heatmap = heatmap;
    this.version = version;
    this.output = output;
    this.color = color;
    this.now = now;
    this.onQuit = onQuit;
    this.startedAt = now();
    this.running = false;
    this.visible = false;
    this.visibleHeight = 0;
    this.lastLines = [];
    this.logLines = [];
    this.timer = null;
    this.instance = null;
    this.paused = false;
    this._onResize = null;
  }

  _snapshot() {
    return {
      config: this.config || {},
      scheduler: this.scheduler?.snapshot?.() || {},
      adaptive: this.adaptive?.snapshot?.() || {},
      metrics: this.metrics?.snapshot?.() || {},
      heatmap: this.heatmap,
    };
  }

  _element() {
    return React.createElement(NimGuardApp, {
      getSnapshot: () => this._snapshot(),
      version: this.version,
      startedAt: this.startedAt,
      logLines: this.logLines,
      paused: this.paused,
      onQuit: this.onQuit,
      onTogglePause: () => this.togglePause(),
      onClearLogs: () => this.clearLogs(),
      onRefresh: () => this.draw(),
    });
  }

  render() {
    const state = this._snapshot();
    const cfg = state.config;
    const scheduler = state.scheduler;
    const adaptive = state.adaptive;
    const metrics = state.metrics;
    const wildcard = cfg.listenHost === '0.0.0.0' || cfg.listenHost === '::';
    const host = wildcard ? '127.0.0.1' : cfg.listenHost;
    const origin = `http://${host}:${cfg.listenPort}`;
    const heatmap = this.heatmap?.series?.() || [];
    const peak = heatmap.length > 0 ? Math.max(...heatmap) : 0;
    const total = heatmap.reduce((sum, count) => sum + count, 0);
    const attempts = Number(metrics.attempts) || 0;
    const completions = Number(metrics.completions) || 0;
    const successPct = attempts > 0 ? `${Math.round((completions / attempts) * 100)}%` : '–';
    const p95 = percentile(metrics.recentLatencyMs, 0.95);

    return [
      `NimGuard v${this.version}  rate-limit proxy for NVIDIA NIM`,
      `Health: ${healthStatus({
        status429: metrics.status429,
        inCooldown: scheduler.inCooldown,
        averageLatencyMs: metrics.averageLatencyMs,
        queueDepth: scheduler.queueDepth,
        maxQueued: cfg.maxQueued,
      }).label}`,
      `${origin}/v1`,
      `${origin}/_/status`,
      cfg.baseUrl || '',
      `${adaptive.effectiveRpm ?? cfg.targetRpm}→${cfg.targetRpm} RPM`,
      `30-second activity: ${total} total · ${peak} peak/s`,
      `in-flight ${scheduler.inFlight ?? 0}`,
      `queued ${scheduler.queueDepth ?? 0}`,
      `429s ${metrics.status429 ?? 0}`,
      `retries ${metrics.retries ?? 0}`,
      `avg ${Math.round(metrics.averageLatencyMs ?? 0)}ms`,
      `success ${successPct} · p95 ${p95 === null ? '–' : `${Math.round(p95)}ms`}`,
      `cooldown ${formatCooldown(scheduler.cooldownRemainingMs ?? 0)}`,
      `up ${formatDuration(this.now() - this.startedAt)}`,
      `persistence ${cfg.persistenceEnabled ? 'on' : 'off'}`,
      ...this.logLines,
    ].join('\n');
  }

  get height() {
    return this.render().split('\n').length;
  }

  draw() {
    if (!this.running || this.paused) return;
    this.instance.rerender(this._element());
  }

  log(line) {
    this.logLines.push(String(line));
    if (this.logLines.length > MAX_LOG_LINES) this.logLines.shift();
    this.draw();
  }

  /** Pause auto-refresh; queued log lines are still captured and shown on resume. */
  pause() {
    this.paused = true;
  }

  /** Resume auto-refresh and redraw with the latest state. */
  resume() {
    this.paused = false;
    this.draw();
  }

  /** Toggle pause state; returns the new paused state. */
  togglePause() {
    this.paused = !this.paused;
    if (!this.paused) this.draw();
    return this.paused;
  }

  /** Clear the recent-log buffer and redraw. */
  clearLogs() {
    this.logLines = [];
    this.draw();
  }

  get pausedState() {
    return this.paused;
  }

  start() {
    if (this.running) return;
    this.running = true;

    // Enable VT100 so Ink's ANSI cursor-movement and color codes work on
    // Windows consoles (e.g. PowerShell 5.1) that don't enable it by default.
    enableVT100();

    // Hide the cursor while the dashboard is active.
    this.output.write(HIDE_CURSOR);

    // Clear any pre-existing output before the first render.
    this.output.write(CLEAR_SCREEN + CURSOR_HOME);

    this.instance = render(this._element(), {
      stdout: this.output,
      stdin: process.stdin,
      stderr: process.stderr,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    this.timer = setInterval(() => this.draw(), REFRESH_MS);
    this.timer.unref?.();

    // Handle terminal resize explicitly. Ink subscribes to resize too, but its
    // throttled re-render can race with the interval-driven draw() and leave
    // stale output (duplicated panels) on the screen. Clearing the screen and
    // re-rendering on resize guarantees a clean frame at the new dimensions.
    const onResize = () => {
      this.output.write(CLEAR_SCREEN + CURSOR_HOME);
      this.draw();
    };
    this.output.on('resize', onResize);
    this._onResize = onResize;
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.instance) {
      this.instance.unmount();
      this.instance = null;
    }
    this.running = false;
    if (this._onResize) {
      this.output.off('resize', this._onResize);
      this._onResize = null;
    }
    // Restore cursor and clear the dashboard area on exit.
    this.output.write(SHOW_CURSOR + CLEAR_SCREEN + CURSOR_HOME);
  }

  _erase() {
    this.stop();
  }

  logLinesForTest() {
    return [...this.logLines];
  }
}
