import React from 'react';
import { render } from 'ink';
import { NimGuardApp, formatDuration, formatCooldown } from './ink-dashboard.js';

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
      onQuit: this.onQuit,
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

    return [
      `NimGuard v${this.version}  rate-limit proxy for NVIDIA NIM`,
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
    if (!this.running) return;
    // Clear the screen and home the cursor before every redraw. This guarantees
    // output never stacks or nests on terminals that don't interpret ANSI
    // cursor-movement codes (e.g. Windows PowerShell 5.1 without VT100).
    // Re-mounting the Ink instance on each draw avoids Ink's cursor-tracking
    // drift that would otherwise occur after an external screen clear.
    this.output.write(CLEAR_SCREEN + CURSOR_HOME);
    if (this.instance) {
      this.instance.unmount();
    }
    this.instance = render(this._element(), {
      stdout: this.output,
      stdin: process.stdin,
      stderr: process.stderr,
      exitOnCtrlC: false,
      patchConsole: false,
    });
  }

  log(line) {
    this.logLines.push(String(line));
    if (this.logLines.length > MAX_LOG_LINES) this.logLines.shift();
    this.draw();
  }

  start() {
    if (this.running) return;
    this.running = true;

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
