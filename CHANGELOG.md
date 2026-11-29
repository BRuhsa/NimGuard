# Changelog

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
- Global `nimguard` command via the package `bin` entry (install with `npm link`)

### Changed

- Migrated the interactive terminal dashboard to an Ink TUI with responsive panels, bounded recent logs, and keyboard exit controls.
- Renamed the project to NimGuard.
- Renamed the default persistence file to `nimguard-state.json`.
- Replaced the package and repository metadata with the NimGuard name.
- Reworked the README and documentation for quicker setup and clearer reference.
