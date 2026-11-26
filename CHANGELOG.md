# Changelog

## Unreleased

### Added
- Health banner (HEALTHY / DEGRADED / UNHEALTHY) on the dashboard and in the plain-text export
- Latency sparkline next to average latency
- Request heatmap time axis (−30s … now)
- Recent-requests table (time, method, path, status, latency, retries)
- Keyboard controls: pause/resume (`p`), clear logs (`c`), refresh (`r`), help (`h` / `?`)

### Changed

- Migrated the interactive terminal dashboard to an Ink TUI with responsive panels, bounded recent logs, and keyboard exit controls.
- Renamed the project to NimGuard.
- Renamed the default persistence file to `nimguard-state.json`.
- Replaced the package and repository metadata with the NimGuard name.
- Reworked the README and documentation for quicker setup and clearer reference.
