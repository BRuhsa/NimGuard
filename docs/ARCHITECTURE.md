# Architecture — nimvidia-limiter

## Overview

`nimvidia-limiter` is a lightweight, local HTTP proxy that sits between coding agents
(and other OpenAI-compatible clients) and the NVIDIA NIM hosted API. Its sole
responsibility is to pace and shape outbound requests so a coding agent can
operate reliably within a limited API request budget (assumed 40 RPM by
default) without exhausting it or triggering unnecessary HTTP 429 throttling.

## Stack

- **Node.js** (>=18) — event-driven, non-blocking I/O; ideal for an I/O-bound
  proxy. Already present on the target developer machine; no new runtime install
  required.
- **Native `http`/`https`** — proxy server and upstream client.
- **Native `fetch`** (undici, Node 18+) — upstream requests with streaming
  response support.
- **Native `node:test` + `node:assert`** — test framework and assertions.
- **No external runtime dependencies** for the initial release. SQLite is used
  only when persistence is explicitly enabled (via the `better-sqlite3`-free
  built-in approach is not available in Node stdlib, so persistence is optional
  and implemented as a JSON state file when enabled).

## Module boundaries

```
config.js       Load + validate configuration from env / .env / config file.
logger.js       Structured JSON logging to stdout; never logs secrets/prompts.
metrics.js      In-process counters/gauges for observability endpoint.
scheduler.js    Central request scheduler: rolling-window rate limiter,
                bounded FIFO queue, concurrency gate.
retry.js        Retry policy, 429 cooldown, bounded exponential backoff + jitter.
adaptive.js     Conservative adaptive rate control (lower after 429, raise
                slowly after success).
upstream.js     HTTP client that forwards requests to NVIDIA NIM.
proxy.js        HTTP server: OpenAI-compatible chat/completions passthrough,
                streaming, status endpoint.
index.js        Entry point: wire modules together, graceful shutdown.
```

## Data flow

1. Client sends an OpenAI-compatible request to `http://127.0.0.1:8765/...`.
2. `proxy.js` validates the request, extracts headers, and hands the upstream
   call to `scheduler.js`.
3. `scheduler.js` checks the concurrency gate (max in-flight). If full, the
   request enters the bounded FIFO queue.
4. The rolling-window rate limiter determines when a dispatch slot is available
   (target RPM). If none, the request waits.
5. When a slot is available, `upstream.js` issues the request to NVIDIA NIM.
6. On HTTP 429, `retry.js` applies a cooldown (from `Retry-After` or bounded
   exponential backoff + jitter) and `adaptive.js` lowers the effective rate.
7. On success, `adaptive.js` may gradually raise the rate back toward the
   target.
8. The response (streaming or non-streaming) is streamed back to the client,
   preserving status codes, headers, and body chunks.
9. `metrics.js` records attempts, completions, failures, 429s, retries, latency.

## Concurrency model

- Single Node process; the event loop handles all I/O concurrently.
- The scheduler is a shared singleton, so all clients through one proxy
  instance share the same rate budget and accounting state.
- Rate limiting and concurrency control are separate concerns: the rate limiter
  governs *how often* requests may dispatch; the concurrency gate governs *how
  many* may be in flight at once.

## Rate limiting algorithm

Rolling fixed window over the last 60 seconds:
- Track dispatch timestamps.
- Target dispatch interval = 60s / target RPM (default 2s for 30 RPM).
- A dispatch is permitted only if the count in the window is below the target
  rate and a concurrency slot is free.
- Otherwise the request waits in the queue until a slot frees up.
- Retries count as upstream attempts and consume rate-budget slots.

## Adaptive control

- Start at configured target RPM.
- Hard ceiling = assumed upstream RPM ceiling (never exceed).
- Repeated 429s reduce the effective rate multiplicatively.
- Sustained successes increase it gradually, bounded by the configured maximum.
- Never guarantees avoidance of provider throttling; it is a best-effort
  conservative policy.

## Observability

- Structured JSON logs (`level`, `msg`, and selected safe fields only).
- `GET /_/status` returns current configuration, rate state, queue depth,
  active requests, counters (attempts, completions, failures, 429s, retries),
  latency, and cooldown status.
- No authorization headers, API keys, or prompt contents are logged by default.

## Security

- API key read from `NIM_API_KEY` environment variable (`.env` supported).
- Binds to `127.0.0.1` by default; explicit opt-in required to listen on a
  network interface.
- `.env` and secrets are gitignored; `.env.example` contains placeholders only.
- Upstream base URL is validated at startup; the proxy only forwards to the
  configured NVIDIA endpoint (not an open proxy).
