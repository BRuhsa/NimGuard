# Agent instructions

NimGuard v1.0.0 — a local API proxy for NVIDIA NIM, rewritten in Rust. It paces
outbound requests and shares one scheduler across all clients in a process.
Rust 1.70+ (edition 2021) is required. The proxy core uses only the Rust
standard library plus `tokio`, `reqwest`, `serde`, `tracing`, `thiserror`,
`anyhow`, `dotenvy`, `http`, and `hyper`; the terminal dashboard uses
`ratatui` and `crossterm`.

## Project architecture and important directories

- `nimguard-core/` — library crate: `src/lib.rs` (module declarations),
  `config.rs` (.env loading + strict validation), `logger.rs` (text/JSON
  structured logging), `terminal.rs` (color policy, ANSI styling),
  `scheduler.rs` (rolling window + concurrency + FIFO queue + cooldown),
  `adaptive.rs` (AIMD rate control), `retry.rs` (retry policy + backoff+jitter),
  `metrics.rs` (counters, latency, recent-request log), `heatmap.rs`
  (30s per-second ring buffer), `upstream.rs` (HTTP transport, header
  filtering, key injection), `response.rs` (error envelopes, JSON builder),
  `request.rs` (RequestRun pipeline, exactly-once settle), `proxy.rs`
  (hyper HTTP listener + routing), `persistence.rs` (atomic versioned JSON
  state)
- `nimguard-cli/` — binary crate: `src/main.rs` (entry point, proxy + TUI
  startup, graceful shutdown), `src/parse_args.rs` (flag parsing, --help,
  nearest-flag suggestions)
- `nimguard-tui/` — Ratatui terminal dashboard: `src/main.rs`, `src/lib.rs`,
  `src/app.rs` (app state, tokio::select! event loop, all widgets)
- `docs/` — architecture, decisions, roadmap, troubleshooting
- Root: `Cargo.toml`, `.env.example`, `.gitignore`, `.editorconfig`,
  `.gitattributes`, `LICENSE`, `README.md`, `CHANGELOG.md`,
  `MIGRATION_PLAN.md`
- `node-legacy/` — original Node.js sources (deleted after Phase 3 cutover)

## Setup and execution commands

- `cargo build` — build the workspace (debug)
- `cargo build --release` — build the `nimguard-cli` release binary
- `target/release/nimguard-cli.exe` — start the proxy (requires `.env` with
  `NIM_API_KEY`) (Windows); `./target/release/nimguard-cli` (Linux/macOS)
- `target/release/nimguard-cli.exe --help` — print CLI usage and every
  setting (works without `.env`)
- `target/release/nimguard-cli.exe --json` — force JSON logs (default when
  output is piped; an interactive terminal gets readable text plus a
  startup dashboard)
- `cargo test` — run the mock-based test suite
- `cargo build` doubles as syntax/lint check (`cargo` compiles all `.rs` files)

Run `cargo build --release` once. Copy `.env.example` to `.env` and set
`NIM_API_KEY` before starting.

## Formatting, linting, testing, and validation requirements

- Build: `cargo build` (compiles all crates; warnings are pre-existing/minor)
- Release: `cargo build --release`
- Tests: `cargo test` (mock-based, no real NVIDIA credentials needed)
- All source files must compile under `cargo build`
- Tests use `node:test`-equivalent Rust `#[test]` functions; mock upstream
  server simulates NVIDIA NIM

## Code style and naming conventions

- 2-space indentation, UTF-8, LF line endings, final newline
- `.editorconfig` governs formatting
- All modules are Rust ESM-equivalent (`edition = "2021"`)
- CamelCase for types, camelCase for functions/variables, UPPER_CASE for
  config env var names
- Serde `rename_all = "camelCase"` on all observability snapshot structs
  so `GET /_/status` JSON matches the Node.js reference byte-for-byte

## Architectural constraints

- Rate limiting and concurrency control are separate concerns
- Scheduler is a singleton shared by all clients through one proxy instance
- API key is injected by the proxy; client authorization headers are replaced
- Secrets and prompts are never logged
- Binds to localhost by default; explicit opt-in for network exposure

## Dependency management rules

- The proxy core uses only the Rust standard library plus `tokio`, `reqwest`,
  `serde`, `serde_json`, `tracing`, `thiserror`, `anyhow`, `dotenvy`,
  `http`, `hyper`
- The terminal dashboard uses `ratatui` and `crossterm`, pinned in
  `Cargo.toml`/`Cargo.lock`
- Do not add dependencies just to satisfy a checklist

## Security and secret-handling rules

- Never commit real API keys; `.env` is gitignored
- `.env.example` contains placeholders only
- `NIM_API_KEY` read from environment; never hardcoded
- Authorization headers and prompt contents are never logged
- Proxy binds to `127.0.0.1` by default

## How to handle failed tests and uncertain requirements

- Never hide, delete, or weaken a failing test merely to make validation pass
- Explain test failures that existed before your changes
- Mark unknown information as unresolved rather than fabricating it
- Client-disconnect handling is best effort: the proxy releases its scheduler
  slot and cancels the upstream body, but tokio abort propagation is not
  guaranteed. Document any remaining abort-signal gaps rather than
  fabricating a fix
- Pre-existing `terminal::tests` failures (`color_enabled_force_color_forces_on`,
  `color_enabled_force_color_zero_is_off`) are unrelated to migration work;
  they are env-var isolation issues in parallel test execution

## Documentation update expectations

- Update documentation when commands, architecture, setup, configuration, or
  behavior changes
- Keep this file short; put detailed reference material in `docs/`

## What to avoid changing

- `LICENSE` — do not modify; it is the full GNU GPL v3 text
- Do not reset, clean, stash, checkout over, or discard user changes
- Do not create commits, push, publish, or change remotes unless explicitly
  requested
