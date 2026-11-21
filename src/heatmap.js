/**
 * Rolling request activity heatmap for the terminal log stream.
 *
 * Tracks requests per second over a rolling window and renders a
 * GitHub-style ANSI block heatmap suitable for live terminal output.
 * Each block is one second; color intensity reflects request volume:
 * dim gray (0) → dark green → green → light green → brighter green.
 */

const WINDOW_SECONDS = 60;
const BLOCK = '█';
const RESET = '\u001b[0m';

// ANSI 256-color foreground codes, from idle to peak intensity.
const INTENSITY_COLORS = [
  '\u001b[38;5;238m', // 0   : dim gray
  '\u001b[38;5;22m',  // 1-2 : dark green
  '\u001b[38;5;28m',  // 3-4 : green
  '\u001b[38;5;34m',  // 5-7 : light green
  '\u001b[38;5;40m',  // 8-10: brighter green
  '\u001b[38;5;46m',  // 11+ : brightest green
];

const INTENSITY_LABELS = ['0', '1-2', '3-4', '5-7', '8-10', '11+'];

function colorFor(count) {
  if (count <= 0) return INTENSITY_COLORS[0];
  if (count <= 2) return INTENSITY_COLORS[1];
  if (count <= 4) return INTENSITY_COLORS[2];
  if (count <= 7) return INTENSITY_COLORS[3];
  if (count <= 10) return INTENSITY_COLORS[4];
  return INTENSITY_COLORS[5];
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
    this._tick();
    const now = Math.floor(Date.now() / 1000);
    const index = now % this.windowSeconds;
    this.buckets[index] += count;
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
   * Cells are laid out left-to-right, top-to-bottom, most recent last.
   * @param {object} [opts]
   * @param {string} [opts.label='Requests/sec']
   * @param {number} [opts.columns=12] - block columns per row
   * @param {number} [opts.rows=5] - block rows
   * @returns {string}
   */
  render({ label = 'Requests/sec', columns = 12, rows = 5 } = {}) {
    const values = this.snapshot();
    const total = values.reduce((a, b) => a + b, 0);
    const peak = this.peak();
    const cells = Math.min(columns * rows, values.length);

    const grid = [];
    for (let r = 0; r < rows; r++) {
      const rowCells = [];
      for (let c = 0; c < columns; c++) {
        const idx = r * columns + c;
        if (idx >= cells) break;
        const v = values[idx] ?? 0;
        rowCells.push(`${colorFor(v)}${BLOCK}${RESET}`);
      }
      grid.push(rowCells.join(' '));
    }

    const legend = INTENSITY_COLORS
      .map((color, i) => `${color}${BLOCK}${RESET} ${INTENSITY_LABELS[i]}`)
      .join('   ');

    return [
      `${label} — ${total} total · ${peak} peak/s (last ${this.windowSeconds}s)`,
      ...grid,
      '',
      legend,
      '',
    ].join('\n');
  }
}

export const heatmap = new RequestHeatmap();
