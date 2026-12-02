//! Complex terminal graphs: braille line charts, block heatmaps, and
//! fractional-block gauges.
//!
//! Braille characters (U+2800–U+28FF) encode an 8-dot 2×4 grid per cell,
//! giving 2× horizontal and 4× vertical sub-pixel resolution — ideal for
//! high-density sparklines in a terminal. All rendering is pure string
//! building; widgets turn the results into styled `Paragraph`s.

use ratatui::style::{Color, Style};
use ratatui::text::{Line, Span};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

/// One-eighth block sparkline: ▁ (lowest) through █ (highest).
pub const SPARKLINE_CHARS: &str = "▁▂▃▄▅▆▇█";

/// Fractional blocks (vertical, bottom-to-top): 1/8 through 8/8 height.
pub const VERTICAL_BLOCKS: &str = "▁▂▃▄▅▆▇█";

/// Default color stops for braille charts: success → warn → error.
pub const DEFAULT_COLOR_STOPS: [(f64, Color); 3] = [
    (0.0, Color::Rgb(46, 255, 145)), // neon green
    (0.55, Color::Rgb(255, 220, 0)), // neon yellow
    (0.80, Color::Rgb(255, 59, 59)), // neon red
];

/// Map a value in [0, 1] to a sparkline character.
pub fn sparkline_char(ratio: f64) -> char {
    let idx = (ratio * 8.0).floor() as usize;
    SPARKLINE_CHARS.chars().nth(idx.min(7)).unwrap_or('▁')
}

/// Render a horizontal 1/8-block sparkline from a slice of values.
pub fn sparkline(values: &[u64]) -> String {
    if values.is_empty() {
        return String::new();
    }
    let max = values.iter().max().copied().unwrap_or(0);
    if max <= 0 {
        return SPARKLINE_CHARS
            .chars()
            .next()
            .unwrap_or('▁')
            .to_string()
            .repeat(values.len());
    }
    values
        .iter()
        .map(|&v| sparkline_char(v as f64 / max as f64))
        .collect()
}

/// A braille line chart.
///
/// Each output cell is one braille character spanning 2 terminal columns × 4
/// terminal rows. `columns` is the number of braille cells horizontally;
/// `rows` is the number of braille cells vertically. Values are normalized to
/// [0, 1] using `min_val`/`max_val`.
///
/// Returns a vector of rows, each row a `Line` of styled spans.
pub struct BrailleChart<'a> {
    pub data: &'a [f64],
    pub columns: usize,
    pub rows: usize,
    pub min_val: f64,
    pub max_val: f64,
    /// Color stops: (threshold, color). A cell is colored by the highest stop
    /// its value meets. Defaults to success→warn→error.
    pub color_stops: &'static [(f64, Color)],
}

impl<'a> BrailleChart<'a> {
    pub fn new(data: &'a [f64], columns: usize, rows: usize, min_val: f64, max_val: f64) -> Self {
        Self {
            data,
            columns,
            rows,
            min_val,
            max_val,
            color_stops: &DEFAULT_COLOR_STOPS,
        }
    }

    /// Normalize a value to [0, 1].
    fn normalize(&self, v: f64) -> f64 {
        if self.max_val <= self.min_val {
            return 0.0;
        }
        ((v - self.min_val) / (self.max_val - self.min_val)).clamp(0.0, 1.0)
    }

    /// Color for a normalized value.
    fn color_for(&self, ratio: f64) -> Color {
        let mut color = Color::Rgb(139, 139, 139); // muted fallback
        for &(threshold, c) in self.color_stops {
            if ratio >= threshold {
                color = c;
            }
        }
        color
    }

    /// Render the chart into rows of styled `Line`s.
    pub fn render(&self) -> Vec<Line<'static>> {
        if self.data.is_empty() || self.columns == 0 || self.rows == 0 {
            return vec![];
        }

        // Resample data onto `columns` x-positions.
        let n = self.data.len();
        let mut samples: Vec<f64> = Vec::with_capacity(self.columns);
        for c in 0..self.columns {
            let src = if n <= 1 {
                0.0
            } else {
                let pos = c as f64 * (n - 1) as f64 / (self.columns - 1) as f64;
                let lo = pos.floor() as usize;
                let hi = (lo + 1).min(n - 1);
                let frac = pos - lo as f64;
                self.data[lo] * (1.0 - frac) + self.data[hi] * frac
            };
            samples.push(src);
        }

        let cell_height = self.rows as f64; // braille rows
        let max_dot_row = cell_height * 4.0 - 1.0; // 4 sub-rows per braille cell

        // Build a grid of booleans: [sub_row][column] where sub_row in 0..4*rows
        let grid_rows = (cell_height * 4.0) as usize;
        let mut grid: Vec<Vec<bool>> = vec![vec![false; self.columns]; grid_rows];

        // Draw the line: connect consecutive sample points.
        for c in 0..self.columns {
            let ratio = self.normalize(samples[c]);
            let y_sub = (max_dot_row * ratio).round() as usize;
            let y_sub = y_sub.min(grid_rows.saturating_sub(1));
            grid[y_sub][c] = true;
        }

        // Connect points between columns for a continuous line.
        for c in 0..self.columns.saturating_sub(1) {
            let y0 = max_dot_row * self.normalize(samples[c]);
            let y1 = max_dot_row * self.normalize(samples[c + 1]);
            let steps = 8.0;
            for s in 1..=steps as usize {
                let t = s as f64 / steps;
                let y = y0 + (y1 - y0) * t;
                let sub = y.round() as usize;
                if sub < grid_rows {
                    let col = if y1 > y0 { c + 1 } else { c };
                    if col < self.columns {
                        grid[sub][col] = true;
                    }
                }
            }
        }

        // Convert grid to braille characters, bottom-to-top rows of cells.
        let mut lines: Vec<Line> = Vec::with_capacity(self.rows);
        for br in 0..self.rows {
            let mut spans: Vec<Span> = Vec::with_capacity(self.columns);
            for bc in 0..self.columns {
                let mut bits: u8 = 0;
                // Braille dot layout:
                // row 0: dot1 (col0, bit0), dot4 (col1, bit3)
                // row 1: dot2 (col0, bit1), dot5 (col1, bit4)
                // row 2: dot3 (col0, bit2), dot6 (col1, bit5)
                // row 3: dot7 (col0, bit6), dot8 (col1, bit7)
                for sub in 0..4 {
                    let grid_row = br * 4 + sub;
                    if grid_row >= grid_rows {
                        continue;
                    }
                    let left = grid[grid_row][bc];
                    let right = if bc + 1 < self.columns {
                        grid[grid_row][bc + 1]
                    } else {
                        false
                    };
                    match sub {
                        0 => {
                            if left {
                                bits |= 1 << 0; // dot 1
                            }
                            if right {
                                bits |= 1 << 3; // dot 4
                            }
                        }
                        1 => {
                            if left {
                                bits |= 1 << 1; // dot 2
                            }
                            if right {
                                bits |= 1 << 4; // dot 5
                            }
                        }
                        2 => {
                            if left {
                                bits |= 1 << 2; // dot 3
                            }
                            if right {
                                bits |= 1 << 5; // dot 6
                            }
                        }
                        3 => {
                            if left {
                                bits |= 1 << 6; // dot 7
                            }
                            if right {
                                bits |= 1 << 7; // dot 8
                            }
                        }
                        _ => {}
                    }
                }
                let ch = char::from_u32(0x2800 + bits as u32).unwrap_or(' ');
                let ratio = if bc < samples.len() {
                    self.normalize(samples[bc])
                } else {
                    0.0
                };
                let color = self.color_for(ratio);
                spans.push(Span::styled(ch.to_string(), Style::default().fg(color)));
            }
            lines.push(Line::from(spans));
        }
        lines
    }
}

/// Render a GitHub-style block heatmap row.
///
/// `values` are counts per bucket (oldest first). Each bucket becomes one cell:
/// idle (0) = dim ░, 1-2 = green █, 3-4 = yellow █, 5+ = red █.
/// Returns (Line, total, peak).
pub fn heatmap_row(values: &[u64]) -> (Line<'static>, u64, u64) {
    let total: u64 = values.iter().sum();
    let peak: u64 = values.iter().max().copied().unwrap_or(0);
    let spans: Vec<Span> = values
        .iter()
        .map(|&count| {
            let (ch, color) = if count == 0 {
                ('░', Color::Rgb(139, 139, 139))
            } else if count <= 2 {
                ('█', Color::Rgb(46, 255, 145))
            } else if count <= 4 {
                ('█', Color::Rgb(255, 220, 0))
            } else {
                ('█', Color::Rgb(255, 59, 59))
            };
            Span::styled(ch.to_string(), Style::default().fg(color))
        })
        .collect();
    (Line::from(spans), total, peak)
}

/// A fractional-block gauge string.
///
/// Returns the filled bar string.
pub fn gauge_bar(ratio: f64, width: usize) -> String {
    let filled = (ratio * width as f64).round() as usize;
    let mut s = String::with_capacity(width);
    for i in 0..width {
        if i < filled {
            s.push('█');
        } else {
            s.push('░');
        }
    }
    s
}

/// Fit text to a width in terminal cells (grapheme-aware, not byte length).
pub fn fit(text: &str, width: usize) -> String {
    if text.width() <= width {
        return text.to_string();
    }
    let mut col = 0usize;
    let mut char_count = 0;
    for ch in text.chars() {
        let w = ch.width().unwrap_or(1);
        if col + w > width {
            break;
        }
        col += w;
        char_count += 1;
    }
    text[..char_count].to_string()
}
