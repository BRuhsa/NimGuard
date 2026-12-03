# Changelog

## v1.0.0

### Changed

- Completed full Node.js → Rust migration (Phase 3 cutover): deleted all Node.js
  sources (`src/*.js`, `tests/*.js`, `package.json`, `package-lock.json`,
  `scripts/`), replaced with a pure Rust workspace (`nimguard-core`,
  `nimguard`).
- Terminal dashboard ported from Ink/React to Ratatui + crossterm.
- Release binary: `target/release/nimguard.exe` (Windows) /
  `target/release/nimguard` (Linux/macOS). Version reported as `v1.0.0`.
- All documentation updated for the Rust project (`AGENTS.md`, `README.md`,
  `docs/*.md`).
- 158 tests pass (17 CLI + 130 core + 11 TUI) via `cargo test`.

## Unreleased

### Added
- Health banner (HEALTHY / DEGRADED / UNHEALTHY) on the dashboard and in the plain-text export
- Progress bars for the rolling rate window, in-flight concurrency, and queue depth (green → yellow → red)
- Success rate, p95 latency, and total attempts in Live state and the plain-text export
- Latency sparkline next to average latency
- Request heatmap time axis (−30s … now), color-matched legend, and a true 30-second window
- Recent-requests table (time, method, path, status, latency, retries) with a top-endpoints summary line
- Footer clock and terminal width; pause-aware key hints
- Keyboard controls: pause/resume (`p`), clear logs (`c`), refresh (`r`), help (`h` / `?`)

### Fixed

- Retry interrupted upstream sends and truncated or undecodable response bodies with the existing bounded backoff instead of returning an immediate 502.
- Advertise only `Accept-Encoding: gzip` upstream so client-requested encodings that reqwest cannot decode are not forwarded.
- Log scheduled upstream retries without exposing authorization headers or request bodies.

### Changed

- Migrated the interactive terminal dashboard to an Ink TUI with responsive panels, bounded recent logs, and keyboard exit controls.
- Renamed the project to NimGuard.
- Renamed the default persistence file to `nimguard-state.json`.
- Replaced the package and repository metadata with the NimGuard name.
- Reworked the README and documentation for quicker setup and clearer reference.
