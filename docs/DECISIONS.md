# Technical decisions

## Stack selection: Node.js (stdlib-only)

**Decision:** Implement `nimvidia-limiter` in Node.js using only the standard library
(`http`, `fetch`, `node:test`, `node:assert`, etc.). No external runtime
dependencies.

**Context:** The repository had no existing conventions. Python, .NET, and Go
were not installed on the target machine; Node.js v26 was already present.
Node.js is event-driven and non-blocking, which is ideal for an I/O-bound API
proxy. Native `fetch` supports streaming responses, which the proxy needs.

**Alternatives considered:**
- Python: not installed; would require a runtime install.
- .NET: not installed; would require a runtime install.
- Go: not installed; would require a runtime install and compilation.
- Nim: repository name suggests it, but no Nim tooling exists and it is not
  verified.

**Consequences and trade-offs:**
- Zero `npm install` required; runs on any machine with Node.js >=18.
- No package manager lockfile to manage.
- Limited to stdlib capabilities (sufficient for an HTTP proxy).

**Status:** In effect.

## Rate limiting algorithm: rolling fixed window + interval pacing

**Decision:** Use a rolling 60-second window tracking dispatch timestamps,
plus a minimum interval between dispatches (60s / target RPM) to smooth bursts.
A concurrency gate limits simultaneous in-flight requests.

**Context:** Need to respect an assumed 40 RPM ceiling with a 30 RPM target,
prevent burst bypass by parallel workers, and keep rate limiting independent of
request completion time.

**Alternatives considered:**
- Token bucket: simpler but less precise for rolling-window rate budgets.
- Leaky bucket: more complex to implement correctly.
- Fixed window aligned to clock: allows burst at window boundaries.

**Consequences and trade-offs:**
- Rolling window prevents boundary bursts but requires timestamp tracking.
- Interval pacing smooths dispatch but adds latency to queued requests.
- Cannot guarantee avoidance of provider throttling (provider may use a
  different window algorithm).

**Status:** In effect.

## Concurrency ceiling separate from rate limiting

**Decision:** Rate limiting governs how often requests may dispatch; the
concurrency gate governs how many may be in flight at once. They are
independently configurable.

**Context:** A coding agent may send many parallel requests; we need to bound
both the rate (RPM) and the simultaneity (in-flight count).

**Consequences and trade-offs:**
- More configuration options, but clearer separation of concerns.
- Queue forms when either the rate budget or concurrency slots are exhausted.

**Status:** In effect.

## HTTP 429 retry: bounded with provider-indicated cooldown

**Decision:** Honor `Retry-After` when provided; otherwise use bounded
exponential backoff with jitter. Max retries is configurable. Non-retryable
client errors (4xx except 408/429) are not retried.

**Context:** Need to recover from provider throttling without retry storms or
indefinite retries.

**Consequences and trade-offs:**
- Bounded retries prevent resource exhaustion during outages.
- Jitter prevents thundering-herd on recovery.
- Non-idempotent requests are not blindly replayed (the proxy buffers the
  request body so retries are safe for idempotent chat/completions calls).

**Status:** In effect.

## State persistence: optional, safe-to-resume only

**Decision:** Persist rate-accounting counters, adaptive state, and dispatch
timestamps to a JSON file. Queued/in-flight requests are NOT persisted.

**Context:** Restarting the service should not immediately erase rate-limit
knowledge, but replaying uncertain requests after a crash is unsafe.

**Consequences and trade-offs:**
- Rate budget continuity across restarts.
- Callers must resubmit in-flight/queued requests after a crash (documented
  limitation).

**Status:** Proposed / not yet enabled by default (`PERSISTENCE_ENABLED=false`).

## Client disconnection handling: best effort

**Decision:** The proxy detects client disconnect and attempts to cancel the
upstream fetch, but Node.js undici abort-signal behavior may not reliably
reject the client's promise in all cases.

**Context:** Coding agents may cancel long-running requests; we should not hang
indefinitely.

**Consequences and trade-offs:**
- Simple implementation; no complex cancellation state machine.
- Known limitation documented in TROUBLESHOOTING.md and AGENTS.md.

**Status:** In effect (known limitation).
