//! Binary entry point for the Ratatui TUI.
//!
//! Wires together `nimguard-core` components and the TUI event loop.

use nimguard_core::adaptive::AdaptiveRateController;
use nimguard_core::config::{self, Config};
use nimguard_core::heatmap::RequestHeatmap;
use nimguard_core::logger::ChildLogger;
use nimguard_core::metrics::Metrics;
use nimguard_core::proxy::create_proxy;
use nimguard_core::scheduler::{Scheduler, SystemClock};
use nimguard_core::upstream::UpstreamClient;
use nimguard_tui::app::App;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Instant;
use tokio::sync::mpsc;
use tracing_subscriber::{prelude::*, EnvFilter};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // ── Load configuration ──────────────────────────────────────────────
    let env = load_env();
    let config = config::load_config(&env)?;

    // ── Logging / tracing ───────────────────────────────────────────────
    let log_rx = setup_logging(&config)?;

    // ── Core components ─────────────────────────────────────────────────
    let started_at = Instant::now();
    let clock = SystemClock;
    let scheduler = Scheduler::new(
        clock,
        config.target_rpm,
        config.max_in_flight as usize,
        config.max_queued as usize,
        60000,
    );
    let adaptive = Arc::new(Mutex::new(AdaptiveRateController::new(
        config.target_rpm,
        Some(config.assumed_rpm_ceiling),
        None,
        None,
        None,
        None,
    )));
    let metrics = Arc::new(Mutex::new(Metrics::new(clock)));
    let heatmap = Arc::new(Mutex::new(RequestHeatmap::new(clock)));

    let upstream = UpstreamClient::new(
        &config.base_url,
        config.api_key.as_deref().unwrap_or(""),
        config.request_timeout_ms.into(),
    )?;

    let logger = ChildLogger::new(HashMap::new());

    let proxy = create_proxy(
        config.clone(),
        scheduler.clone(),
        {
            let guard = adaptive.lock().unwrap();
            guard.clone()
        },
        upstream,
        {
            let guard = metrics.lock().unwrap();
            guard.clone()
        },
        logger,
    );

    // ── Start proxy server in background ────────────────────────────────
    let addr: SocketAddr = format!("{}:{}", config.listen_host, config.listen_port).parse()?;
    let proxy_task = tokio::spawn(async move {
        if let Err(err) = proxy.serve(addr).await {
            eprintln!("proxy server error: {err}");
        }
    });

    // Give the server a moment to bind.
    tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;

    // ── TUI ─────────────────────────────────────────────────────────────
    let app = App::new(
        config,
        scheduler,
        adaptive,
        metrics,
        heatmap,
        started_at,
        log_rx,
    );

    let stdout = std::io::stdout();
    let backend = ratatui::backend::CrosstermBackend::new(stdout);
    let mut terminal = ratatui::Terminal::new(backend)?;

    app.run(terminal).await?;

    proxy_task.abort();
    Ok(())
}

/// Load `.env` + environment into a `HashMap`.
fn load_env() -> HashMap<String, String> {
    let mut env = HashMap::new();
    for (k, v) in std::env::vars() {
        env.insert(k, v);
    }
    // .env values don't override existing env vars (matches JS load order).
    let _ = nimguard_core::config::load_dot_env(Path::new(".env"), &mut env);
    env
}

/// Set up logging and return an mpsc receiver for log lines.
fn setup_logging(config: &Config) -> Result<mpsc::UnboundedReceiver<String>, Box<dyn std::error::Error>> {
    let (tx, rx) = mpsc::unbounded_channel::<String>();
    let tx_clone = tx.clone();

    // Forward text-mode log lines through the core TEXT_SINK into the TUI.
    nimguard_core::logger::set_text_sink(Some(Box::new(move |line: String| {
        let _ = tx_clone.send(line);
    })));

    // Set up tracing subscriber (goes to stderr so it doesn't disturb the TUI).
    let env_filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("warn"));
    tracing_subscriber::registry()
        .with(tracing_subscriber::fmt::layer().with_writer(std::io::stderr))
        .with(env_filter)
        .init();

    Ok(rx)
}
