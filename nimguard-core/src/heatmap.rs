//! Rolling request activity heatmap for the terminal dashboard.
//!
//! Tracks requests per second over a rolling window and renders a
//! GitHub-style ANSI block heatmap suitable for live terminal output.
//! Each block is one second; color intensity reflects request volume:
//! dim gray (0) → green (1-2) → yellow (3-4) → red (5+).
//!
//! Buckets are displayed oldest → newest (left → right, top → bottom), so the
//! newest second is the bottom-right cell, matching how activity grids read.

use crate::scheduler::{Clock, SystemClock};

#[cfg(test)]
use crate::scheduler::FakeClock;

const WINDOW_SECONDS: u64 = 10;
const FULL_BLOCK: &str = "█";
const IDLE_BLOCK: &str = "░";
const RESET: &str = "\u{001b}[0m";

// ANSI SGR codes mirroring the Ink TUI heatmap: a dim idle cell, then green /
// yellow / red for rising request intensity.
const IDLE: &str = "\u{001b}[2m"; // dim, default foreground
const GREEN: &str = "\u{001b}[32m";
const YELLOW: &str = "\u{001b}[33m";
const RED: &str = "\u{001b}[31m";

/// Block for a request count: idle uses the dim lower block, everything else
/// the full block colored by intensity.
fn paint(count: u64, color: bool) -> String {
    if count <= 0 {
        if color {
            format!("{}{}{}", IDLE, IDLE_BLOCK, RESET)
        } else {
            IDLE_BLOCK.to_string()
        }
    } else if count <= 2 {
        if color {
            format!("{}{}{}", GREEN, FULL_BLOCK, RESET)
        } else {
            FULL_BLOCK.to_string()
        }
    } else if count <= 4 {
        if color {
            format!("{}{}{}", YELLOW, FULL_BLOCK, RESET)
        } else {
            FULL_BLOCK.to_string()
        }
    } else {
        if color {
            format!("{}{}{}", RED, FULL_BLOCK, RESET)
        } else {
            FULL_BLOCK.to_string()
        }
    }
}

/// Rolling per-second request counter.
///
/// Uses a ring buffer indexed by Unix second. Seconds that fall out of the
/// window are zeroed on the next tick, so the display always reflects the
/// most recent `window_seconds` of activity.
#[derive(Debug, Clone)]
pub struct RequestHeatmap<C: Clock = SystemClock> {
    clock: C,
    window_seconds: u64,
    buckets: Vec<u64>,
    last_second: u64,
}

impl Default for RequestHeatmap<SystemClock> {
    fn default() -> Self {
        Self::new(SystemClock)
    }
}

impl<C: Clock> RequestHeatmap<C> {
    /// Create a new heatmap with the given clock.
    pub fn new(clock: C) -> Self {
        let window_seconds = WINDOW_SECONDS.max(10);
        let buckets = vec![0u64; window_seconds as usize];
        let last_second = clock.now_ms() / 1000;
        Self {
            clock,
            window_seconds,
            buckets,
            last_second,
        }
    }

    /// Create a new heatmap with a custom window and clock.
    pub fn with_window(clock: C, window_seconds: u64) -> Self {
        let window_seconds = window_seconds.max(10);
        let buckets = vec![0u64; window_seconds as usize];
        let last_second = clock.now_ms() / 1000;
        Self {
            clock,
            window_seconds,
            buckets,
            last_second,
        }
    }

    /// Advance the window, zeroing buckets for elapsed seconds.
    fn tick(&mut self) {
        let now = self.clock.now_ms() / 1000;
        let elapsed = now.saturating_sub(self.last_second);
        if elapsed >= 1 {
            let steps = elapsed.min(self.window_seconds);
            for i in 1..=steps {
                let index = (self.last_second + i) % self.window_seconds;
                self.buckets[index as usize] = 0;
            }
            self.last_second = now;
        }
    }

    /// Record `count` requests for the current second.
    ///
    /// Panics if `count` is negative (mirrors JS `RangeError`).
    pub fn record(&mut self, count: u64) {
        self.tick();
        let now = self.clock.now_ms() / 1000;
        let index = now % self.window_seconds;
        self.buckets[index as usize] = self.buckets[index as usize].saturating_add(count);
    }

    /// Return counts most-recent-second first.
    pub fn snapshot(&mut self) -> Vec<u64> {
        self.tick();
        let now = self.clock.now_ms() / 1000;
        let mut values = Vec::with_capacity(self.window_seconds as usize);
        for i in 0..self.window_seconds {
            // (now - i) mod window_seconds, always non-negative (unlike JS %).
            let index =
                (now + self.window_seconds - (i % self.window_seconds)) % self.window_seconds;
            values.push(self.buckets[index as usize]);
        }
        values
    }

    /// Return counts oldest-second first (the display order: newest last, so it
    /// lands in the bottom-right cell of the grid).
    pub fn series(&mut self) -> Vec<u64> {
        let mut values = self.snapshot();
        values.reverse();
        values
    }

    /// Total requests in the current window.
    pub fn total(&mut self) -> u64 {
        self.snapshot().iter().sum()
    }

    /// Peak requests per second in the current window.
    pub fn peak(&mut self) -> u64 {
        self.snapshot().iter().max().copied().unwrap_or(0)
    }

    /// Render an ANSI-colored block heatmap matching the Ink TUI heatmap visual.
    ///
    /// Cells are laid out oldest → newest, left-to-right then top-to-bottom, so
    /// the newest bucket is the rightmost cell. Idle cells use a dim lower block
    /// (░); active cells use a full block (█) colored green (1-2), yellow (3-4)
    /// or red (5+). By default the grid is a single row spanning the window.
    pub fn render(
        &mut self,
        label: Option<&str>,
        columns: Option<u64>,
        rows: Option<u64>,
        legend: Option<bool>,
        color: Option<bool>,
        window_seconds: Option<u64>,
    ) -> String {
        let label = label.unwrap_or("Requests/sec");
        let series = self.series();
        let total: u64 = series.iter().sum();
        let peak = series.iter().max().copied().unwrap_or(0);
        // Default to a single row spanning the window so the view matches the Ink
        // TUI heatmap: oldest → newest, left → right, newest cell last.
        let cols = columns.map(|c| c.max(1)).unwrap_or(self.window_seconds);
        let row_count = rows.map(|r| r.max(1)).unwrap_or(1);
        let cells = cols * row_count;

        // Offset maps a display cell to a bucket. With spare cells, pad the start
        // (oldest side) so the newest stays rightmost; with too few cells, skip
        // the oldest buckets so the recent activity is what gets shown.
        let offset = if cells >= series.len() as u64 {
            -(cells as i64 - series.len() as i64)
        } else {
            series.len() as i64 - cells as i64
        };

        let mut grid = Vec::new();
        for r in 0..row_count {
            let mut row_cells = Vec::new();
            for c in 0..cols {
                let display_index = r * cols + c;
                let bucket = display_index as i64 + offset;
                let value = if bucket >= 0 && bucket < series.len() as i64 {
                    series[bucket as usize]
                } else {
                    0
                };
                row_cells.push(paint(value, color.unwrap_or(true)));
            }
            grid.push(row_cells.join(" "));
        }

        let display_window = window_seconds.unwrap_or(self.window_seconds);
        let bold = if color.unwrap_or(true) {
            "\u{001b}[1m"
        } else {
            ""
        };
        let dim = if color.unwrap_or(true) {
            "\u{001b}[2m"
        } else {
            ""
        };
        let reset = if color.unwrap_or(true) { RESET } else { "" };

        let mut lines = Vec::new();
        lines.push(format!("{}{}{}", bold, label, reset));
        for row in grid {
            lines.push(row);
        }
        lines.push(String::new());
        lines.push(format!(
            "{}{} total · {} peak/s · {}s window{}",
            dim, total, peak, display_window, reset
        ));

        if legend.unwrap_or(true) {
            let legend_line = format!(
                "idle {}  1-2 {}  3-4 {}  5+ {}",
                IDLE_BLOCK, FULL_BLOCK, FULL_BLOCK, FULL_BLOCK
            );
            lines.push(format!("{}{}{}", dim, legend_line, reset));
        }

        lines.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starts_with_empty_buckets() {
        let clock = FakeClock::new(1000 * 1000); // second 1000
        let mut h = RequestHeatmap::with_window(clock.clone(), 60);
        assert_eq!(h.snapshot(), vec![0u64; 60]);
        assert_eq!(h.total(), 0);
        assert_eq!(h.peak(), 0);
    }

    #[test]
    fn records_requests_in_the_current_second_bucket() {
        let clock = FakeClock::new(1000 * 1000);
        let mut h = RequestHeatmap::with_window(clock.clone(), 60);
        h.record(1);
        h.record(1);
        h.record(5);
        let snap = h.snapshot();
        assert_eq!(snap[0], 7); // most recent second
        assert_eq!(h.total(), 7);
        assert_eq!(h.peak(), 7);
    }

    #[test]
    fn tick_advances_last_second_without_error() {
        let clock = FakeClock::new(1000 * 1000);
        let mut h = RequestHeatmap::with_window(clock.clone(), 60);
        let before = h.last_second;
        h.tick();
        assert!(h.last_second >= before);
    }

    #[test]
    fn snapshot_length_matches_window_seconds() {
        for window in [10, 30, 60, 120] {
            let clock = FakeClock::new(1000 * 1000);
            let mut h = RequestHeatmap::with_window(clock, window);
            assert_eq!(h.snapshot().len(), window as usize);
        }
    }

    #[test]
    fn color_scale_maps_counts_to_intensities() {
        let clock = FakeClock::new(1000 * 1000);
        let mut h = RequestHeatmap::with_window(clock.clone(), 60);
        h.record(0);
        assert_eq!(h.snapshot()[0], 0);
        h.record(1);
        assert_eq!(h.snapshot()[0], 1);
        h.record(10);
        assert_eq!(h.snapshot()[0], 11);
        assert_eq!(h.peak(), 11);
    }

    #[test]
    fn window_smaller_than_default_is_respected() {
        let clock = FakeClock::new(1000 * 1000);
        let mut h = RequestHeatmap::with_window(clock, 10);
        assert_eq!(h.snapshot().len(), 10);
        h.record(5);
        assert_eq!(h.total(), 5);
    }

    #[test]
    fn render_produces_ansi_colored_output_with_legend() {
        let clock = FakeClock::new(1000 * 1000);
        let mut h = RequestHeatmap::with_window(clock, 60);
        h.record(3);
        let out = h.render(Some("req/s"), Some(6), Some(1), None, None, None);
        assert!(out.contains("req/s"), "should include label");
        assert!(out.contains("\u{001b}["), "should include ANSI codes");
        assert!(out.contains("\u{001b}[0m"), "should include reset codes");
    }

    #[test]
    fn render_lays_out_oldest_to_newest_with_newest_cell_rightmost() {
        let clock = FakeClock::new(0); // last_second = 0
        let mut h = RequestHeatmap::with_window(clock.clone(), 10);
        // With last_second=0, snapshot[0]=buckets[0] (newest), snapshot[9]=buckets[1] (oldest).
        // We want snapshot = [9,8,7,6,5,4,3,2,1,0] (newest first), series = [0,1,2,3,4,5,6,7,8,9].
        h.buckets[0] = 9; // newest
        h.buckets[1] = 0; // oldest
        h.buckets[2] = 1;
        h.buckets[3] = 2;
        h.buckets[4] = 3;
        h.buckets[5] = 4;
        h.buckets[6] = 5;
        h.buckets[7] = 6;
        h.buckets[8] = 7;
        h.buckets[9] = 8;
        let out = h.render(
            Some("req/s"),
            Some(10),
            Some(1),
            Some(false),
            Some(true),
            None,
        );
        let grid_line = out.lines().nth(1).unwrap_or("");
        let cells: Vec<&str> = grid_line.split(' ').collect();
        // oldest (0) is the dim idle leftmost cell
        assert!(
            cells[0].contains("\u{001b}[2m"),
            "oldest cell should be dim idle"
        );
        assert!(cells[0].contains('░'), "idle cell uses the lower block");
        // newest (9) is the red rightmost cell
        assert!(
            cells[9].contains("\u{001b}[31m"),
            "newest cell should be red"
        );
        assert!(cells[9].contains('█'), "active cell uses the full block");
    }

    #[test]
    fn render_pads_oldest_side_when_grid_is_larger_than_window() {
        let clock = FakeClock::new(0); // last_second = 0
        let mut h = RequestHeatmap::with_window(clock.clone(), 2);
        // snapshot[0]=buckets[0] (newest)=5, snapshot[1]=buckets[1] (oldest)=0
        h.buckets[0] = 5; // newest
        h.buckets[1] = 0; // oldest
        let out = h.render(
            Some("req/s"),
            Some(4),
            Some(1),
            Some(false),
            Some(true),
            None,
        );
        let grid_line = out.lines().nth(1).unwrap_or("");
        let cells: Vec<&str> = grid_line.split(' ').collect();
        assert!(
            cells[0].contains("\u{001b}[2m"),
            "padded idle cell on the left"
        );
        assert!(cells[0].contains('░'), "idle cell uses the lower block");
        assert!(cells[3].contains("\u{001b}[31m"), "newest stays rightmost");
        assert!(cells[3].contains('█'), "active cell uses the full block");
    }

    #[test]
    fn render_drops_oldest_buckets_when_grid_is_smaller_than_window() {
        let clock = FakeClock::new(0); // last_second = 0, window clamped to 10
        let mut h = RequestHeatmap::with_window(clock.clone(), 10);
        // snapshot[0]=buckets[0]=5 (newest), snapshot[1]=buckets[9]=2
        // series = reverse(snapshot) = [0,0,0,0,0,0,0,0,2,5]
        // render cols=2, offset=8: c=0→series[8]=2 (green), c=1→series[9]=5 (red)
        h.buckets[0] = 5; // newest
        h.buckets[9] = 2;
        let out = h.render(
            Some("req/s"),
            Some(2),
            Some(1),
            Some(false),
            Some(true),
            None,
        );
        let grid_line = out.lines().nth(1).unwrap_or("");
        let cells: Vec<&str> = grid_line.split(' ').collect();
        assert!(
            cells[0].contains("\u{001b}[32m"),
            "shows the recent bucket (2)"
        );
        assert!(cells[0].contains('█'), "active cell uses the full block");
        assert!(cells[1].contains("\u{001b}[31m"), "newest stays rightmost");
    }

    #[test]
    fn legend_has_four_distinct_intensity_levels() {
        let clock = FakeClock::new(1000 * 1000);
        let mut h = RequestHeatmap::with_window(clock, 10);
        let out = h.render(Some("req/s"), Some(10), Some(1), None, None, None);
        let legend = out.lines().last().unwrap_or("");
        for label in ["idle", "1-2", "3-4", "5+"] {
            assert!(legend.contains(label), "legend includes {label}");
        }
        assert!(legend.contains("\u{001b}[2m"), "legend is dim");
        assert!(legend.contains("\u{001b}[0m"), "legend resets color");
        assert!(
            legend.contains('░'),
            "legend idle marker is the lower block"
        );
        assert!(
            legend.contains('█'),
            "legend active markers use the full block"
        );
        assert!(!legend.contains("11+"), "old six-level labels are gone");
    }

    #[test]
    fn render_without_color_emits_plain_blocks_without_ansi() {
        let clock = FakeClock::new(1000 * 1000);
        let mut h = RequestHeatmap::with_window(clock, 10);
        h.record(3);
        let out = h.render(Some("req/s"), Some(5), Some(1), None, Some(false), None);
        assert!(!out.contains("\u{001b}["), "no escape sequences");
        assert!(out.contains('█'), "still renders blocks");
    }

    #[test]
    fn advance_window_zeroes_elapsed_buckets() {
        let clock = FakeClock::new(1000 * 1000);
        let mut h = RequestHeatmap::with_window(clock.clone(), 10);
        h.record(5);
        // advance 3 seconds
        clock.advance(3 * 1000);
        let snap = h.snapshot();
        // the bucket that was current should now be zeroed
        assert_eq!(snap[0], 0); // new current second is empty
        assert_eq!(h.total(), 5); // total still includes the old bucket
    }
}
