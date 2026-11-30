//! TUI application state, widgets, and event loop.
//!
//! Ports `src/dashboard.js` + `src/ink-dashboard.js` (Ink/React) to
//! `ratatui` + `crossterm`.

use std::collections::VecDeque;
use std::io;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyModifiers};
use crossterm::execute;
use crossterm::terminal::{EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode};
use ratatui::backend::{Backend, CrosstermBackend};
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, BorderType, Cell, Paragraph, Row, Table};
use ratatui::prelude::Stylize;
use ratatui::{Frame, Terminal};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};
use tokio::sync::mpsc;

use nimguard_core::adaptive::{AdaptiveRateController, AdaptiveSnapshot};
use nimguard_core::config::Config;
use nimguard_core::heatmap::RequestHeatmap;
use nimguard_core::metrics::{Metrics, MetricsSnapshot};
use nimguard_core::scheduler::{Scheduler, SchedulerSnapshot, SystemClock};

const MAX_LOG_LINES: usize = 10;
const NARROW_COLUMNS: u16 = 72;
const SPARKLINE_CHARS: &str = "▁▂▃▄▅▆▇█";

// ── Pure helpers (ported from ink-dashboard.js) ──────────────────────────

/// Format milliseconds as `MM:SS` or `H:MM:SS`.
pub fn format_duration(ms: u64) -> String {
    let total = ms / 1000;
    let hours = total / 3600;
    let minutes = (total % 3600) / 60;
    let seconds = total % 60;
    if hours > 0 {
        format!("{hours}:{minutes:02}:{seconds:02}")
    } else {
        format!("{minutes:02}:{seconds:02}")
    }
}

/// Format cooldown milliseconds as `0s`, `1.5s`, or `12s`.
pub fn format_cooldown(ms: u64) -> String {
    if !(ms > 0) {
        return "0s".to_string();
    }
    if ms >= 10000 {
        format!("{}s", ms / 1000)
    } else {
        format!("{:.1}s", ms as f64 / 1000.0)
    }
}

/// One-eighth block sparkline: ▁ (lowest) through █ (highest).
pub fn sparkline(values: &[u64]) -> String {
    if values.is_empty() {
        return String::new();
    }
    let max = values.iter().max().copied().unwrap_or(0);
    if max <= 0 {
        return SPARKLINE_CHARS.chars().nth(0).unwrap_or('▁').to_string().repeat(values.len());
    }
    values
        .iter()
        .map(|&v| {
            let idx = ((v as f64 / max as f64) * 8.0).floor() as usize;
            let idx = idx.min(7);
            SPARKLINE_CHARS.chars().nth(idx).unwrap_or('▁').to_string()
        })
        .collect()
}

/// p-th percentile of a numeric sample set (None when empty).
pub fn percentile(values: &[u64], p: f64) -> Option<u64> {
    let mut samples: Vec<u64> = values.iter().filter(|&&v| v > 0).copied().collect();
    if samples.is_empty() {
        return None;
    }
    samples.sort_unstable();
    let idx = ((p * samples.len() as f64).ceil() as usize).saturating_sub(1).min(samples.len() - 1);
    Some(samples[idx])
}

/// Derive an at-a-glance health status from the current snapshot.
pub fn health_status(
    metrics: &MetricsSnapshot,
    scheduler: &SchedulerSnapshot,
    max_queued: u32,
) -> (&'static str, Color) {
    let critical =
        metrics.status429 > 0
            || scheduler.in_cooldown
            || metrics.average_latency_ms > 15000
            || (max_queued > 0 && scheduler.queue_depth >= max_queued as usize);
    if critical {
        return ("UNHEALTHY", Color::Red);
    }
    let degraded =
        metrics.average_latency_ms > 8000
            || (max_queued > 0 && scheduler.queue_depth >= (max_queued.max(1) as usize) * 3 / 4);
    if degraded {
        return ("DEGRADED", Color::Yellow);
    }
    ("HEALTHY", Color::Green)
}

/// Quit shortcuts: q / Q / Esc / Ctrl+C.
pub fn should_quit_input(code: KeyCode, modifiers: KeyModifiers) -> bool {
    matches!(code, KeyCode::Char('q') | KeyCode::Char('Q') | KeyCode::Esc)
        || (modifiers.contains(KeyModifiers::CONTROL) && code == KeyCode::Char('c'))
}

/// Truncate `text` to fit `width` cells (visual width, not byte length).
pub fn fit_line(text: &str, width: usize) -> String {
    if text.width() <= width {
        return text.to_string();
    }
    let mut char_count = 0;
    let mut col = 0usize;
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

// ── Test default constructors (free functions to avoid orphan rules) ─────

fn default_config_for_test() -> Config {
    Config {
        api_key: Some("test-key".to_string()),
        warnings: Vec::new(),
        base_url: "https://integrate.api.nvidia.com/v1".to_string(),
        listen_host: "127.0.0.1".to_string(),
        listen_port: 8765,
        assumed_rpm_ceiling: 40,
        safety_margin: 0.25,
        effective_rpm_ceiling: 30,
        target_rpm: 30,
        max_in_flight: 2,
        max_queued: 20,
        max_retries: 3,
        base_backoff_ms: 1000,
        max_backoff_ms: 30000,
        request_timeout_ms: 60000,
        log_level: "info".to_string(),
        persistence_enabled: false,
        persistence_path: "./nimguard-state.json".to_string(),
    }
}

fn default_scheduler_snapshot_for_test() -> SchedulerSnapshot {
    SchedulerSnapshot {
        target_rpm: 30,
        target_rate_per_window: 10,
        target_interval_ms: 6000.0,
        max_in_flight: 2,
        max_queued: 20,
        in_flight: 1,
        queue_depth: 3,
        available_rate_slots: 7,
        cooldown_remaining_ms: 0,
        in_cooldown: false,
        window_ms: 60000,
        stats: nimguard_core::scheduler::SchedulerStats::default(),
    }
}

fn default_metrics_snapshot_for_test() -> MetricsSnapshot {
    MetricsSnapshot {
        attempts: 0,
        completions: 0,
        failures: 0,
        status429: 0,
        retries: 0,
        queue_rejections: 0,
        abandoned: 0,
        average_latency_ms: 0,
        recent_latency_ms: Vec::new(),
        recent_requests: Vec::new(),
        uptime_ms: 0,
    }
}

// ── App state ─────────────────────────────────────────────────────────────

pub struct App {
    pub config: Config,
    pub scheduler: Scheduler,
    pub adaptive: Arc<Mutex<AdaptiveRateController>>,
    pub metrics: Arc<Mutex<Metrics<SystemClock>>>,
    pub heatmap: Arc<Mutex<RequestHeatmap<SystemClock>>>,
    pub started_at: Instant,
    pub is_paused: bool,
    pub show_help: bool,
    pub log_buffer: VecDeque<String>,
    pub log_rx: mpsc::UnboundedReceiver<String>,
    last_attempts: u64,
}

impl App {
    pub fn new(
        config: Config,
        scheduler: Scheduler,
        adaptive: Arc<Mutex<AdaptiveRateController>>,
        metrics: Arc<Mutex<Metrics<SystemClock>>>,
        heatmap: Arc<Mutex<RequestHeatmap<SystemClock>>>,
        _started_at: Instant,
        log_rx: mpsc::UnboundedReceiver<String>,
    ) -> Self {
        Self {
            config,
            scheduler,
            adaptive,
            metrics,
            heatmap,
            started_at: _started_at,
            is_paused: false,
            show_help: false,
            log_buffer: VecDeque::new(),
            log_rx,
            last_attempts: 0,
        }
    }

    /// Pull the latest heatmap delta from metrics and record it.
    fn tick_heatmap(&mut self) {
        let metrics = self.metrics.lock().unwrap();
        let attempts = metrics.snapshot().attempts;
        drop(metrics);
        let delta = attempts.saturating_sub(self.last_attempts);
        self.last_attempts = attempts;
        let mut heatmap = self.heatmap.lock().unwrap();
        heatmap.record(delta);
    }

    /// Drain the mpsc log receiver into the bounded ring buffer.
    fn drain_logs(&mut self) {
        while let Ok(line) = self.log_rx.try_recv() {
            self.log_buffer.push_back(line);
            while self.log_buffer.len() > MAX_LOG_LINES {
                self.log_buffer.pop_front();
            }
        }
    }

    /// Snapshot scheduler, adaptive, metrics.
    fn snapshots(&self) -> (SchedulerSnapshot, AdaptiveSnapshot, MetricsSnapshot) {
        let scheduler = self.scheduler.snapshot();
        let adaptive = self.adaptive.lock().unwrap().snapshot();
        let metrics = self.metrics.lock().unwrap().snapshot();
        (scheduler, adaptive, metrics)
    }

    /// Draw one frame.
    pub fn draw<B: Backend>(&mut self, terminal: &mut Terminal<B>) -> io::Result<()> {
        self.drain_logs();
        if !self.is_paused {
            self.tick_heatmap();
        }
        terminal.draw(|f| self.render(f))?;
        Ok(())
    }

    /// Handle a crossterm event. Returns `false` when the app should quit.
    pub fn handle_event(&mut self, event: Event) -> bool {
        match event {
            Event::Key(key) => self.handle_key(key),
            _ => true,
        }
    }

    fn handle_key(&mut self, key: KeyEvent) -> bool {
        if should_quit_input(key.code, key.modifiers) {
            return false;
        }
        match key.code {
            KeyCode::Char('p') => {
                self.is_paused = !self.is_paused;
            }
            KeyCode::Char('c') => {
                self.log_buffer.clear();
            }
            KeyCode::Char('r') => {
                self.tick_heatmap();
            }
            KeyCode::Char('h') | KeyCode::Char('?') => {
                self.show_help = !self.show_help;
            }
            _ => {}
        }
        true
    }

    /// Render the full UI into the given frame.
    fn render(&self, f: &mut Frame) {
        let rect = f.area();
        let narrow = rect.width < NARROW_COLUMNS;

        let (scheduler, adaptive, metrics) = self.snapshots();
        let effective_rpm = adaptive.effective_rpm;
        let target_rpm = self.config.target_rpm;
        let rate_max = target_rpm as usize;
        let rate_used = rate_max.saturating_sub(scheduler.available_rate_slots);
        let attempts = metrics.attempts;
        let completions = metrics.completions;
        let success_pct = if attempts > 0 {
            Some(((completions as f64 / attempts as f64) * 100.0) as u32)
        } else {
            None
        };
        let p95 = percentile(&metrics.recent_latency_ms, 0.95);
        let now = chrono_time_str();
        let cooldown = format_cooldown(scheduler.cooldown_remaining_ms);
        let health = health_status(&metrics, &scheduler, self.config.max_queued);
        let wildcard = self.config.listen_host == "0.0.0.0" || self.config.listen_host == "::";
        let host = if wildcard { "127.0.0.1" } else { &self.config.listen_host };
        let origin = format!("http://{host}:{}", self.config.listen_port);

        let chunks = Layout::default()
            .direction(Direction::Vertical)
            .constraints([
                Constraint::Length(7),   // header
                Constraint::Length(1),   // help (conditional)
                Constraint::Length(1),   // spacer
                Constraint::Fill(1),     // main body
                Constraint::Length(12),  // recent requests
                Constraint::Length(8),   // recent logs
                Constraint::Length(1),   // footer
            ])
            .split(rect);

        // ── Header ──
        render_header(f, chunks[0], &origin, effective_rpm, target_rpm, &health, self.started_at);

        // ── Help overlay ──
        if self.show_help {
            render_help_overlay(f, chunks[1]);
        }

        // ── Main body ──
        let body_chunks = if narrow {
            Layout::default()
                .direction(Direction::Vertical)
                .constraints([Constraint::Fill(1), Constraint::Fill(1)])
                .split(chunks[3])
        } else {
            Layout::default()
                .direction(Direction::Horizontal)
                .constraints([Constraint::Fill(1), Constraint::Fill(1)])
                .split(chunks[3])
        };

        // Live state
        render_live_state(
            f,
            body_chunks[0],
            narrow,
            &scheduler,
            &metrics,
            &adaptive,
            effective_rpm,
            target_rpm,
            self.config.max_in_flight,
            self.config.max_queued,
            rate_used,
            rate_max,
            success_pct,
            p95,
            attempts,
            cooldown,
            &health,
            self.started_at,
        );

        // Heatmap (side by side on wide, own row on narrow)
        if !narrow {
            render_heatmap(f, body_chunks[1], &self.heatmap);
        } else {
            render_heatmap(f, chunks[4], &self.heatmap);
        }

        // ── Recent requests ──
        let req_area = if narrow { chunks[5] } else { chunks[4] };
        render_recent_requests(f, req_area, &metrics);

        // ── Recent logs ──
        let log_area = if narrow { chunks[6] } else { chunks[5] };
        render_recent_logs(f, log_area, &self.log_buffer);

        // ── Footer ──
        let footer_area = if narrow { chunks[7] } else { chunks[6] };
        render_footer(f, footer_area, &now, rect.width, self.is_paused);
    }

    /// Run the TUI event loop.
    pub async fn run(
        mut self,
        mut terminal: Terminal<CrosstermBackend<std::io::Stdout>>,
    ) -> Result<(), Box<dyn std::error::Error>> {
        enable_raw_mode()?;
        let mut stdout = io::stdout();
        execute!(stdout, EnterAlternateScreen)?;

        let (event_tx, mut event_rx) = mpsc::unbounded_channel::<Event>();
        {
            let tx = event_tx;
            tokio::spawn(async move {
                loop {
                    if event::poll(Duration::from_millis(50)).unwrap_or(false) {
                        if let Ok(ev) = event::read() {
                            let _ = tx.send(ev);
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            });
        }

        let mut interval = tokio::time::interval(Duration::from_secs(1));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            tokio::select! {
                _ = interval.tick() => {
                    self.draw(&mut terminal)?;
                }
                Some(ev) = event_rx.recv() => {
                    if !self.handle_event(ev) {
                        break;
                    }
                    self.draw(&mut terminal)?;
                }
            }
        }

        disable_raw_mode()?;
        execute!(terminal.backend_mut(), LeaveAlternateScreen)?;
        terminal.show_cursor()?;
        Ok(())
    }
}

// ── Widgets ───────────────────────────────────────────────────────────────

fn render_header(
    f: &mut Frame,
    area: Rect,
    origin: &str,
    effective_rpm: u32,
    target_rpm: u32,
    health: &(&str, Color),
    _started_at: Instant,
) {
    let rate_color = if effective_rpm < target_rpm { Color::Yellow } else { Color::Green };
    let ceiling = "–";

    // 3 rows: title/badge, subtitle, endpoint/rate info.
    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1); 3])
        .split(area);

    // Row 1: title (left) + badge (right).
    let row1 = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Fill(1), Constraint::Length(20)])
        .split(rows[0]);

    let title = Paragraph::new(format!("NimGuard v{}", env!("CARGO_PKG_VERSION")))
        .style(Style::default().fg(Color::Cyan).bold());
    f.render_widget(title, row1[0]);

    let badge = Paragraph::new(format!("● {}", health.0))
        .style(Style::default().fg(health.1).bold())
        .alignment(ratatui::layout::Alignment::Right);
    f.render_widget(badge, row1[1]);

    // Row 2: subtitle (full width).
    let subtitle = Paragraph::new("Local rate-limit proxy for NVIDIA NIM")
        .style(Style::default().dim());
    f.render_widget(subtitle, rows[1]);

    // Row 3: endpoint info (left) + rate info (right).
    let row3 = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Fill(1), Constraint::Length(1), Constraint::Fill(1)])
        .split(rows[2]);

    let left_info = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1); 1])
        .split(row3[0]);

    f.render_widget(
        Paragraph::new(format!("Endpoint: {origin}/v1  Status: {origin}/_/status  Upstream: https://integrate.api.nvidia.com/v1"))
            .style(Style::default().fg(Color::Cyan).bold()),
        left_info[0],
    );

    let right_info = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1); 1])
        .split(row3[2]);

    f.render_widget(
        Paragraph::new(format!("Rate: {effective_rpm} / {target_rpm} RPM   Ceiling: {ceiling} RPM"))
            .style(Style::default().fg(rate_color).bold()),
        right_info[0],
    );
}

fn render_help_overlay(f: &mut Frame, area: Rect) {
    let block = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .title("Key bindings");
    let text = "q / Esc / Ctrl+C   Quit\n\
                p                 Pause / resume auto-refresh\n\
                c                 Clear recent logs\n\
                r                 Refresh now\n\
                h / ?             Show / hide this help";
    let paragraph = Paragraph::new(text).block(block);
    f.render_widget(paragraph, area);
}

fn render_live_state(
    f: &mut Frame,
    area: Rect,
    _narrow: bool,
    scheduler: &SchedulerSnapshot,
    metrics: &MetricsSnapshot,
    adaptive: &AdaptiveSnapshot,
    _effective_rpm: u32,
    _target_rpm: u32,
    max_in_flight: u32,
    max_queued: u32,
    rate_used: usize,
    rate_max: usize,
    success_pct: Option<u32>,
    p95: Option<u64>,
    attempts: u64,
    cooldown: String,
    health: &(&str, Color),
    started_at: Instant,
) {
    let block = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(health.1))
        .title(format!(" Live state ({}) ", health.0));
    f.render_widget(block.clone(), area);

    let inner = block.inner(area);
    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints(vec![Constraint::Length(1); 13])
        .split(inner);

    let label_style = Style::default().dim();
    let value_style = Style::default();

    // Rate window bar
    let ratio = if rate_max > 0 { rate_used as f64 / rate_max as f64 } else { 0.0 };
    let bar_color = if ratio >= 1.0 { Color::Red } else if ratio >= 0.75 { Color::Yellow } else { Color::Green };
    let filled = (ratio * 16.0).round() as usize;
    let bar = format!(
        "{}{} {}/{}",
        "█".repeat(filled),
        "░".repeat(16usize.saturating_sub(filled)),
        rate_used,
        rate_max
    );
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("Rate window ", label_style),
            Span::styled(bar, Style::default().fg(bar_color)),
        ])),
        rows[0],
    );

    // In flight
    let if_ratio = if max_in_flight > 0 {
        scheduler.in_flight as f64 / max_in_flight as f64
    } else {
        0.0
    };
    let if_filled = (if_ratio * 16.0).round() as usize;
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("in-flight ", label_style),
            Span::styled(
                format!("{}{}", "█".repeat(if_filled), "░".repeat(16usize.saturating_sub(if_filled))),
                Style::default().fg(Color::Green),
            ),
            Span::styled(format!(" {}/{}", scheduler.in_flight, max_in_flight), value_style),
        ])),
        rows[1],
    );

    // Queue
    let q_ratio = if max_queued > 0 {
        scheduler.queue_depth as f64 / max_queued as f64
    } else {
        0.0
    };
    let q_filled = (q_ratio * 16.0).round() as usize;
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("queued    ", label_style),
            Span::styled(
                format!("{}{}", "█".repeat(q_filled), "░".repeat(16usize.saturating_sub(q_filled))),
                Style::default().fg(Color::Green),
            ),
            Span::styled(format!(" {}/{}", scheduler.queue_depth, max_queued), value_style),
        ])),
        rows[2],
    );

    let status_color = if metrics.status429 > 0 { Color::Red } else { Color::Green };
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("429s       ", label_style),
            Span::styled(metrics.status429.to_string(), Style::default().fg(status_color).bold()),
        ])),
        rows[3],
    );
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("retries   ", label_style),
            Span::styled(metrics.retries.to_string(), value_style),
        ])),
        rows[4],
    );
    let success_str = success_pct.map_or("–".to_string(), |p| format!("{p}%"));
    let success_color = match success_pct {
        Some(p) if p >= 95 => Color::Green,
        Some(p) if p >= 80 => Color::Yellow,
        Some(_) => Color::Red,
        None => Color::Reset,
    };
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("Success    ", label_style),
            Span::styled(success_str, Style::default().fg(success_color)),
        ])),
        rows[5],
    );
    let p95_str = p95.map_or("–".to_string(), |p| format!("{p}ms"));
    let p95_color = match p95 {
        Some(p) if p > 8000 => Color::Red,
        Some(p) if p > 4000 => Color::Yellow,
        Some(_) => Color::Reset,
        None => Color::Reset,
    };
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("p95 latency", label_style),
            Span::styled(p95_str, Style::default().fg(p95_color)),
        ])),
        rows[6],
    );
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("Total      ", label_style),
            Span::styled(attempts.to_string(), value_style),
        ])),
        rows[7],
    );
    let avg_color = if metrics.average_latency_ms > 8000 { Color::Red } else if metrics.average_latency_ms > 4000 { Color::Yellow } else { Color::Reset };
    let spark = sparkline(&metrics.recent_latency_ms);
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("avg", label_style),
            Span::styled(
                format!("{}ms", metrics.average_latency_ms),
                Style::default()
                    .fg(avg_color)
                    .add_modifier(if metrics.average_latency_ms > 8000 { Modifier::BOLD } else { Modifier::empty() }),
            ),
            Span::styled(format!("  {spark}"), Style::default().dim()),
        ])),
        rows[8],
    );
    let cd_color = if cooldown == "0s" { Color::Reset } else { Color::Yellow };
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("cooldown ", label_style),
            Span::styled(cooldown.clone(), Style::default().fg(cd_color).add_modifier(if cooldown != "0s" { Modifier::BOLD } else { Modifier::empty() })),
        ])),
        rows[9],
    );
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("Persistence", label_style),
            Span::styled(if true { "off" } else { "on" }, value_style),
        ])),
        rows[10],
    );
    let uptime = format_duration(started_at.elapsed().as_millis() as u64);
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("up ", label_style),
            Span::styled(uptime, value_style),
        ])),
        rows[11],
    );
    if !adaptive.last_change_reason.is_empty() && adaptive.last_change_reason != "initialized" {
        f.render_widget(
            Paragraph::new(format!("Adaptive: {}", adaptive.last_change_reason))
                .style(Style::default().dim().fg(Color::Gray)),
            rows[12],
        );
    }
}

fn render_heatmap(f: &mut Frame, area: Rect, heatmap: &Arc<Mutex<RequestHeatmap<SystemClock>>>) {
    let block = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .title(" Requests / sec ");
    f.render_widget(block.clone(), area);

    let inner = block.inner(area);
    let mut h = heatmap.lock().unwrap();
    let series = h.series();
    let total: u64 = series.iter().sum();
    let peak: u64 = series.iter().max().copied().unwrap_or(0);

    // Render cells: each cell is a span with █ or ░ colored by intensity.
    let available_width = inner.width as usize;
    let display_len = available_width.max(10).min(series.len().max(10));
    let padded: Vec<u64> = std::iter::repeat(0u64)
        .take(display_len.saturating_sub(series.len()))
        .chain(series.iter().rev().take(display_len).copied())
        .collect();

    let cells: Vec<Span> = padded
        .iter()
        .map(|&count| {
            let (ch, color) = if count >= 5 { ("█", Color::Red) } else if count >= 3 { ("█", Color::Yellow) } else if count >= 1 { ("█", Color::Green) } else { ("░", Color::Reset) };
            let style = if count == 0 { Style::default().dim() } else { Style::default().fg(color) };
            Span::styled(ch.to_string(), style)
        })
        .collect();

    let row = Paragraph::new(Line::from(cells));
    f.render_widget(row, inner);

    // Axis marks (below the row)
    let start_mark = if inner.width > 60 { format!("−{}s", display_len) } else { String::new() };
    let now_mark = if inner.width > 60 { "now" } else { "" };
    let axis_text = format!(
        "{}{}{}",
        start_mark,
        " ".repeat((inner.width as usize).saturating_sub(start_mark.len() + now_mark.len())),
        now_mark
    );
    let axis_area = Rect { x: inner.x, y: inner.y.saturating_add(1), width: inner.width, height: 1 };
    f.render_widget(
        Paragraph::new(axis_text).style(Style::default().dim()),
        axis_area,
    );

    // Footer (below axis)
    let footer_text = format!("{total} total · {peak} peak/s · {display_len}-second window");
    let footer_area = Rect { x: inner.x, y: inner.y.saturating_add(2), width: inner.width, height: 1 };
    f.render_widget(
        Paragraph::new(footer_text).style(Style::default().dim()),
        footer_area,
    );

    // Legend (below footer)
    let legend = Paragraph::new(Line::from(vec![
        Span::styled("idle ", Style::default().dim()),
        Span::styled("░", Style::default().dim()),
        Span::styled("  1-2 ", Style::default().dim()),
        Span::styled("█", Style::default().fg(Color::Green)),
        Span::styled("  3-4 ", Style::default().dim()),
        Span::styled("█", Style::default().fg(Color::Yellow)),
        Span::styled("  5+ ", Style::default().dim()),
        Span::styled("█", Style::default().fg(Color::Red)),
    ]));
    let legend_area = Rect { x: inner.x, y: inner.y.saturating_add(3), width: inner.width, height: 1 };
    f.render_widget(legend, legend_area);
}

fn render_recent_requests(f: &mut Frame, area: Rect, metrics: &MetricsSnapshot) {
    let block = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .title(" Recent requests ");
    f.render_widget(block.clone(), area);

    let inner = block.inner(area);
    let requests = &metrics.recent_requests;

    if requests.is_empty() {
        let empty = Paragraph::new("No requests yet.").style(Style::default().dim());
        f.render_widget(empty, inner);
        return;
    }

    // Top-endpoints line
    let mut path_counts: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for r in requests {
        *path_counts.entry(r.path.as_str()).or_insert(0) += 1;
    }
    let mut top: Vec<(&str, usize)> = path_counts.into_iter().collect();
    top.sort_by(|a, b| b.1.cmp(&a.1));
    let top_line: String = top.iter().take(3).map(|(p, c)| format!("{p} ×{c}")).collect::<Vec<_>>().join("  ");

    let top_offset = if !top_line.is_empty() {
        let top_para = Paragraph::new(format!("top {top_line}")).style(Style::default().dim());
        let top_area = Rect { x: inner.x, y: inner.y, width: inner.width, height: 1 };
        f.render_widget(top_para, top_area);
        1
    } else {
        0
    };

    // Table header + rows
    let fixed_width = 9 + 8 + 8 + 9 + 8;
    let path_width = (inner.width as usize).saturating_sub(fixed_width).saturating_sub(4).max(16);

    let header_cells = [
        Cell::from("Time").style(Style::default().dim().add_modifier(Modifier::BOLD)),
        Cell::from("Method").style(Style::default().dim().add_modifier(Modifier::BOLD)),
        Cell::from("Path").style(Style::default().dim().add_modifier(Modifier::BOLD)),
        Cell::from("Status").style(Style::default().dim().add_modifier(Modifier::BOLD)),
        Cell::from("Latency").style(Style::default().dim().add_modifier(Modifier::BOLD)),
        Cell::from("Retries").style(Style::default().dim().add_modifier(Modifier::BOLD)),
    ];
    let header = Row::new(header_cells).height(1).style(Style::default());

    let mut rows: Vec<Row> = Vec::new();
    for r in requests {
        let time = format_time(r.t);
        let status_color = if r.status >= 500 { Color::Red } else if r.status >= 400 { Color::Yellow } else if r.status == 0 { Color::Gray } else { Color::Green };
        let retries_str = if r.retries > 0 { r.retries.to_string() } else { "–".to_string() };
        let row_cells = [
            Cell::from(fit_line(&time, 9)),
            Cell::from(fit_line(&r.method, 8)),
            Cell::from(fit_line(&r.path, path_width)),
            Cell::from(fit_line(&r.status.to_string(), 8)).style(Style::default().fg(status_color).add_modifier(Modifier::BOLD)),
            Cell::from(fit_line(&format!("{}ms", r.latency_ms), 9)).style(Style::default().dim()),
            Cell::from(fit_line(&retries_str, 8)).style(Style::default().dim()),
        ];
        rows.push(Row::new(row_cells).height(1));
    }

    let widths = [
        Constraint::Length(9),
        Constraint::Length(8),
        Constraint::Length(path_width as u16),
        Constraint::Length(8),
        Constraint::Length(9),
        Constraint::Length(8),
    ];

    let table = Table::new(rows, widths).header(header);

    let table_area = Rect {
        x: inner.x,
        y: inner.y.saturating_add(top_offset),
        width: inner.width,
        height: inner.height.saturating_sub(top_offset),
    };
    f.render_widget(table, table_area);
}

fn render_recent_logs(f: &mut Frame, area: Rect, log_buffer: &VecDeque<String>) {
    let block = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .title(" Recent logs ");
    f.render_widget(block.clone(), area);

    let inner = block.inner(area);
    if log_buffer.is_empty() {
        let empty = Paragraph::new("Waiting for activity...").style(Style::default().dim());
        f.render_widget(empty, inner);
        return;
    }

    let text = log_buffer
        .iter()
        .map(|line| fit_line(line, inner.width as usize))
        .collect::<Vec<_>>()
        .join("\n");
    let paragraph = Paragraph::new(text).style(Style::default().dim());
    f.render_widget(paragraph, inner);
}

fn render_footer(f: &mut Frame, area: Rect, now: &str, columns: u16, is_paused: bool) {
    let pause_str = if is_paused { "paused · p resume" } else { "live" };
    let text = format!("{now} · {columns} cols · q quit · {pause_str} · c clear · r refresh · h help");
    let footer = Paragraph::new(text).style(Style::default().dim());
    f.render_widget(footer, area);
}

// ── Time helpers ──────────────────────────────────────────────────────────

fn chrono_time_str() -> String {
    let now = std::time::SystemTime::now();
    let dur = now.duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let secs = dur.as_secs();
    let h = ((secs % 86400) / 3600) as u8;
    let m = ((secs % 3600) / 60) as u8;
    let s = (secs % 60) as u8;
    format!("{h:02}:{m:02}:{s:02}")
}

fn format_time(ms: u64) -> String {
    let secs = ms / 1000;
    let h = ((secs % 86400) / 3600) as u8;
    let m = ((secs % 3600) / 60) as u8;
    let s = (secs % 60) as u8;
    format!("{h:02}:{m:02}:{s:02}")
}

// ── Tests ─────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;

    #[test]
    fn format_duration_formats_ms() {
        assert_eq!(format_duration(4000), "00:04");
        assert_eq!(format_duration(65000), "01:05");
        assert_eq!(format_duration(3725000), "1:02:05");
        assert_eq!(format_duration(0), "00:00");
    }

    #[test]
    fn format_cooldown_formats_ms() {
        assert_eq!(format_cooldown(0), "0s");
        assert_eq!(format_cooldown(1500), "1.5s");
        assert_eq!(format_cooldown(12000), "12s");
        assert_eq!(format_cooldown(500), "0.5s");
    }

    #[test]
    fn sparkline_maps_values() {
        assert_eq!(sparkline(&[]), "");
        assert_eq!(sparkline(&[0, 0, 0]), "▁▁▁");
        assert_eq!(sparkline(&[1, 2, 4, 8]), "▂▃▅█");
    }

    #[test]
    fn percentile_returns_pth_value() {
        assert_eq!(percentile(&[1, 2, 3, 4, 5], 0.95), Some(5));
        assert_eq!(percentile(&[], 0.95), None);
        assert_eq!(percentile(&[10], 0.5), Some(10));
    }

    #[test]
    fn health_status_critical_when_429() {
        let mut metrics = default_metrics_snapshot_for_test();
        metrics.status429 = 1;
        let scheduler = default_scheduler_snapshot_for_test();
        let config = default_config_for_test();
        let (label, _) = health_status(&metrics, &scheduler, config.max_queued);
        assert_eq!(label, "UNHEALTHY");
    }

    #[test]
    fn health_status_healthy_by_default() {
        let metrics = default_metrics_snapshot_for_test();
        let scheduler = default_scheduler_snapshot_for_test();
        let config = default_config_for_test();
        let (label, _) = health_status(&metrics, &scheduler, config.max_queued);
        assert_eq!(label, "HEALTHY");
    }

    #[test]
    fn should_quit_input_detects_quit_keys() {
        assert!(should_quit_input(KeyCode::Char('q'), KeyModifiers::empty()));
        assert!(should_quit_input(KeyCode::Char('Q'), KeyModifiers::empty()));
        assert!(should_quit_input(KeyCode::Esc, KeyModifiers::empty()));
        assert!(should_quit_input(KeyCode::Char('c'), KeyModifiers::CONTROL));
        assert!(!should_quit_input(KeyCode::Char('x'), KeyModifiers::empty()));
    }

    #[test]
    fn fit_line_truncates_on_visual_width() {
        assert_eq!(fit_line("ab", 3), "ab");
        assert_eq!(fit_line("abcdef", 3), "abc");
    }

    #[test]
    fn app_initial_state() {
        let (_tx, rx) = mpsc::unbounded_channel::<String>();
        let _app = App::new(
            default_config_for_test(),
            Scheduler::new(SystemClock, 30, 2, 20, 60000),
            Arc::new(Mutex::new(AdaptiveRateController::new(30, Some(40), None, None, None, None))),
            Arc::new(Mutex::new(Metrics::new(SystemClock))),
            Arc::new(Mutex::new(RequestHeatmap::new(SystemClock))),
            Instant::now(),
            rx,
        );
        // App constructed successfully
    }

    #[tokio::test]
    async fn app_renders_required_strings() {
        let (tx, rx) = mpsc::unbounded_channel::<String>();
        let _ = tx.send("INFO [app] listening".to_string());

        let mut app = App::new(
            default_config_for_test(),
            Scheduler::new(SystemClock, 30, 2, 20, 60000),
            Arc::new(Mutex::new(AdaptiveRateController::new(28, Some(40), None, None, None, None))),
            Arc::new(Mutex::new(Metrics::new(SystemClock))),
            Arc::new(Mutex::new(RequestHeatmap::new(SystemClock))),
            Instant::now(),
            rx,
        );

        let backend = TestBackend::new(100, 50);
        let mut terminal = Terminal::new(backend).unwrap();
        app.draw(&mut terminal).unwrap();

        let content = terminal.backend().to_string();

        for expected in [
            "NimGuard v",
            "127.0.0.1:8765/v1",
            "28 / 30 RPM",
            "in-flight",
            "queued",
            "429s",
            "retries",
            "avg",
            "cooldown",
            "up ",
            "Live state",
            "Requests / sec",
            "Recent logs",
            "INFO [app] listening",
            "q quit",
        ] {
            assert!(
                content.contains(expected),
                "rendered output should contain \"{expected}\":\n{content}"
            );
        }
    }

    #[test]
    fn app_handle_event_quit() {
        let (_tx, rx) = mpsc::unbounded_channel::<String>();
        let mut app = App::new(
            default_config_for_test(),
            Scheduler::new(SystemClock, 30, 2, 20, 60000),
            Arc::new(Mutex::new(AdaptiveRateController::new(30, Some(40), None, None, None, None))),
            Arc::new(Mutex::new(Metrics::new(SystemClock))),
            Arc::new(Mutex::new(RequestHeatmap::new(SystemClock))),
            Instant::now(),
            rx,
        );

        // Quit keys cause handle_event to return false (app should quit).
        assert!(!app.handle_event(Event::Key(KeyEvent::from(KeyCode::Char('q')))));
        assert!(!app.handle_event(Event::Key(KeyEvent::from(KeyCode::Char('Q')))));
        assert!(!app.handle_event(Event::Key(KeyEvent::from(KeyCode::Esc))));
        assert!(!app.handle_event(Event::Key(KeyEvent {
            code: KeyCode::Char('c'),
            modifiers: KeyModifiers::CONTROL,
            kind: crossterm::event::KeyEventKind::Press,
            state: crossterm::event::KeyEventState::empty(),
        })));
        // Non-quit key returns true.
        assert!(app.handle_event(Event::Key(KeyEvent::from(KeyCode::Char('x')))));
    }
}
