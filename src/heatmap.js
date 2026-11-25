/**
 * Rolling request activity heatmap for the terminal dashboard.
 *
 * Tracks requests per second over a rolling window and renders a
 * GitHub-style ANSI block heatmap suitable for live terminal output.
 * Each block is one second; color intensity reflects request volume:
 * dim gray (0) → green (1-2) → yellow (3-4) → red (5+).
 *
 * Buckets are displayed oldest → newest (left → right, top → bottom), so the
 * newest second is the bottom-right cell, matching how activity grids read.
 */

const WINDOW_SECONDS = 10;
const BLOCK = '█';
const RESET = '\u001b[0m';

// ANSI 256-color foreground codes, from idle to peak intensity. Four levels
// with distinct hues so the legend stays readable at a glance.
const INTENSITY_COLORS = [
  '\u001b[38;5;238m', // 0    : dim gray
  '\u001b[38;5;34m',  // 1-2  : green
  '\u001b[38;5;220m', // 3-4  : yellow
  '\u001b[38;5;196m', // 5+   : red
];

const INTENSITY_LABELS = ['0', '1-2', '3-4', '5+'];

function colorFor(count) {
  if (count <= 0) return INTENSITY_COLORS[0];
  if (count <= 2) return INTENSITY_COLORS[1];
  if (count <= 4) return INTENSITY_COLORS[2];
  return INTENSITY_COLORS[3];
}

/**
 * Rolling per-second request counter.
 *
 * Uses a ring buffer indexed by Unix second. Seconds that fall out of the
 * window are zeroed on the next tick, so the display always reflects the
 * most recent `windowSeconds` of activity.
 */
export class RequestHeatmap {
  /**
   * @param {object} [opts]
   * @param {number} [opts.windowSeconds=60] - rolling window in seconds
   */
  constructor({ windowSeconds = WINDOW_SECONDS } = {}) {
    this.windowSeconds = Math.max(10, Math.floor(windowSeconds));
    this.buckets = new Array(this.windowSeconds).fill(0);
    this.lastSecond = Math.floor(Date.now() / 1000);
  }

  /** Advance the window, zeroing buckets for elapsed seconds. */
  _tick() {
    const now = Math.floor(Date.now() / 1000);
    const elapsed = now - this.lastSecond;
    if (elapsed >= 1) {
      const steps = Math.min(elapsed, this.windowSeconds);
      for (let i = 1; i <= steps; i++) {
        const index = (this.lastSecond + i) % this.windowSeconds;
        this.buckets[index] = 0;
      }
      this.lastSecond = now;
    }
  }

  /**
   * Record `count` requests for the current second.
   * @param {number} [count=1]
   */
  record(count = 1) {
    const n = Math.floor(count);
    if (!Number.isFinite(n) || n < 0) {
      throw new RangeError('record(): count must be a non-negative integer');
    }
    this._tick();
    const now = Math.floor(Date.now() / 1000);
    const index = now % this.windowSeconds;
    this.buckets[index] += n;
  }

  /** Return counts most-recent-second first. */
  snapshot() {
    this._tick();
    const now = Math.floor(Date.now() / 1000);
    const values = [];
    for (let i = 0; i < this.windowSeconds; i++) {
      let index = now - i;
      index = ((index % this.windowSeconds) + this.windowSeconds) % this.windowSeconds;
      values.push(this.buckets[index]);
    }
    return values;
  }

  /**
   * Return counts oldest-second first (the display order: newest last, so it
   * lands in the bottom-right cell of the grid).
   * @returns {number[]}
   */
  series() {
    return this.snapshot().reverse();
  }

  /** Total requests in the current window. */
  total() {
    return this.snapshot().reduce((a, b) => a + b, 0);
  }

  /** Peak requests per second in the current window. */
  peak() {
    return Math.max(...this.snapshot(), 0);
  }

  /**
   * Render an ANSI-colored block heatmap.
   *
   * Cells are laid out oldest → newest, left-to-right then top-to-bottom, so
   * the newest bucket is the bottom-right cell. When the grid has more cells
   * than buckets the oldest side is padded with idle cells; when it has fewer,
   * the oldest buckets are dropped so the most recent activity is always shown.
   *
   * @param {object} [opts]
   * @param {string} [opts.label='Requests/sec']
   * @param {number} [opts.columns=12] - block columns per row
   * @param {number} [opts.rows=5] - block rows
   * @param {boolean} [opts.legend=true] - append the intensity legend
   * @param {boolean} [opts.color=true] - emit ANSI colors (false: plain blocks)
   * @param {number} [opts.windowSeconds] - override the window shown in the
   *   header label (defaults to this.windowSeconds). Used by the dashboard to
   *   display a wider history than the heatmap's recording window.
   * @returns {string}
   */
  render({ label = 'Requests/sec', columns = 12, rows = 5, legend = true, color = true, windowSeconds } = {}) {
    const paint = (value) => (color ? `${colorFor(value)}${BLOCK}${RESET}` : BLOCK);
    const series = this.series();
    const total = series.reduce((a, b) => a + b, 0);
    const peak = Math.max(...series, 0);
    const cols = Math.max(1, Math.floor(columns));
    const rowCount = Math.max(1, Math.floor(rows));
    const cells = cols * rowCount;

    // Offset maps a display cell to a bucket. With spare cells, pad the start
    // (oldest side) so the newest stays bottom-right; with too few cells, skip
    // the oldest buckets so the recent activity is what gets shown.
    const offset = cells >= series.length
      ? -(cells - series.length)
      : series.length - cells;

    const grid = [];
    for (let r = 0; r < rowCount; r++) {
      const rowCells = [];
      for (let c = 0; c < cols; c++) {
        const displayIndex = r * cols + c;
        const bucket = displayIndex + offset;
        const value = bucket >= 0 && bucket < series.length ? series[bucket] : 0;
        rowCells.push(paint(value));
      }
      grid.push(rowCells.join(' '));
    }

    const displayWindow = windowSeconds ?? this.windowSeconds;
    const lines = [
      `${label} — ${total} total · ${peak} peak/s (last ${displayWindow}s)`,
      ...grid,
    ];

    if (legend) {
      const legendLine = INTENSITY_COLORS
        .map((code, i) => (color ? `${code}${BLOCK}${RESET}` : BLOCK) + ` ${INTENSITY_LABELS[i]}`)
        .join('   ');
      lines.push('', legendLine);
    }

    return lines.join('\n');
  }
}

export const heatmap = new RequestHeatmap();
