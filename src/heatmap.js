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
const FULL_BLOCK = '█';
const IDLE_BLOCK = '░';
const RESET = '\u001b[0m';

// ANSI SGR codes mirroring the Ink TUI heatmap: a dim idle cell, then green /
// yellow / red for rising request intensity.
const IDLE = '\u001b[2m';    // dim, default foreground
const GREEN = '\u001b[32m';
const YELLOW = '\u001b[33m';
const RED = '\u001b[31m';

// Block for a request count: idle uses the dim lower block, everything else
// the full block colored by intensity.
function paint(count, color) {
  if (count <= 0) return color ? `${IDLE}${IDLE_BLOCK}${RESET}` : IDLE_BLOCK;
  if (count <= 2) return color ? `${GREEN}${FULL_BLOCK}${RESET}` : FULL_BLOCK;
  if (count <= 4) return color ? `${YELLOW}${FULL_BLOCK}${RESET}` : FULL_BLOCK;
  return color ? `${RED}${FULL_BLOCK}${RESET}` : FULL_BLOCK;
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
   * Render an ANSI-colored block heatmap matching the Ink TUI heatmap visual.
   *
   * Cells are laid out oldest → newest, left-to-right then top-to-bottom, so
   * the newest bucket is the rightmost cell. Idle cells use a dim lower block
   * (░); active cells use a full block (█) colored green (1-2), yellow (3-4)
   * or red (5+). By default the grid is a single row spanning the window.
   *
   * @param {object} [opts]
   * @param {string} [opts.label='Requests/sec']
   * @param {number} [opts.columns] - block columns per row (defaults to the
   *   window, producing a single row)
   * @param {number} [opts.rows=1] - block rows
   * @param {boolean} [opts.legend=true] - append the intensity legend
   * @param {boolean} [opts.color=true] - emit ANSI colors (false: plain blocks)
   * @param {number} [opts.windowSeconds] - override the window shown in the
   *   footer (defaults to this.windowSeconds).
   * @returns {string}
   */
  render({
    label = 'Requests/sec',
    columns,
    rows = 1,
    legend = true,
    color = true,
    windowSeconds,
  } = {}) {
    const series = this.series();
    const total = series.reduce((a, b) => a + b, 0);
    const peak = Math.max(...series, 0);
    // Default to a single row spanning the window so the view matches the Ink
    // TUI heatmap: oldest → newest, left → right, newest cell last.
    const cols = Math.max(1, Math.floor(columns ?? this.windowSeconds));
    const rowCount = Math.max(1, Math.floor(rows));
    const cells = cols * rowCount;

    // Offset maps a display cell to a bucket. With spare cells, pad the start
    // (oldest side) so the newest stays rightmost; with too few cells, skip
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
        rowCells.push(paint(value, color));
      }
      grid.push(rowCells.join(' '));
    }

    const displayWindow = windowSeconds ?? this.windowSeconds;
    const bold = color ? '\u001b[1m' : '';
    const dim = color ? '\u001b[2m' : '';
    const reset = color ? RESET : '';
    const lines = [
      `${bold}${label}${reset}`,
      ...grid,
      '',
      `${dim}${total} total · ${peak} peak/s · ${displayWindow}s window${reset}`,
    ];

    if (legend) {
      const legendLine = `idle ${IDLE_BLOCK}  1-2 ${FULL_BLOCK}  3-4 ${FULL_BLOCK}  5+ ${FULL_BLOCK}`;
      lines.push(`${dim}${legendLine}${reset}`);
    }

    return lines.join('\n');
  }
}

// App-wide singleton. The window is 30 s so the dashboard's 30-cell graph is
// fully populated (a 10 s window padded to 30 cells left two-thirds of the
// graph permanently idle) and matches the "30-second window" label.
export const heatmap = new RequestHeatmap({ windowSeconds: 30 });
