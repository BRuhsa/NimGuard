//! Widgets for the NimGuard TUI dashboard.
//!
//! Every widget renders a snapshot of state; none mutate the domain model.
//! Panel roles are stable (header, budget, activity, logs, footer) per the
//! tui-design "monitor changing measurements" layout pattern.

use std::time::Instant;

use ratatui::layout::{Alignment, Constraint, Direction, Layout, Rect};
use ratatui::prelude::Stylize;
use ratatui::style::{Color, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Paragraph};
use ratatui::Frame;

use crate::graphs::{fit, gauge_bar, heatmap_row, sparkline};
use crate::theme::Theme;

/// Themed block wrapper. Focused panels get a heavy border color; inactive
/// panels get a muted border. Titles use the brand color.
pub fn block(title: &str, theme: Theme, focused: bool) -> Block<'static> {
    Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(if focused {
            theme.border_focused
        } else {
            theme.border
        }))
        .title(format!(" {title} "))
        .title_style(Style::default().fg(theme.brand).bold())
}

/// A section heading inside a panel: label + value with units.
pub fn section_row(label: &str, value: &str, value_color: Color, theme: Theme) -> Line<'static> {
    Line::from(vec![
        Span::styled(format!("{label} "), Style::default().fg(theme.muted)),
        Span::styled(value.to_string(), Style::default().fg(value_color).bold()),
    ])
}

/// Header: identity, health badge, endpoint, and live rate.
pub fn render_header(
    f: &mut Frame,
    area: Rect,
    origin: &str,
    effective_rpm: u32,
    target_rpm: u32,
    health: &(&str, Color),
    narrative: &str,
    theme: Theme,
) {
    let block = block("NimGuard", theme, true);
    f.render_widget(block.clone(), area);
    let inner = block.inner(area);

    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1); 3])
        .split(inner);

    // Row 1: title (left) + health badge (right).
    let row1 = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Fill(1), Constraint::Length(24)])
        .split(rows[0]);

    let title = Paragraph::new(format!("NimGuard v{}", env!("CARGO_PKG_VERSION")))
        .style(Style::default().fg(theme.brand).bold());
    f.render_widget(title, row1[0]);

    let badge_text = format!("● {}", health.0);
    let badge = Paragraph::new(badge_text)
        .style(Style::default().fg(health.1).bold())
        .alignment(Alignment::Right);
    f.render_widget(badge, row1[1]);

    // Row 2: health narrative — explains *why* the current state holds.
    let narrative_text = if narrative.is_empty() {
        "—".to_string()
    } else {
        narrative.to_string()
    };
    f.render_widget(
        Paragraph::new(narrative_text).style(Style::default().fg(theme.muted).italic()),
        rows[1],
    );

    // Row 3: endpoint (left) + live rate (right).
    let row3 = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Fill(1),
            Constraint::Length(1),
            Constraint::Fill(1),
        ])
        .split(rows[2]);

    let endpoint = Paragraph::new(format!("Endpoint: {origin}/v1   Status: {origin}/_/status"))
        .style(Style::default().fg(theme.brand));
    f.render_widget(endpoint, row3[0]);

    let rate = Paragraph::new(format!("Rate: {effective_rpm} / {target_rpm} RPM"))
        .style(Style::default().fg(theme.success).bold())
        .alignment(Alignment::Right);
    f.render_widget(rate, row3[2]);
}

/// Budget (hero) panel: live budget gauges with health band and status line.
pub fn render_budget(
    f: &mut Frame,
    area: Rect,
    scheduler: &nimguard_core::scheduler::SchedulerSnapshot,
    _adaptive: &nimguard_core::adaptive::AdaptiveSnapshot,
    _effective_rpm: u32,
    _target_rpm: u32,
    rate_used: usize,
    rate_max: usize,
    max_in_flight: u32,
    max_queued: u32,
    health: &(&str, Color),
    narrative: &str,
    status_line: Option<&crate::app::StatusLine>,
    theme: Theme,
) {
    let block = block("Budget", theme, true);
    f.render_widget(block.clone(), area);
    let inner = block.inner(area);

    if inner.height < 4 || inner.width < 10 {
        return;
    }

    // ── Health band ──
    let health_text = format!(
        "{}   {}",
        health.0,
        if narrative.is_empty() {
            "—".to_string()
        } else {
            narrative.to_string()
        }
    );
    f.render_widget(
        Paragraph::new(health_text).style(Style::default().fg(health.1).bold()),
        Rect {
            x: inner.x,
            y: inner.y,
            width: inner.width,
            height: 1,
        },
    );

    let mut y = inner.y + 2;

    // ── Rate gauge ──
    let rate_ratio = if rate_max > 0 {
        rate_used as f64 / rate_max as f64
    } else {
        0.0
    };
    let rate_color = if rate_ratio >= 1.0 {
        theme.error
    } else if rate_ratio >= 0.75 {
        theme.warn
    } else {
        theme.success
    };
    let bar = gauge_bar(rate_ratio, inner.width.saturating_sub(2) as usize);
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("rate  ", Style::default().fg(theme.muted)),
            Span::styled(bar, Style::default().fg(rate_color)),
        ])),
        Rect {
            x: inner.x,
            y,
            width: inner.width,
            height: 1,
        },
    );
    y += 1;
    f.render_widget(
        Paragraph::new(section_row(
            "rate window",
            &format!(
                "{} / {} RPM  ({:.0}%)",
                rate_used,
                rate_max,
                rate_ratio * 100.0
            ),
            rate_color,
            theme,
        ))
        .alignment(Alignment::Left),
        Rect {
            x: inner.x,
            y,
            width: inner.width,
            height: 1,
        },
    );
    y += 1;

    // ── Concurrency gauge ──
    let if_ratio = if max_in_flight > 0 {
        scheduler.in_flight as f64 / max_in_flight as f64
    } else {
        0.0
    };
    let if_color = if if_ratio >= 1.0 {
        theme.error
    } else if if_ratio >= 0.75 {
        theme.warn
    } else {
        theme.success
    };
    let bar = gauge_bar(if_ratio, inner.width.saturating_sub(2) as usize);
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("concur ", Style::default().fg(theme.muted)),
            Span::styled(bar, Style::default().fg(if_color)),
        ])),
        Rect {
            x: inner.x,
            y,
            width: inner.width,
            height: 1,
        },
    );
    y += 1;
    f.render_widget(
        Paragraph::new(section_row(
            "in-flight concurrency",
            &format!("{} / {} concurrent", scheduler.in_flight, max_in_flight),
            if_color,
            theme,
        )),
        Rect {
            x: inner.x,
            y,
            width: inner.width,
            height: 1,
        },
    );
    y += 1;

    // ── Queue gauge ──
    let q_ratio = if max_queued > 0 {
        scheduler.queue_depth as f64 / max_queued as f64
    } else {
        0.0
    };
    let q_color = if q_ratio >= 1.0 {
        theme.error
    } else if q_ratio >= 0.75 {
        theme.warn
    } else {
        theme.success
    };
    let bar = gauge_bar(q_ratio, inner.width.saturating_sub(2) as usize);
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("queue  ", Style::default().fg(theme.muted)),
            Span::styled(bar, Style::default().fg(q_color)),
        ])),
        Rect {
            x: inner.x,
            y,
            width: inner.width,
            height: 1,
        },
    );
    y += 1;
    f.render_widget(
        Paragraph::new(section_row(
            "request queue",
            &format!("{} / {} queued", scheduler.queue_depth, max_queued),
            q_color,
            theme,
        )),
        Rect {
            x: inner.x,
            y,
            width: inner.width,
            height: 1,
        },
    );

    // ── Status line ──
    if let Some(sl) = status_line {
        let now = Instant::now();
        if sl.fresh(now) {
            let status_area = Rect {
                x: inner.x,
                y: inner.y.saturating_add(inner.height.saturating_sub(1)),
                width: inner.width,
                height: 1,
            };
            f.render_widget(
                Paragraph::new(sl.text.clone()).style(Style::default().fg(theme.brand).italic()),
                status_area,
            );
        }
    }
}

/// Activity panel: heatmap, braille latency chart, outcome metrics, recent
/// requests, adaptive info.
pub fn render_activity(
    f: &mut Frame,
    area: Rect,
    heatmap: &std::sync::Arc<
        std::sync::Mutex<
            nimguard_core::heatmap::RequestHeatmap<nimguard_core::scheduler::SystemClock>,
        >,
    >,
    metrics: &nimguard_core::metrics::MetricsSnapshot,
    scheduler: &nimguard_core::scheduler::SchedulerSnapshot,
    adaptive: &nimguard_core::adaptive::AdaptiveSnapshot,
    p95: Option<u64>,
    theme: Theme,
) {
    let block = block("Activity", theme, false);
    f.render_widget(block.clone(), area);
    let inner = block.inner(area);

    if inner.height < 6 || inner.width < 10 {
        return;
    }

    // ── Heatmap row ──
    let mut h = heatmap.lock().unwrap();
    let series = h.series(); // oldest first
    let total = h.total();
    let peak = h.peak();
    drop(h);

    let heatmap_height = if inner.height >= 10 { 3 } else { 1 };
    let mut y = inner.y;

    // Heatmap visual: a row of blocks.
    let (line, _, _) = heatmap_row(&series);
    f.render_widget(
        Paragraph::new(line),
        Rect {
            x: inner.x,
            y,
            width: inner.width.min(series.len() as u16),
            height: 1,
        },
    );
    y += 1;

    // Heatmap totals + sparkline of latency.
    let spark = sparkline(&metrics.recent_latency_ms);
    let totals_text = format!(
        "{} req  ·  {} peak/s  ·  p95: {}ms",
        total,
        peak,
        p95.map_or(0, |p| p)
    );
    let totals_line = Line::from(vec![
        Span::styled(totals_text, Style::default().fg(theme.muted)),
        if !spark.is_empty() {
            Span::styled(format!("  {spark}"), Style::default().fg(theme.success))
        } else {
            Span::styled("".to_string(), Style::default())
        },
    ]);
    f.render_widget(
        Paragraph::new(totals_line),
        Rect {
            x: inner.x,
            y,
            width: inner.width,
            height: 1,
        },
    );
    y += 1;

    if heatmap_height > 2 {
        // Braille latency chart on its own row(s).
        let chart_rows = (inner.height.saturating_sub(y + 4)).min(4).max(1);
        if chart_rows > 0 && !metrics.recent_latency_ms.is_empty() {
            let data: Vec<f64> = metrics
                .recent_latency_ms
                .iter()
                .rev() // oldest first for chart left-to-right
                .map(|&v| v as f64)
                .collect();
            let max_lat = data.iter().cloned().fold(0.0f64, f64::max).max(1.0);
            let chart = crate::graphs::BrailleChart::new(
                &data,
                inner.width as usize,
                chart_rows as usize,
                0.0,
                max_lat,
            );
            for (i, line) in chart.render().into_iter().enumerate() {
                if y + (i as u16) < inner.y + inner.height {
                    f.render_widget(
                        Paragraph::new(line),
                        Rect {
                            x: inner.x,
                            y: y + i as u16,
                            width: inner.width,
                            height: 1,
                        },
                    );
                }
            }
            y += chart_rows;
        }
        y += 1; // gap
    }

    // ── Outcome summary ──
    let outcome = format!(
        "attempts {}   completions {}   failures {}   429s {}   retries {}   queue_rej {}   abandoned {}",
        metrics.attempts,
        metrics.completions,
        metrics.failures,
        metrics.status429,
        metrics.retries,
        metrics.queue_rejections,
        metrics.abandoned,
    );
    f.render_widget(
        Paragraph::new(outcome).style(Style::default().fg(theme.muted).dim()),
        Rect {
            x: inner.x,
            y,
            width: inner.width,
            height: 1,
        },
    );
    y += 1;

    // ── Scheduler stats ──
    let stats_line = format!(
        "dispatched {}   dequeued {}   rejected {}   completed {}   failed {}   cooldowns {}",
        scheduler.stats.dispatched,
        scheduler.stats.dequeued,
        scheduler.stats.rejected,
        scheduler.stats.completed,
        scheduler.stats.failed,
        scheduler.stats.cooldowns,
    );
    f.render_widget(
        Paragraph::new(stats_line).style(Style::default().fg(theme.muted).dim()),
        Rect {
            x: inner.x,
            y,
            width: inner.width,
            height: 1,
        },
    );
    y += 1;

    // ── Adaptive rate info ──
    if !adaptive.last_change_reason.is_empty() && adaptive.last_change_reason != "initialized" {
        f.render_widget(
            Paragraph::new(format!("adaptive: {}", adaptive.last_change_reason))
                .style(Style::default().fg(theme.muted).italic()),
            Rect {
                x: inner.x,
                y,
                width: inner.width,
                height: 1,
            },
        );
        y += 1;
    }

    // ── Recent requests (compact, when vertical room allows) ──
    let recent_rows = metrics.recent_requests.len();
    if recent_rows > 0 && y + 2 < inner.y + inner.height {
        let max_recent = (inner.y + inner.height - y - 1) as usize;
        let header = Line::from(vec![
            Span::styled("path", Style::default().fg(theme.muted).bold()),
            Span::styled("   method", Style::default().fg(theme.muted).bold()),
            Span::styled("   status", Style::default().fg(theme.muted).bold()),
            Span::styled("   latency", Style::default().fg(theme.muted).bold()),
        ]);
        f.render_widget(
            Paragraph::new(header),
            Rect {
                x: inner.x,
                y,
                width: inner.width,
                height: 1,
            },
        );
        y += 1;
        for req in metrics.recent_requests.iter().take(max_recent) {
            let status_color = if req.status >= 500 {
                theme.error
            } else if req.status >= 400 {
                theme.warn
            } else if req.status > 0 {
                theme.success
            } else {
                theme.muted
            };
            let row = Line::from(vec![
                Span::styled(fit(&req.path, 26), Style::default().fg(theme.fg)),
                Span::styled(
                    format!("   {:<6}", req.method),
                    Style::default().fg(theme.muted),
                ),
                Span::styled(
                    format!("   {:<3}", req.status),
                    Style::default().fg(status_color),
                ),
                Span::styled(
                    format!("   {}ms", req.latency_ms),
                    Style::default().fg(theme.muted),
                ),
            ]);
            f.render_widget(
                Paragraph::new(row),
                Rect {
                    x: inner.x,
                    y,
                    width: inner.width,
                    height: 1,
                },
            );
            y += 1;
        }
    }
}

/// Recent requests table.
pub fn render_recent(
    f: &mut Frame,
    area: Rect,
    metrics: &nimguard_core::metrics::MetricsSnapshot,
    theme: Theme,
) {
    let block = block("Recent Requests", theme, false);
    f.render_widget(block.clone(), area);
    let inner = block.inner(area);

    if inner.height < 3 || inner.width < 20 {
        return;
    }

    let requests = &metrics.recent_requests;
    if requests.is_empty() {
        f.render_widget(
            Paragraph::new("no recent requests").style(Style::default().fg(theme.muted).italic()),
            inner,
        );
        return;
    }

    // Header row.
    let header = Line::from(vec![
        Span::styled("path", Style::default().fg(theme.muted).bold()),
        Span::styled("   method", Style::default().fg(theme.muted).bold()),
        Span::styled("   status", Style::default().fg(theme.muted).bold()),
        Span::styled("   latency", Style::default().fg(theme.muted).bold()),
        Span::styled("   retries", Style::default().fg(theme.muted).bold()),
    ]);
    f.render_widget(
        Paragraph::new(header),
        Rect {
            x: inner.x,
            y: inner.y,
            width: inner.width,
            height: 1,
        },
    );

    let mut y = inner.y + 1;
    let max_rows = (inner.height - 2) as usize;
    for req in requests.iter().take(max_rows) {
        let status_color = if req.status >= 500 {
            theme.error
        } else if req.status >= 400 {
            theme.warn
        } else if req.status > 0 {
            theme.success
        } else {
            theme.muted
        };
        let row = Line::from(vec![
            Span::styled(fit(&req.path, 28), Style::default().fg(theme.fg)),
            Span::styled(
                format!("   {:<6}", req.method),
                Style::default().fg(theme.muted),
            ),
            Span::styled(
                format!("   {:<6}", req.status),
                Style::default().fg(status_color),
            ),
            Span::styled(
                format!("   {}ms", req.latency_ms),
                Style::default().fg(theme.muted),
            ),
            Span::styled(
                format!("   {}", req.retries),
                Style::default().fg(theme.muted),
            ),
        ]);
        f.render_widget(
            Paragraph::new(row),
            Rect {
                x: inner.x,
                y,
                width: inner.width,
                height: 1,
            },
        );
        y += 1;
    }
}

/// Bounded log lines panel.
pub fn render_logs(
    f: &mut Frame,
    area: Rect,
    log_buffer: &std::collections::VecDeque<String>,
    theme: Theme,
) {
    let block = block("Logs", theme, false);
    f.render_widget(block.clone(), area);
    let inner = block.inner(area);

    if log_buffer.is_empty() {
        f.render_widget(
            Paragraph::new("Waiting for activity…")
                .style(Style::default().fg(theme.muted).italic()),
            inner,
        );
        return;
    }

    let text: String = log_buffer
        .iter()
        .rev()
        .map(|line| fit(line, inner.width as usize))
        .collect::<Vec<_>>()
        .join("\n");
    f.render_widget(
        Paragraph::new(text).style(Style::default().fg(theme.muted)),
        inner,
    );
}

/// Footer: clock, mode, and contextual keyboard hints.
pub fn render_footer(
    f: &mut Frame,
    area: Rect,
    now: &str,
    columns: u16,
    is_paused: bool,
    status_line: Option<&crate::app::StatusLine>,
    theme: Theme,
) {
    let pause_str = if is_paused {
        "paused · p resume"
    } else {
        "live"
    };
    let hint = if let Some(sl) = status_line {
        let instant_now = Instant::now();
        if sl.fresh(instant_now) {
            format!("{}   ", sl.text)
        } else {
            String::new()
        }
    } else {
        String::new()
    };
    let text = format!(
        "{hint}{now} · {columns} cols · q quit · p {pause_str} · c clear · r refresh · h help · +/- RPM · P clear cooldown",
        hint = hint,
        now = now,
        columns = columns,
        pause_str = pause_str,
    );
    f.render_widget(
        Paragraph::new(text).style(Style::default().fg(theme.muted).dim()),
        area,
    );
}
