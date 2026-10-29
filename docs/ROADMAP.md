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

## Next milestones

1. Resolve client-disconnect abort handling (investigate Node.js undici
   signal propagation)
2. Add Windows-specific installation instructions (`.bat`/`.ps1` helpers)
3. Add optional persistence with SQLite for rate-accounting durability
4. Add priority scheduling for fairness across multiple clients

## Prioritized future improvements

- Safe request deduplication for identical in-flight requests
- Caching of eligible read-only responses (model list, etc.)
- Multi-key routing for load distribution across API keys
- Web-based monitoring dashboard (optional)
