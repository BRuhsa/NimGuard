//! `nimguard` binary entry point.
//!
//! Parses arguments, resolves the presentation mode, loads configuration,
//! builds all core components, starts the HTTP proxy server, and (when in
//! dashboard mode) runs the Ratatui TUI. Handles graceful shutdown on
//! SIGINT/SIGTERM.

use std::collections::HashMap;
use std::io::IsTerminal;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crossterm::execute;
use crossterm::terminal::{
    disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen,
};
use nimguard_core::adaptive::AdaptiveRateController;
use nimguard_core::config::{load_config, load_dot_env, Config};
use nimguard_core::heatmap::RequestHeatmap;
use nimguard_core::logger::ChildLogger;
use nimguard_core::metrics::Metrics;
use nimguard_core::proxy::create_proxy;
use nimguard_core::scheduler::{Scheduler, SystemClock};
use nimguard_core::terminal::color_enabled;
use nimguard_core::upstream::UpstreamClient;
use tokio::sync::mpsc;
use tracing_subscriber::{prelude::*, EnvFilter};

mod app;
mod graphs;
mod parse_args;
mod theme;
mod widgets;
use crate::app::App;
use crate::parse_args::{resolve_mode, usage, Mode, ParseArgsOpts};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let opts = parse_args::parse_args(&args);

    if opts.help {
        println!("{}", usage(color_enabled(std::io::stdout().is_terminal())));
        return;
    }

    if opts.version {
        println!("{}", ParseArgsOpts::read_version());
        return;
    }

    if !opts.errors.is_empty() {
        eprintln!("{}", opts.errors.join("\n"));
        std::process::exit(2);
    }

    if opts.unknown.iter().any(|a| a.starts_with('-')) {
        for arg in &opts.unknown {
            if arg.starts_with('-') {
                let suggestion = parse_args::nearest_flag(arg);
                let suffix = suggestion
                    .map(|s| format!(" ΓÇö did you mean `{s}`?"))
                    .unwrap_or_default();
                eprintln!("error: unknown option `{arg}`{suffix}");
            }
        }
        eprintln!("hint: run `nimguard --help` to see the available options.");
        std::process::exit(2);
    }

    let tty = std::io::stdout().is_terminal();
    let env_format = std::env::var("LOG_FORMAT").unwrap_or_default();
    let mode = resolve_mode(&opts, tty, &env_format);

    // ΓöÇΓöÇ Load .env + apply CLI overrides ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
    let mut env = HashMap::new();
    for (k, v) in std::env::vars() {
        env.insert(k, v);
    }
    let env_file = opts.env_file.as_deref().unwrap_or(".env");
    let _ = load_dot_env(std::path::Path::new(env_file), &mut env);
    for (key, value) in &opts.overrides {
        env.insert(key.clone(), value.clone());
    }

    // ΓöÇΓöÇ Load and validate configuration ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
    let config = match load_config(&env) {
        Ok(c) => c,
        Err(err) => {
            eprintln!("\nerror: {err}\n");
            eprintln!(
                "hint: copy .env.example to .env, set NIM_API_KEY, then run `nimguard` again."
            );
            eprintln!("hint: `nimguard --help` lists every setting and override flag.\n");
            std::process::exit(1);
        }
    };

    // Surface config warnings before the first request.
    for warning in &config.warnings {
        eprintln!("warning: {warning}");
    }

    // ΓöÇΓöÇ Network-bind guard ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
    let is_external = config.listen_host == "0.0.0.0"
        || config.listen_host == "::"
        || config.listen_host.is_empty();
    if is_external && std::env::var("ALLOW_NETWORK_BIND").as_deref() != Ok("true") {
        eprintln!(
            "error: refusing to bind to external interface {}: the proxy injects NIM_API_KEY into every upstream request and must not be exposed remotely. Set ALLOW_NETWORK_BIND=true to explicitly opt in.",
            config.listen_host
        );
        std::process::exit(1);
    }

    // ΓöÇΓöÇ Logging / tracing ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
    let log_rx = setup_logging(&config, mode == Mode::Json);

    // ΓöÇΓöÇ Build components ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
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

    let upstream = match UpstreamClient::new(
        &config.base_url,
        config.api_key.as_deref().unwrap_or(""),
        config.request_timeout_ms.into(),
    ) {
        Ok(u) => u,
        Err(err) => {
            eprintln!("error: failed to create upstream client: {err}");
            std::process::exit(1);
        }
    };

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

    // ΓöÇΓöÇ Runtime ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to create tokio runtime");

    rt.block_on(async move {
        if let Err(err) = run_proxy(
            config.clone(),
            scheduler,
            adaptive,
            metrics,
            heatmap,
            proxy,
            started_at,
            mode,
            log_rx,
        )
        .await
        {
            eprintln!("fatal: {err}");
            std::process::exit(1);
        }
    });
}

fn setup_logging(_config: &Config, _json: bool) -> mpsc::UnboundedReceiver<String> {
    let (tx, rx) = mpsc::unbounded_channel::<String>();
    let tx_clone = tx.clone();

    nimguard_core::logger::set_text_sink(Some(Box::new(move |line: String| {
        let _ = tx_clone.send(line);
    })));

    let env_filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("warn"));
    let fmt_layer = tracing_subscriber::fmt::layer().with_writer(std::io::stderr);
    tracing_subscriber::registry()
        .with(fmt_layer)
        .with(env_filter)
        .init();

    rx
}

async fn run_proxy(
    config: Config,
    scheduler: Scheduler,
    adaptive: Arc<Mutex<AdaptiveRateController>>,
    metrics: Arc<Mutex<Metrics<SystemClock>>>,
    heatmap: Arc<Mutex<RequestHeatmap<SystemClock>>>,
    proxy: nimguard_core::proxy::Proxy,
    started_at: Instant,
    mode: Mode,
    log_rx: mpsc::UnboundedReceiver<String>,
) -> Result<(), Box<dyn std::error::Error>> {
    let addr: SocketAddr = format!("{}:{}", config.listen_host, config.listen_port).parse()?;

    // Start the proxy server.
    let proxy_task = tokio::spawn(async move {
        if let Err(err) = proxy.serve(addr).await {
            tracing::error!(%err, "proxy server stopped");
        }
    });

    // Give the server a moment to bind.
    tokio::time::sleep(Duration::from_millis(100)).await;

    let listen_port = config.listen_port;
    let target_rpm = config.target_rpm;
    let assumed_ceiling = config.assumed_rpm_ceiling;

    tracing::info!(
        listen = %addr,
        upstream = %config.base_url,
        target_rpm,
        assumed_ceiling,
        "proxy listening"
    );

    // ΓöÇΓöÇ Dashboard / TUI mode ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
    if matches!(mode, Mode::Dashboard) {
        let app = App::new(
            config, scheduler, adaptive, metrics, heatmap, started_at, log_rx,
        );

        let stdout = std::io::stdout();
        let backend = ratatui::backend::CrosstermBackend::new(stdout);
        let terminal = ratatui::Terminal::new(backend)?;

        enable_raw_mode()?;
        let mut stdout = std::io::stdout();
        execute!(stdout, EnterAlternateScreen)?;

        let app_result = app.run(terminal).await;

        disable_raw_mode()?;
        execute!(stdout, LeaveAlternateScreen)?;

        proxy_task.abort();
        app_result?;
    } else {
        // Text or JSON mode: print startup banner once listening.
        if !matches!(mode, Mode::Json) {
            let wildcard = config.listen_host == "0.0.0.0" || config.listen_host == "::";
            let host = if wildcard {
                "127.0.0.1"
            } else {
                &config.listen_host
            };
            let origin = format!("http://{host}:{listen_port}");
            println!("");
            println!(
                "NimGuard v{}  rate-limit proxy for NVIDIA NIM",
                env!("CARGO_PKG_VERSION")
            );
            println!("");
            println!("  Endpoint     {origin}/v1");
            println!("  Status       {origin}/_/status");
            println!("  Upstream     {}", config.base_url);
            println!(
                "  Rate budget  {target_rpm} RPM target / {assumed_ceiling} effective ceiling"
            );
            println!(
                "  Concurrency  {} in flight ┬╖ queue {}",
                config.max_in_flight, config.max_queued
            );
            println!("  API key      configured (injected upstream; never logged)");
            println!(
                "  Persistence  {}",
                if config.persistence_enabled {
                    &config.persistence_path
                } else {
                    "disabled"
                }
            );
            println!("");
            println!("  Point your client at {origin}/v1 with any non-empty API key placeholder.");
            println!("  Press Ctrl+C to stop.");
            println!("");
        }

        // Wait for shutdown signal.
        tokio::signal::ctrl_c().await?;
        proxy_task.abort();
    }

    Ok(())
}
