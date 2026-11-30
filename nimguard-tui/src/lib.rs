//! Ratatui terminal dashboard for NimGuard.
//!
//! Ports `src/dashboard.js` + `src/ink-dashboard.js` (Ink/React) to
//! `ratatui` + `crossterm`, fed by `tracing` via an mpsc log sink and a
//! `tokio::select!` event loop.

pub mod app;
