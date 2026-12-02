//! TUI application state, event loop, and render orchestration.
//!
//! A command center for the NimGuard rate limiter — an operable surface with
//! live budget gauges, a health narrative, a requests-per-second heatmap, a
//! high-resolution braille latency chart, outcome metrics, a recent-requests
//! table, and bounded logs.
//!
//! Design intent (tui-design):
//!  - Work = "monitor changing measurements" + "operate a resource" → a
//!    persistent multi-panel widget dashboard with stable panel roles.
//!  - Responsive: secondary panels collapse on narrow viewports; state is
//!    preserved when they return.
//!  - One owner for input parsing (`handle_key`); no competing readers.
//!  - Render a snapshot of state; never mutate the domain model from draw.
//!  - Semantic color slots (fg, muted, brand, success, warn, error, border,
//!    border_focused) with NO_COLOR respected before color selection.
//!  - Contextual footer hints; operations leave a retrievable status line.

use std::collections::VecDeque;
use std::io;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyModifiers};
use crossterm::execute;
use crossterm::terminal::{
    disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen,
};
use ratatui::backend::{Backend, CrosstermBackend};
use ratatui::layout::{Constraint, Direction, Layout};
use ratatui::style::Color;
use ratatui::{Frame, Terminal};
use tokio::sync::mpsc;

use crate::theme::Theme;
use crate::widgets::{render_activity, render_budget, render_footer, render_header, render_logs};

use nimguard_core::adaptive::{AdaptiveRateController, AdaptiveSnapshot};
use nimguard_core::config::Config;
use nimguard_core::heatmap::RequestHeatmap;
use nimguard_core::metrics::{Metrics, MetricsSnapshot};
use nimguard_core::scheduler::{Scheduler, SchedulerSnapshot, SystemClock};

pub use crate::graphs::{fit as fit_line, sparkline as sparkline_str};

const MAX_LOG_LINES: usize = 8;
const NARROW_COLUMNS: u16 = 100;

/// How long an operation status line remains visible.
const STATUS_TTL_MS: u64 = 3000;

// ── Pure helpers ──────────────────────────────────────────────────────────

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

/// p-th percentile of a numeric sample set (None when empty).
pub fn percentile(values: &[u64], p: f64) -> Option<u64> {
    let mut samples: Vec<u64> = values.iter().filter(|&&v| v > 0).copied().collect();
    if samples.is_empty() {
        return None;
    }
    samples.sort_unstable();
    let idx = ((p * samples.len() as f64).ceil() as usize)
        .saturating_sub(1)
        .min(samples.len() - 1);
    Some(samples[idx])
}

/// Derive an at-a-glance health status from the current snapshot.
pub fn health_status(
    metrics: &MetricsSnapshot,
    scheduler: &SchedulerSnapshot,
    max_queued: u32,
) -> (&'static str, Color) {
    let critical = metrics.status429 > 0
        || scheduler.in_cooldown
        || metrics.average_latency_ms > 15000
        || (max_queued > 0 && scheduler.queue_depth >= max_queued as usize);
    if critical {
        return ("UNHEALTHY", Color::Red);
    }
    let degraded = metrics.average_latency_ms > 8000
        || (max_queued > 0 && scheduler.queue_depth >= (max_queued.max(1) as usize) * 3 / 4);
    if degraded {
        return ("DEGRADED", Color::Yellow);
    }
    ("HEALTHY", Color::Green)
}

/// A one-line explanation of *why* the current health state holds.
pub fn health_narrative(
    metrics: &MetricsSnapshot,
    scheduler: &SchedulerSnapshot,
    max_queued: u32,
) -> String {
    if metrics.status429 > 0 {
        return format!("{} HTTP 429(s) — upstream is throttling", metrics.status429);
    }
    if scheduler.in_cooldown {
        return format!(
            "cooldown active ({}) — dispatching paused",
            format_cooldown(scheduler.cooldown_remaining_ms)
        );
    }
    if metrics.average_latency_ms > 15000 {
        return format!(
            "average latency {}ms — high upstream response time",
            metrics.average_latency_ms
        );
    }
    if max_queued > 0 && scheduler.queue_depth >= max_queued as usize {
        return format!(
            "queue full ({}/{}) — rejecting new requests",
            scheduler.queue_depth, max_queued
        );
    }
    if metrics.average_latency_ms > 8000
        || (max_queued > 0 && scheduler.queue_depth >= (max_queued.max(1) as usize) * 3 / 4)
    {
        return "elevated latency or queue pressure — monitor closely".to_string();
    }
    "all budgets within limits — dispatching normally".to_string()
}

/// Quit shortcuts: q / Q / Esc / Ctrl+C.
pub fn should_quit_input(code: KeyCode, modifiers: KeyModifiers) -> bool {
    matches!(code, KeyCode::Char('q') | KeyCode::Char('Q') | KeyCode::Esc)
        || (modifiers.contains(KeyModifiers::CONTROL) && code == KeyCode::Char('c'))
}

// ── App state ─────────────────────────────────────────────────────────────

/// A transient operation result shown to the user (expires after STATUS_TTL_MS).
#[derive(Clone, Debug)]
pub struct StatusLine {
    pub text: String,
    pub shown_at: Instant,
}

impl StatusLine {
    pub fn fresh(&self, now: Instant) -> bool {
        now.duration_since(self.shown_at).as_millis() < STATUS_TTL_MS as u128
    }
}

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
    /// Last operation result shown to the user (expires after STATUS_TTL_MS).
    status_line: Option<StatusLine>,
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
            status_line: None,
        }
    }

    /// Record an operation result to show the user.
    fn set_status(&mut self, text: String) {
        self.status_line = Some(StatusLine {
            text,
            shown_at: Instant::now(),
        });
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

    /// Handle a keypress. Returns `false` when the app should quit.
    ///
    /// One owner for all input parsing — no competing readers (tui-design).
    fn handle_key(&mut self, key: KeyEvent) -> bool {
        if should_quit_input(key.code, key.modifiers) {
            return false;
        }
        match key.code {
            KeyCode::Char('p') => {
                self.is_paused = !self.is_paused;
                self.set_status(if self.is_paused {
                    "paused — auto-refresh stopped".to_string()
                } else {
                    "live — auto-refresh resumed".to_string()
                });
            }
            KeyCode::Char('c') => {
                self.log_buffer.clear();
                self.set_status("logs cleared".to_string());
            }
            KeyCode::Char('r') => {
                self.tick_heatmap();
                self.set_status("refreshed".to_string());
            }
            KeyCode::Char('h') | KeyCode::Char('?') => {
                self.show_help = !self.show_help;
            }
            KeyCode::Char('+') | KeyCode::Char('=') => {
                self.adjust_target_rpm(5);
            }
            KeyCode::Char('-') => {
                self.adjust_target_rpm(-5);
            }
            KeyCode::Char('P') => {
                self.scheduler.clear_cooldown();
                self.set_status("cooldown cleared".to_string());
            }
            _ => {}
        }
        true
    }

    /// Adjust the live target RPM by `delta` (clamped >= 1).
    fn adjust_target_rpm(&mut self, delta: i32) {
        let snap = self.scheduler.snapshot();
        let current = snap.target_rpm as i32;
        let next = (current + delta).max(1);
        self.scheduler.set_target_rpm(next as u32);
        self.set_status(format!("target RPM {current} -> {next}"));
    }

    /// Render the full UI into the given frame.
    fn render(&self, f: &mut Frame) {
        let rect = f.area();
        let narrow = rect.width < NARROW_COLUMNS;

        let (scheduler, adaptive, metrics) = self.snapshots();
        let effective_rpm = adaptive.effective_rpm;
        let target_rpm = self.config.target_rpm;
        let rate_used = (target_rpm as usize).saturating_sub(scheduler.available_rate_slots);
        let _attempts = metrics.attempts;
        let _completions = metrics.completions;
        let p95 = percentile(&metrics.recent_latency_ms, 0.95);
        let health = health_status(&metrics, &scheduler, self.config.max_queued);
        let narrative = health_narrative(&metrics, &scheduler, self.config.max_queued);
        let wildcard = self.config.listen_host == "0.0.0.0" || self.config.listen_host == "::";
        let host = if wildcard {
            "127.0.0.1"
        } else {
            &self.config.listen_host
        };
        let origin = format!("http://{host}:{}", self.config.listen_port);

        let theme = Theme::resolved();

        // ── Layout ──
        // Header | main body | logs | footer
        let chunks = Layout::default()
            .direction(Direction::Vertical)
            .constraints([
                Constraint::Length(5), // header
                Constraint::Fill(1),   // main body
                Constraint::Length(6), // logs
                Constraint::Length(1), // footer
            ])
            .split(rect);

        render_header(
            f,
            chunks[0],
            &origin,
            effective_rpm,
            target_rpm,
            &health,
            &narrative,
            theme,
        );

        // ── Main body ──
        let body_chunks = if narrow {
            Layout::default()
                .direction(Direction::Vertical)
                .constraints([
                    Constraint::Length(14), // budget
                    Constraint::Fill(1),    // activity
                ])
                .split(chunks[1])
        } else {
            Layout::default()
                .direction(Direction::Horizontal)
                .constraints([Constraint::Percentage(45), Constraint::Percentage(55)])
                .split(chunks[1])
        };

        // Budget (hero panel — always present, left on wide / top on narrow)
        render_budget(
            f,
            body_chunks[0],
            &scheduler,
            &adaptive,
            effective_rpm,
            target_rpm,
            rate_used,
            target_rpm as usize,
            self.config.max_in_flight,
            self.config.max_queued,
            &health,
            &narrative,
            self.status_line.as_ref(),
            theme,
        );

        // Activity (right on wide / bottom on narrow)
        render_activity(
            f,
            body_chunks[1],
            &self.heatmap,
            &metrics,
            &scheduler,
            &adaptive,
            p95,
            theme,
        );

        // ── Logs ──
        render_logs(f, chunks[2], &self.log_buffer, theme);

        // ── Footer ──
        let now = chrono_time_str();
        render_footer(
            f,
            chunks[3],
            &now,
            rect.width,
            self.is_paused,
            self.status_line.as_ref(),
            theme,
        );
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

// ── Time helpers ──────────────────────────────────────────────────────────

fn chrono_time_str() -> String {
    let now = std::time::SystemTime::now();
    let dur = now
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = dur.as_secs();
    let h = ((secs % 86400) / 3600) as u8;
    let m = ((secs % 3600) / 60) as u8;
    let s = (secs % 60) as u8;
    format!("{h:02}:{m:02}:{s:02}")
}

// ── Tests ─────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::Theme;
    use ratatui::backend::TestBackend;
    use ratatui::style::Color;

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
        assert_eq!(sparkline_str(&[]), "");
        assert_eq!(sparkline_str(&[0, 0, 0]), "▁▁▁");
        assert_eq!(sparkline_str(&[1, 2, 4, 8]), "▂▃▅█");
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
        assert!(!should_quit_input(
            KeyCode::Char('x'),
            KeyModifiers::empty()
        ));
    }

    #[test]
    fn fit_line_truncates_on_visual_width() {
        assert_eq!(fit_line("ab", 3), "ab");
        assert_eq!(fit_line("abcdef", 3), "abc");
    }

    #[test]
    fn health_narrative_explains_state() {
        let mut metrics = default_metrics_snapshot_for_test();
        metrics.status429 = 3;
        let scheduler = default_scheduler_snapshot_for_test();
        let config = default_config_for_test();
        let narrative = health_narrative(&metrics, &scheduler, config.max_queued);
        assert!(narrative.contains("429"));
        assert!(narrative.contains("throttling"));
    }

    #[test]
    fn app_initial_state() {
        let (_tx, rx) = mpsc::unbounded_channel::<String>();
        let _app = App::new(
            default_config_for_test(),
            Scheduler::new(SystemClock, 30, 2, 20, 60000),
            Arc::new(Mutex::new(AdaptiveRateController::new(
                30,
                Some(40),
                None,
                None,
                None,
                None,
            ))),
            Arc::new(Mutex::new(Metrics::new(SystemClock))),
            Arc::new(Mutex::new(RequestHeatmap::new(SystemClock))),
            Instant::now(),
            rx,
        );
    }

    #[tokio::test]
    async fn app_renders_required_strings() {
        let (tx, rx) = mpsc::unbounded_channel::<String>();
        let _ = tx.send("INFO [app] listening".to_string());

        let mut app = App::new(
            default_config_for_test(),
            Scheduler::new(SystemClock, 30, 2, 20, 60000),
            Arc::new(Mutex::new(AdaptiveRateController::new(
                28,
                Some(40),
                None,
                None,
                None,
                None,
            ))),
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
            "HEALTHY",
            "Rate: 28 / 30 RPM",
            "concur",
            "queue",
            "Logs",
            "q quit",
            "+/- RPM",
            "P clear cooldown",
            "attempts",
            "peak",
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
            Arc::new(Mutex::new(AdaptiveRateController::new(
                30,
                Some(40),
                None,
                None,
                None,
                None,
            ))),
            Arc::new(Mutex::new(Metrics::new(SystemClock))),
            Arc::new(Mutex::new(RequestHeatmap::new(SystemClock))),
            Instant::now(),
            rx,
        );

        assert!(!app.handle_event(Event::Key(KeyEvent::from(KeyCode::Char('q')))));
        assert!(!app.handle_event(Event::Key(KeyEvent::from(KeyCode::Char('Q')))));
        assert!(!app.handle_event(Event::Key(KeyEvent::from(KeyCode::Esc))));
        assert!(!app.handle_event(Event::Key(KeyEvent {
            code: KeyCode::Char('c'),
            modifiers: KeyModifiers::CONTROL,
            kind: crossterm::event::KeyEventKind::Press,
            state: crossterm::event::KeyEventState::empty(),
        })));
        assert!(app.handle_event(Event::Key(KeyEvent::from(KeyCode::Char('x')))));
    }

    #[test]
    fn theme_respects_no_color() {
        std::env::set_var("NO_COLOR", "1");
        let theme = Theme::resolved();
        assert_eq!(theme.fg, Color::Reset);
        assert_eq!(theme.brand, Color::Reset);
        assert_eq!(theme.success, Color::Reset);
        std::env::remove_var("NO_COLOR");
    }

    #[test]
    fn theme_has_color_by_default() {
        std::env::remove_var("NO_COLOR");
        let theme = Theme::resolved();
        assert_ne!(theme.fg, Color::Reset);
        assert_ne!(theme.brand, Color::Reset);
    }

    #[test]
    fn status_line_expires_after_ttl() {
        let sl = StatusLine {
            text: "test".to_string(),
            shown_at: Instant::now(),
        };
        assert!(sl.fresh(Instant::now()));
        let sl_old = StatusLine {
            text: "old".to_string(),
            shown_at: Instant::now() - Duration::from_secs(10),
        };
        assert!(!sl_old.fresh(Instant::now()));
    }

    // ── Test default constructors (free functions to avoid orphan rules) ──
    #[allow(dead_code)]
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

    #[allow(dead_code)]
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

    #[allow(dead_code)]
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
}
