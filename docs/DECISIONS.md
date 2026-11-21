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

## Error responses are normalized to the OpenAI shape at the boundary

**Decision:** Every error the client receives carries an OpenAI-shaped
`{"error": {"message", "type", "param", "code"}}` JSON body: errors the
proxy generates itself (404s, queue-full 503, scheduler 500) and upstream
errors whose bodies an OpenAI SDK cannot read (plain text, JSON mislabeled
as `text/plain`, RFC 7807 `problem+json`). Success bodies, and upstream
errors already in the right shape, are forwarded byte-for-byte.

**Context:** Real clients going through this proxy surfaced failures as
unparseable or empty messages: NIM serves Go's plain-text `404 page not
found`, serves valid JSON errors with `content-type: text/plain`, and serves
account/model problems as `problem+json` with no `error` object. Requests to
the bare version prefix (`/v1`) were additionally forwarded upstream,
spending a slot and a round trip on a guaranteed 404.

**Alternatives considered:**
- Forward upstream error bodies verbatim: faithful, but leaves SDKs with no
  `error.message` to show the user (the observed failure).
- Allowlist upstream routes: would break the passthrough design as NVIDIA
  adds endpoints; only the version-prefix case is provably never a resource.

**Consequences and trade-offs:**
- The proxy rewrites error bodies; upstream headers (request ids,
  `Retry-After`) are preserved, success responses are never touched.
- Error bodies are buffered rather than streamed; they are small by nature.
- A hypothetical upstream that serves the bare version path would be
  unreachable; none does (verified against NIM).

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
- The proxy buffers request bodies so retry attempts can replay them. Callers
  should only enable retries for operations that are safe to replay; the proxy
  does not independently establish idempotency for POST requests.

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

**Status:** In effect; optional and disabled by default
(`PERSISTENCE_ENABLED=false`).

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

## Terminal presentation: pinned dashboard, explicit modes

**Decision:** On an interactive terminal the default presentation is a pinned
bottom dashboard owned by `dashboard.js`: a startup summary, live counters, and
a 10-second request heatmap shown over a 30-second dashboard window. The most
recent 10 log lines appear above the panel; older lines are discarded.
Non-TTY output falls back to scrolling text (`--text`) or JSON (`--json`);
`--quiet` disables both banner and panel.

**Context:** The previous approach re-rendered the heatmap inside the log
stream with ANSI cursor save/restore (`ESC[s`/`ESC[u`). Interleaving that with
log lines produced duplicated or misplaced redraws, and the startup banner was
printed after the heatmap started, mixing static configuration with live
output. A cursor-position query would require reading the terminal's reply,
which is not portable.

**Consequences and trade-offs:**
- The panel owns its region and redraws in place using relative cursor
  movement and `ESC[2K`, so no cursor-position query is needed.
- Only changed panel lines are repainted; refresh is once per second.
- Dashboard output never appears in JSON mode, keeping logs machine-parseable.
- The heatmap counts upstream dispatches (including retries), not arrivals, so
  queued or abandoned requests do not inflate it; buckets read oldest → newest
  with the newest second bottom-right.

**Status:** In effect.
