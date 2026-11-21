# Roadmap

## Current state (MVP)

- Local OpenAI-compatible API proxy for NVIDIA NIM
- Rolling-window rate limiter with configurable target RPM
- Bounded concurrency gate and FIFO queue
- HTTP 429 handling with Retry-After and bounded exponential backoff + jitter
- Bounded retry count; non-retryable errors not retried
- Adaptive rate control (lower on 429, raise slowly on success)
- `GET /_/status` observability endpoint
- Structured JSON logging (no secrets/prompts)
- Graceful shutdown; optional state persistence
- `.env.example` and configuration validation at startup
- Mock-based test suite (scheduler, retry, adaptive, proxy)

## Known gaps

- Client disconnection before proxy responds may not reliably abort the
  in-flight fetch (Node.js undici abort-signal behavior)
- Multi-key and distributed coordination
- Request deduplication
- Response caching of eligible read-only requests
- Priority scheduling and fairness
- Multiple provider endpoints and model fallback
- Web-based monitoring dashboard

## Implemented since MVP

- Strict configuration validation (rejects trailing junk in integers/floats,
  invalid `LOG_LEVEL`, non-boolean `PERSISTENCE_ENABLED`, and base URLs with
  embedded credentials or query strings).
- Request-body size limit (`MAX_REQUEST_BODY_BYTES`, HTTP 413 on oversized
  bodies, partial/disconnected reads handled).
- Monotonic cooldowns: successive 429s extend rather than replace an existing
  provider cooldown.
- Persistence restoration: the restored adaptive rate is applied to the
  scheduler and dispatch timestamps are restored for rolling-window continuity
  across restarts (persistence is a JSON state file, not SQLite).
- Secure network exposure: binding to an external interface (`0.0.0.0`, `::`,
  or a LAN IP) logs a warning and requires `ALLOW_NETWORK_BIND=true`.
- Terminal observability: a pinned bottom dashboard (`--dashboard`, the TTY
  default) with live counters and a width-aware 10-second request heatmap
  shown over a 30-second dashboard window,
  plus explicit `--text` and `--json` modes; `--quiet` disables the banner and
  dashboard.

## Next milestones

1. Resolve client-disconnect abort handling (investigate Node.js undici
   signal propagation)
2. Add Windows-specific installation instructions (`.bat`/`.ps1` helpers)
3. Add priority scheduling for fairness across multiple clients

## Prioritized future improvements

- Safe request deduplication for identical in-flight requests
- Caching of eligible read-only responses (model list, etc.)
- Multi-key routing for load distribution across API keys
- Web-based monitoring dashboard (optional)
