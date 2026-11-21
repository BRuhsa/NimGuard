/**
 * Pinned terminal dashboard for interactive text mode.
 *
 * The dashboard owns a fixed region at the bottom of the terminal: a bounded
 * log area (the most recent log lines, oldest discarded) followed by the
 * status panel and a 10-second request heatmap. The region refreshes once per
 * second and is erased on shutdown.
 *
 * This is deliberately not a cursor-hacked overlay inside the log stream: the
 * dashboard owns the whole region, every write goes through the same
 * erase → redraw sequence, and log lines never accumulate beyond the bounded
 * buffer. It is only used when stdout is a TTY; callers fall back to plain
 * text lines or JSON otherwise.
 *
 * Rendering is stdlib-only ANSI: relative cursor movement (ESC[{n}A) and
 * erase-to-end-of-screen (ESC[J) avoid a cursor-position query, which would
 * require reading the terminal's reply.
 */

import {
  colorEnabled,
  createStyler,
  termWidth,
  rule,
  stripAnsi,
} from './terminal.js';

const ESC = '\u001b[';
const FALLBACK_WINDOW_SECONDS = 10;
const DASHBOARD_HEATMAP_WINDOW_SECONDS = 30;
const MAX_LOG_LINES = 10;
const REFRESH_MS = 1000;

/**
 * Truncate a (possibly styled) string to a visible width without splitting an
 * ANSI escape sequence. A reset is appended when the line was cut short so a
 * dangling style cannot leak into the next line.
 * @param {string} text
 * @param {number} width
 * @returns {string}
 */
function fitLine(text, width) {
  const value = String(text == null ? '' : text);
  if (stripAnsi(value).length <= width) return value;

  let out = '';
  let visible = 0;
  let i = 0;
  while (i < value.length && visible < width) {
    if (value[i] === '\u001b' && value[i + 1] === '[') {
      let j = i + 2;
      while (j < value.length && !/[A-Za-z]/.test(value[j])) j++;
      out += value.slice(i, j + 1);
      i = j + 1;
    } else {
      out += value[i];
      visible++;
      i++;
    }
  }
  return out + (value.includes('\u001b[') ? '\u001b[0m' : '');
}

/**
 * Format a duration in milliseconds as `mm:ss` (or `h:mm:ss` past an hour).
 * @param {number} ms
 * @returns {string}
 */
function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

/**
 * Format a cooldown duration for the dashboard.
 * @param {number} ms
 * @returns {string}
 */
function formatCooldown(ms) {
  if (!(ms > 0)) return '0s';
  return ms >= 10000 ? `${Math.round(ms / 1000)}s` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Fixed bottom dashboard: bounded recent-log region, static banner, live
 * counters, and the 10-second request heatmap.
 */
export class Dashboard {
  /**
   * @param {object} opts
   * @param {object} opts.config - resolved configuration
   * @param {object} opts.metrics - Metrics instance
   * @param {object} opts.scheduler - Scheduler instance
   * @param {object} opts.adaptive - AdaptiveRateController instance
   * @param {object} opts.heatmap - RequestHeatmap instance
   * @param {string} [opts.version]
   * @param {object} [opts.output] - writable stream (default process.stdout)
   * @param {boolean} [opts.color] - force color on/off (default: stream TTY)
   * @param {() => number} [opts.now] - injectable clock (tests)
   */
  constructor({
    config,
    metrics,
    scheduler,
    adaptive,
    heatmap,
    version = '',
    output = process.stdout,
    color = colorEnabled(output),
    now = () => Date.now(),
  } = {}) {
    this.config = config;
    this.metrics = metrics;
    this.scheduler = scheduler;
    this.adaptive = adaptive;
    this.heatmap = heatmap;
    this.version = version;
    this.output = output;
    this.color = color;
    this.styler = createStyler({ color });
    this.now = now;
    this.startedAt = now();

    this.running = false;
    this.visible = false;
    this.visibleHeight = 0;
    this.lastLines = [];
    this.logLines = [];
    this.timer = null;
    this.onResize = null;
  }

  /**
   * How many recent log lines fit above the panel on this terminal. Falls back
   * to the full bounded buffer when the terminal height is unknown (tests,
   * non-TTY streams).
   * @param {number} panelHeight
   * @returns {number}
   */
  _maxVisibleLogs(panelHeight) {
    const rows = Number.isInteger(this.output?.rows) && this.output.rows > 0
      ? this.output.rows
      : 0;
    if (rows <= 0) return MAX_LOG_LINES;
    // Keep at least one row below the region for the shell prompt/cursor.
    return Math.max(0, Math.min(MAX_LOG_LINES, rows - panelHeight - 1));
  }

  /**
   * Build the dashboard region: the bounded recent-log lines followed by the
   * status panel and heatmap. Every line is one terminal row and no wider than
   * the terminal, so the region height is exact.
   * @returns {string[]}
   */
  _lines() {
    const s = this.styler;
    const width = Math.max(20, termWidth(this.output, 80));
    // Leave the last column free: writing exactly `columns` characters leaves
    // some terminals in a pending-wrap state that adds a line on the next
    // write.
    const maxLine = Math.max(10, width - 1);

    const cfg = this.config || {};
    const schedulerState = this.scheduler?.snapshot?.() ?? {};
    const adaptiveState = this.adaptive?.snapshot?.() ?? {};
    const metricsState = this.metrics?.snapshot?.() ?? {};

    const wildcard = cfg.listenHost === '0.0.0.0' || cfg.listenHost === '::';
    const host = wildcard ? '127.0.0.1' : cfg.listenHost;
    const origin = `http://${host}:${cfg.listenPort}`;
    const dot = s.dim('·');

    const windowSeconds = this.heatmap?.windowSeconds ?? FALLBACK_WINDOW_SECONDS;
    // The dashboard displays a wider history than the heatmap's recording
    // window, so older cells render as idle while the newest activity stays
    // bottom-right.
    const displayWindowSeconds = DASHBOARD_HEATMAP_WINDOW_SECONDS;
    const columns = Math.max(10, Math.min(displayWindowSeconds, Math.floor((width - 2) / 2)));
    const rows = Math.max(1, Math.min(6, Math.ceil(displayWindowSeconds / columns)));

    const panelLines = [
      s.dim(rule(width)),
      `${s.bold(`nimvidia-limiter v${this.version}`)}${s.dim('  rate-limit proxy for NVIDIA NIM')}`,
      `${s.cyan('endpoint')} ${origin}/v1  ${dot}  ${s.cyan('status')} ${origin}/_/status`,
      `${s.cyan('upstream')} ${cfg.baseUrl}`,
      `${s.cyan('rate')} ${adaptiveState.effectiveRpm ?? cfg.targetRpm}→${cfg.targetRpm} RPM  ${dot}  ` +
        `${cfg.effectiveRpmCeiling} ceiling  ${dot}  ` +
        `${s.cyan('concurrency')} ${cfg.maxInFlight}  ${dot}  ` +
        `${s.cyan('queue')} ${cfg.maxQueued}`,
      `${s.cyan('in-flight')} ${schedulerState.inFlight ?? 0}  ${dot}  ` +
        `${s.cyan('queued')} ${schedulerState.queueDepth ?? 0}  ${dot}  ` +
        `${s.cyan('429s')} ${metricsState.status429 ?? 0}  ${dot}  ` +
        `${s.cyan('retries')} ${metricsState.retries ?? 0}`,
      `${s.cyan('avg')} ${Math.round(metricsState.averageLatencyMs ?? 0)}ms  ${dot}  ` +
        `${s.cyan('cooldown')} ${formatCooldown(schedulerState.cooldownRemainingMs ?? 0)}  ${dot}  ` +
        `${s.cyan('up')} ${formatDuration(this.now() - this.startedAt)}  ${dot}  ` +
        `${s.cyan('persistence')} ${cfg.persistenceEnabled ? 'on' : 'off'}`,
    ];

    const heat = this.heatmap.render({ label: 'requests/sec', columns, rows, color: this.color, windowSeconds: displayWindowSeconds });
    panelLines.push(...heat.split('\n'));

    // Recent log lines sit above the panel. The buffer is capped at
    // MAX_LOG_LINES and further trimmed to the space the terminal can show.
    const visibleLogs = this._maxVisibleLogs(panelLines.length);
    const logLines = this.logLines
      .slice(-visibleLogs)
      .map((line) => fitLine(line, maxLine));

    return [...logLines, ...panelLines.map((line) => fitLine(line, maxLine))];
  }

  /** The rendered panel as a single string (no trailing newline). */
  render() {
    return this._lines().join('\n');
  }

  /** Panel height in terminal lines. */
  get height() {
    return this._lines().length;
  }

  /**
   * Erase the whole dashboard region, leaving the cursor at its first line.
   * Used on shutdown so the pinned region does not outlive the process.
   */
  _erase() {
    if (!this.visible) return;
    this.output.write(`${ESC}${this.visibleHeight}A`);
    this.output.write(`${ESC}J`);
    this.visible = false;
    this.lastLines = [];
  }

  /**
   * Draw (or redraw) the dashboard region in place.
   *
   * The cursor is expected at the bottom of the previous region, so it moves
   * up over it first. Each line is cleared (`ESC[2K`) and rewritten only when
   * its rendered text changed. Unchanged lines are left as they are and the
   * cursor merely advances, so a once-per-second refresh does not repaint the
   * whole region.
   */
  draw() {
    const lines = this._lines();
    let buf = '';

    if (this.visible) {
      buf += `${ESC}${this.visibleHeight}A`;
      for (let i = 0; i < lines.length; i++) {
        if (this.lastLines[i] === lines[i]) {
          // Unchanged: leave the row alone and just advance past it.
          buf += '\n';
        } else {
          buf += `${ESC}2K${lines[i]}\n`;
        }
      }
      // The region may have shrunk (resize changes the heatmap row count);
      // clear any rows left over from the previous, taller region.
      if (lines.length < this.visibleHeight) buf += `${ESC}J`;
    } else {
      for (const line of lines) buf += `${ESC}2K${line}\n`;
    }

    this.output.write(buf);
    this.visible = true;
    this.visibleHeight = lines.length;
    this.lastLines = lines;
  }

  /**
   * Record a log line in the bounded region above the panel and redraw.
   * Only the most recent MAX_LOG_LINES lines are kept; older entries are
   * discarded, so ordinary request logging cannot flood the terminal.
   * @param {string} line
   */
  log(line) {
    this.logLines.push(String(line));
    if (this.logLines.length > MAX_LOG_LINES) this.logLines.shift();
    this.draw();
  }

  /** Start the panel and its once-per-second refresh. */
  start() {
    if (this.running) return;
    this.running = true;
    this.draw();
    this.timer = setInterval(() => this.draw(), REFRESH_MS);
    this.timer.unref?.();
    if (typeof this.output.on === 'function') {
      this.onResize = () => this.draw();
      this.output.on('resize', this.onResize);
    }
  }

  /** Stop refreshing and erase the panel (called on shutdown). */
  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.onResize && typeof this.output.off === 'function') {
      this.output.off('resize', this.onResize);
    }
    this.onResize = null;
    this._erase();
    this.running = false;
  }
}

export { fitLine, formatDuration, formatCooldown };
