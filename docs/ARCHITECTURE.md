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
- **No external runtime dependencies** for the initial release. Optional state
  persistence is implemented as a JSON state file (see `persistence.js`); no
  database or external dependency is required.

## Module boundaries

```
cli.js          Argument parsing, configuration override flags, output-mode
                resolution, and usage text (--help, --version, --dashboard,
                --text, --json, overrides).
terminal.js     Terminal rendering policy: color detection (NO_COLOR /
                FORCE_COLOR / TTY), ANSI styling, alignment, width.
dashboard.js    Pinned bottom dashboard: startup summary, live counters, and
                the request heatmap. Owns its terminal region; log lines are
                written above it through the logger's text sink.
config.js       Load + validate configuration from env / .env / config file.
logger.js       Structured logging to stdout: readable text on a terminal,
                JSON when piped; never logs secrets/prompts.
metrics.js      In-process counters/gauges for observability endpoint.
scheduler.js    Central request scheduler: rolling-window rate limiter,
                bounded FIFO queue, concurrency gate.
retry.js        Retry policy, 429 cooldown, bounded exponential backoff + jitter.
adaptive.js     Conservative adaptive rate control (lower after 429, raise
                slowly after success).
upstream.js     HTTP client that forwards requests to NVIDIA NIM (header
                filtering, path normalization, error normalization).
metrics.js      In-process counters/gauges for the observability endpoint.
persistence.js  Optional state persistence (JSON).
proxy.js        HTTP server — the HTTP surface only: routing (status endpoint,
                local answers including version-only paths such as /v1) and
                hand-off to the request pipeline.
request.js      Per-request pipeline: schedule, buffer body, dispatch with
                retries, normalize error bodies, forward. Owns RequestRun,
                which settles each
                request's slot and metrics exactly once (from a `finally`),
                so attempts = completions + failures + abandoned holds by
                construction.
response.js     Response primitives: JSON replies and upstream streaming.
index.js        Entry point: wire modules together, graceful shutdown.
```

## Data flow

1. Client sends an OpenAI-compatible request to `http://127.0.0.1:8765/...`.
2. `proxy.js` routes the request (status endpoint; local answers for browser
   noise, malformed URLs, and paths that address only the version prefix such
   as `/v1`) and hands API requests to `request.js`, which schedules the
   dispatch via `scheduler.js` and buffers the body for retries.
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
   preserving status codes, headers, and body chunks. Error responses are
   first normalized to an OpenAI-shaped `{"error": {...}}` JSON body when
   upstream returns one clients cannot parse — plain text, mislabeled JSON,
   or RFC 7807 `problem+json` (all observed from NIM). Success bodies are
   never touched.
9. `metrics.js` records attempts, completions, failures, 429s, retries, latency.

## Concurrency model

- Single Node process; the event loop handles all I/O concurrently.
- The scheduler is a shared singleton, so all clients through one proxy
  instance share the same rate budget and accounting state.
- Rate limiting and concurrency control are separate concerns: the rate limiter
  governs *how often* requests may dispatch; the concurrency gate governs *how
  many* may be in flight at once.
- A queued request carries a client-disconnect signal: when its client goes
  away, the entry is removed immediately, so it neither holds a queue slot (or
  live requests would be rejected with 503) nor consumes a dispatch tick.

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
- Hard ceiling = effective ceiling = `ASSUMED_RPM_CEILING * (1 - SAFETY_MARGIN)`
  (never exceed; with the defaults 40 * 0.75 = 30 RPM).
- Repeated 429s reduce the effective rate multiplicatively.
- Sustained successes increase it gradually, bounded by the configured maximum.
- Never guarantees avoidance of provider throttling; it is a best-effort
  conservative policy.

## State persistence

Persistence is optional (`PERSISTENCE_ENABLED=true`) and writes a JSON state
file (default `./nimvidia-limiter-state.json`) atomically on graceful
shutdown (SIGINT/SIGTERM). Only safe-to-resume information is persisted:

- **Metrics counters** (attempts, completions, failures, 429s, retries, queue
  rejections, abandoned) and recent latency samples.
- **Adaptive controller state** (effective RPM, min/max, consecutive
  successes/throttles).
- **Dispatch timestamps** for the rolling-window rate limiter, so rate-budget
  continuity survives a restart. Stale timestamps are evicted on first use,
  so a long outage degrades gracefully to a fresh window.

What is deliberately **not** persisted: queued and in-flight requests. After a
crash it is uncertain whether the upstream completed them, so they must not be
blindly replayed; callers resubmit them. The adaptive cooldown is also not
persisted — the scheduler starts each run with no active cooldown.

On startup (persistence enabled), the persisted adaptive rate is applied to
the scheduler via `adaptive.applyTo(scheduler)`, and dispatch timestamps are
restored. Corrupt or version-mismatched state files are logged as warnings and
ignored; the proxy starts with fresh state.

## Observability

- Structured JSON logs (`level`, `msg`, and selected safe fields only), or
  the same records as readable text lines on an interactive terminal
  (`LOG_FORMAT`, `--dashboard`/`--text`/`--json`).
- `GET /_/status` returns current configuration, rate state, queue depth,
  active requests, counters (attempts, completions, failures, abandoned, 429s,
  retries, queue rejections), latency, and cooldown status. Every attempted
  request is accounted for exactly once: attempts = completions + failures +
  abandoned.

- **Pinned dashboard** — the default presentation on an interactive TTY.
  `dashboard.js` owns a fixed region at the bottom of the terminal and redraws
  it once per second: the endpoint/status URLs, rate/concurrency settings, live
  counters (in-flight, queued, 429s, retries, average latency, cooldown,
  uptime), and a 10-second requests-per-second heatmap shown over a
  30-second dashboard window. The most recent 10 log lines appear above the
  panel; older lines are discarded. The panel is erased on shutdown. Redraws
  use relative cursor movement (`ESC[{n}A`) and erase-to-end-of-screen
  (`ESC[J`) so no cursor-position query (and no terminal reply) is required.

- **Request heatmap** — `heatmap.js` keeps a 10-bucket ring buffer indexed by
  Unix second (10-second recording window). Buckets are rendered oldest →
  newest, left-to-right then top-to-bottom, so the newest second is the
  bottom-right cell. The dashboard shows a 30-second window, padding the
  oldest side with idle cells. Four intensity levels with distinct colors
  (dim gray → green → yellow → red); colors are omitted when color is
  disabled. The grid width follows the terminal (more columns on wide
  terminals), padding the oldest side with idle cells or dropping the oldest
  buckets when the grid size and window differ. `request.js` records a count
  for each upstream dispatch attempt, including retries — not at arrival — so
  queued or abandoned requests that never leave the proxy do not inflate the
  graph. The heatmap is suppressed when output is piped or in JSON mode so
  logs stay machine-parseable.

  Status response schema:

  ```json
  {
    "ok": true,
    "config": {
      "assumedRpmCeiling": 40,
      "safetyMargin": 0.25,
      "effectiveRpmCeiling": 30,
      "targetRpm": 30,
      "maxInFlight": 2,
      "maxQueued": 20,
      "maxRetries": 3,
      "listenHost": "127.0.0.1",
      "listenPort": 8765
    },
    "scheduler": {
      "targetRpm": 30,
      "targetIntervalMs": 2000,
      "maxInFlight": 2,
      "maxQueued": 20,
      "inFlight": 0,
      "queueDepth": 0,
      "availableRateSlots": 30,
      "cooldownRemainingMs": 0,
      "inCooldown": false,
      "windowMs": 60000,
      "stats": {
        "dispatched": 0, "dequeued": 0, "rejected": 0,
        "completed": 0, "failed": 0, "cooldowns": 0, "cancelled": 0
      }
    },
    "adaptive": {
      "effectiveRpm": 30,
      "maxRpm": 40,
      "minRpm": 1,
      "consecutiveSuccesses": 0,
      "consecutiveThrottles": 0,
      "lastChangeReason": "initialized"
    },
    "metrics": {
      "attempts": 0,
      "completions": 0,
      "failures": 0,
      "status429": 0,
      "retries": 0,
      "queueRejections": 0,
      "abandoned": 0,
      "averageLatencyMs": 0,
      "recentLatencyMs": [],
      "uptimeMs": 0
    }
  }
  ```

- No authorization headers, API keys, or prompt contents are logged by default.

## Security

- API key read from `NIM_API_KEY` environment variable (`.env` supported).
- Binds to `127.0.0.1` by default. Binding to any external interface
  (e.g. `0.0.0.0`, `::`, or a LAN IP) logs a startup warning and requires an
  explicit `ALLOW_NETWORK_BIND=true` opt-in: the proxy injects
  `NIM_API_KEY` into every upstream request, so exposing it remotely is a
  credential-exposure risk.
- `.env` and secrets are gitignored; `.env.example` contains placeholders only.
- Upstream base URL is validated at startup (no embedded credentials or query
  strings); the proxy only forwards to the configured NVIDIA endpoint (not an
  open proxy).
- Authorization headers, API keys, and prompt contents are never logged.
