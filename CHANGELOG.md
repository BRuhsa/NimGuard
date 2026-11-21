# Changelog

All notable changes to this repository are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this
project adheres to Semantic Versioning where applicable.

## [Unreleased]

### Added

- nimvidia-limiter MVP: rate-limit-aware local API proxy for NVIDIA NIM
  - `src/config.js` — configuration loading and validation
  - `src/logger.js` — structured JSON logging (no secrets/prompts)
  - `src/scheduler.js` — rolling-window rate limiter, concurrency gate,
    bounded FIFO queue, drain timer
  - `src/retry.js` — retry policy, 429 cooldown, bounded backoff + jitter
  - `src/adaptive.js` — conservative adaptive rate control
  - `src/upstream.js` — upstream API client with streaming support
  - `src/metrics.js` — in-process metrics collector
  - `src/persistence.js` — optional state persistence (JSON)
  - `src/heatmap.js` — 10-second requests-per-second ring buffer and ANSI
    block heatmap (dashboard shows a 30-second window)
  - `src/dashboard.js` — pinned bottom dashboard: startup summary, live
    counters, and the request heatmap
  - `src/proxy.js` — OpenAI-compatible HTTP proxy server with streaming
  - `src/index.js` — application entry point with graceful shutdown
  - `src/cli.js` — command-line interface: `--help`, `--version`,
    `--dashboard`/`--text`/`--json`, usage text covering every setting
- `tests/mock-upstream.js` — mock upstream server for testing
- `tests/scheduler.test.js` — scheduler unit tests (7 tests)
- `scripts/check-syntax.js` — cross-platform syntax check used by
  `npm run lint`
- `tests/retry.test.js` — retry unit tests (11 tests)
- `tests/adaptive.test.js` — adaptive rate control unit tests (8 tests)
- `tests/proxy.test.js` — proxy integration tests (21 tests)
- `tests/cli.test.js` — CLI parsing and log rendering tests (9 tests)
- `tests/config.test.js` — configuration validation tests (6 tests)
- `metrics.abandoned` counter (on `GET /_/status`) for requests the client
  walked away from after being attempted, and `scheduler.stats.cancelled` for
  requests dropped while still queued
- `src/request.js` — per-request pipeline built around `RequestRun`, the
  request's lifecycle object: it owns the concurrency slot, the metrics
  outcome, and the disconnect watcher, and settles each exactly once, so
  `attempts = completions + failures + abandoned` holds by construction and
  the slot is released in exactly one place (a `finally`), including when the
  pipeline throws
- `src/response.js` — response primitives (JSON replies, upstream streaming),
  shared by the routes and the pipeline
- `tests/upstream.test.js` — upstream client tests (2 tests)
- `tests/heatmap.test.js` — request heatmap bucket, ordering, and rendering
  tests
- `tests/dashboard.test.js` — dashboard panel contents, width fitting, and
  erase/redraw sequencing tests
- `docs/ARCHITECTURE.md` — system architecture
- `docs/DECISIONS.md` — technical decisions
- `docs/ROADMAP.md` — planned improvements
- `docs/TROUBLESHOOTING.md` — common issues and fixes
- `.env.example` — sanitized environment configuration template
- `package.json` — Node.js project manifest (stdlib-only)
- Startup validation of `NIM_API_KEY` shape in `src/config.js`: a leading
  `Bearer ` prefix, embedded whitespace/control characters, or a URL now fail
  configuration with an actionable message — the three paste mistakes that
  previously reached NVIDIA's gateway as a malformed bearer token and came
  back as `Invalid unsecured/JWS/JWE header: Invalid JSON object`
  (double-`Bearer` injection, a broken token value, or the proxy URL in the
  key field). Suspicious-but-legal shapes — anything not `nvapi-`-prefixed,
  or JWT-shaped — are returned as `config.warnings` and logged as
  `config_warning` at startup by `src/index.js` without failing
- `tests/config.test.js` — key-shape validation and warning tests;
  `tests/scheduler.test.js` — `consumeRateToken`/`msUntilNextSlot` tests;
  `tests/proxy.test.js` — gateway-contract test (exactly one well-formed
  `Bearer <proxy key>` upstream with all other client headers and the payload
  intact), retry-budget accounting test, and a >40 RPM burst test asserting
  no rolling window ever exceeds its dispatch budget (suite total: 78, all
  passing)
- Command-line configuration overrides: `-p`/`--port`, `--host`, `--base-url`,
  `--target-rpm`, `--rpm-ceiling`, `--safety-margin`, `--max-in-flight`,
  `--max-queued`, `--max-retries`, `--request-timeout`, `--log-level`,
  `--persistence <path>`/`--no-persistence`, `--env-file <path>`, and
  `-q`/`--quiet`. Flags accept `--flag value` and `--flag=value`, win over
  `.env` and the environment, and are validated with a message naming the flag
- `src/terminal.js` — shared terminal rendering policy: color detection
  (`NO_COLOR`/`FORCE_COLOR`/TTY), ANSI styling, alignment, and width
- `tests/terminal.test.js` — color-policy and styling tests

### Changed

- Output modes: an interactive terminal now defaults to a pinned bottom
  dashboard (`--dashboard`) instead of a scrolling banner, with `--text` for
  scrolling lines and `--json` for machine output. `--quiet` now means "no
  startup banner and no dashboard" rather than "hide only the banner". Mode
  precedence is `--json`/`--text`, then `--quiet`, then `--dashboard`, then
  `LOG_FORMAT`, then the TTY default; `--dashboard` degrades to scrolling text
  when stdout is not a TTY

- CLI presentation: `--help` is regrouped into Flags / Configuration overrides
  / Environment / Examples with aligned columns; the startup banner is aligned
  and colorized; log lines colorize on a terminal via `src/terminal.js` (plain
  output stays byte-identical); unknown flags get a "did you mean" suggestion
  and non-flag arguments are reported as unexpected. `-h`, `-V`, `--json`,
  `--text`, and the existing `.env` behavior are unchanged

- Error responses are shaped for OpenAI clients, after real clients were
  observed failing on them:
  - Paths that address only the version prefix (`/v1`, `/v1/`) are answered
    locally with an OpenAI-shaped JSON 404 and logged as `local_not_found`,
    instead of spending a dispatch slot, a rate-budget token, and a round trip
    on a guaranteed upstream 404 (observed as `upstream_error path=/v1`
    returning Go's plain-text `404 page not found`).
  - Upstream error bodies are normalized in the pipeline: plain-text bodies
    are wrapped in an `{"error": {...}}` envelope, JSON mislabeled as
    `text/plain` gets its content-type corrected, and RFC 7807
    `problem+json` errors are re-wrapped with an `error.message` extracted
    from `detail`/`title` (all three shapes observed from NIM). Success
    bodies stream through untouched, and header-only responses (the bodyless
    405) keep their exact original shape.
  - Local error bodies (404s, queue-full 503, scheduler 500) use the same
    OpenAI-shaped envelope instead of a bare string under `error`.
  - `stripBasePath()` extracted in `src/upstream.js`, so routing and
    upstream path joining share one definition of a path's resource part.
  - 4 new test cases cover the shapes above (suite total: 66, all passing).
- The request handler was rebuilt around a single lifecycle object instead of
  a 457-line procedure where every early return remembered to release the
  slot and record metrics by hand (the source of the `attempts` drift).
  `proxy.js` is now the HTTP surface only — routing and the status endpoint —
  with the pipeline in `request.js` and response primitives in
  `response.js`. All observable behavior is unchanged: same status codes,
  headers, log events, and metrics semantics
- `README.md` — replaced bootstrap placeholder with full project
  documentation (features, setup, configuration, usage, limitations)
- `AGENTS.md` — replaced bootstrap skeleton with verified agent instructions
- Logging: on an interactive terminal the proxy prints readable log lines; when
  output is piped or redirected it still emits one JSON object per line. Force
  either form with `--text`/`--json` or `LOG_FORMAT=text|json` (the interactive
  default is now the pinned dashboard; see the output-mode entry above)
- `src/index.js` reports startup failures as plain stderr messages with exit
  status 1 (unknown option, invalid configuration, busy port) and reads its
  version from `package.json` instead of a hardcoded string
- `SAFETY_MARGIN` is now applied: the effective dispatch ceiling is
  `ASSUMED_RPM_CEILING * (1 - SAFETY_MARGIN)` (30 RPM with the defaults), the
  adaptive controller may not raise the rate above it, and a `TARGET_RPM`
  above it fails validation with an actionable message. The margin and
  effective ceiling are exposed on `GET /_/status` and in the startup banner
- `.gitignore` — added Node.js, state, and secret file rules
- `docs/DECISIONS.md` — expanded with stack selection and key technical
  decisions

### Fixed

- `npm run lint` now actually checks every file: the old script passed a glob
  and multiple paths to `node --check`, which accepts one file and is not
  expanded by cmd.exe on Windows. `scripts/check-syntax.js` walks the source
  directories, checks each `.js` file, and exits non-zero on failure
- Scheduler: a request queued while nothing is in flight (cooldown or interval
  pacing) is now dispatched, because enqueueing schedules a drain; previously
  it could wait forever
- Scheduler: queued requests are no longer starved by later arrivals, and the
  drain timer no longer re-arms at zero delay and spins the event loop while
  only the concurrency ceiling blocks dispatch. Pacing timers are `unref`ed so
  they cannot keep the process alive
- Scheduler: `stats.dequeued` now counts actual dequeue dispatches (it was
  incremented on enqueue), and `inCooldown` is exposed
- Proxy: a client disconnect no longer leaks its concurrency slot; previously
  the response writer could wait for a `drain` event on a socket that was
  already closed, holding the slot forever
- Proxy: retries no longer cancel the upstream body before deciding to retry,
  so the final 429/5xx response body is forwarded intact once retries are
  exhausted
- Proxy: queue-full `503` no longer throws `ERR_HTTP_HEADERS_SENT` by setting
  `Retry-After` after the response was already written
- Proxy: adaptive rate changes are applied to the scheduler, so 429 backoff
  actually lowers the dispatch rate instead of only updating counters
- Tests: scheduler tests awaited queued acquisitions against a frozen fake
  clock, which deadlocked and made `npm test` hang instead of finishing
- Upstream: `GET`/`HEAD` requests no longer fail with `502` — an empty request
  body was always attached, and Node's fetch rejects a body on those methods.
  This broke model listing (`GET /models`) for OpenAI-compatible clients such
  as OpenCode
- Upstream: the API version prefix is no longer duplicated when a client's
  base URL already ends in `/v1` (previously `/v1/chat/completions` became
  `/v1/v1/chat/completions` upstream, so every request 404'd)
- Upstream: responses are forwarded without the upstream `content-encoding`
  and `content-length` headers. fetch has already decoded the body, so passing
  them on made clients try to decompress plain JSON or truncate it
- Proxy: upstream connection failures return a JSON `502` error body instead
  of an empty response
- Retry: `BASE_BACKOFF_MS` and `MAX_BACKOFF_MS` are now honored; the retry
  policy previously used hardcoded 1000/30000 ms values and ignored `.env`
- Persistence: restoring saved metrics no longer overwrites `Metrics` methods
  (`Object.assign` of a snapshot copied `averageLatencyMs`/`uptimeMs` numbers
  over the functions, breaking `GET /_/status` after a restore)
- Logging: `LOG_LEVEL` is resolved at log time, so the value in `.env` is
  honored (it was read at import, before `.env` was loaded)

- Logging: an `Error` passed as a log field is no longer serialized as `{}`;
  JSON logs receive `message`/`stack`/`code`, text logs the message
- Startup: a busy listen port no longer crashes with an unhandled `error`
  event and stack trace; the proxy prints the port and how to fix it, then
  exits with status 1
- Metrics: `status429` counted every retryable status (500/502/503/504/408)
  as a 429 and skipped real 429s once the retry budget was exhausted (or with
  `MAX_RETRIES=0`); it now counts actual HTTP 429 responses as they arrive
- Scheduler: `MAX_QUEUED=0` silently enabled a 10000-deep queue; it now
  disables queueing, so requests are rejected with `503` when no dispatch
  slot is free
- Proxy: retries stop as soon as the client disconnects, instead of spending
  rate budget and backoff time on a response nobody will read
- Proxy: a client that gave up while its request was queued (Esc, timeout,
  reload) kept its queue entry. Dead requests filled the queue until live
  requests were rejected with `503 queue full`, and each corpse later burned a
  dispatch tick. Queued requests now carry an abort signal and are removed on
  disconnect (`ClientGoneError`)
- Proxy: upstream responses without a `content-type` were stamped
  `application/json`, including a bodyless `405`, so clients tried to parse an
  empty body. Upstream headers are now forwarded as they arrive
- Proxy: `/` and `/favicon.ico` — fetched by any browser tab showing the
  status URL — were forwarded to NVIDIA, spending a dispatch slot and a round
  trip on a guaranteed 404. They are now answered locally
- Metrics: requests abandoned by the client were never counted, so `attempts`
  could not be reconciled against completions and failures; they are now
  counted as `abandoned`
- Upstream: Node's fetch wraps transport failures in `TypeError: fetch failed`
  and keeps the coded error on `cause`, so `ECONNREFUSED`/`ECONNRESET` reached
  the retry policy unclassified and connection failures were never retried —
  although the policy explicitly lists those codes as retryable. The client
  now surfaces the code, so the policy fires (verified live: `retry_after_error
  reason "transient error ECONNREFUSED"`)
- Scheduler: retry attempts bypassed the rolling-window rate budget — the
  retry loop re-dispatched upstream without recording a dispatch timestamp,
  so a 429 storm with `Retry-After: 0` (which NIM sends) re-issued attempts
  as fast as backoff allowed and could push real upstream traffic past the
  RPM ceiling. Retries now wait for the next free rate slot
  (`Scheduler.msUntilNextSlot()`) and spend a token
  (`Scheduler.consumeRateToken()`), exactly like first attempts
- Scheduler: `_nextSlotAt()` reported 0 while the rolling window was full
  (it only considered interval pacing and cooldown), so the drain timer could
  re-arm at 1 ms and spin until the oldest token aged out, and paced callers
  could skip the window limit. Replaced by the public `msUntilNextSlot()`,
  which accounts for interval pacing, full-window eviction, and cooldown
- Adaptive: `applyTo()` computed the new rate against a hardcoded 60000 ms
  window instead of `scheduler.windowMs`, desynchronizing
  `targetRatePerWindow` from the scheduler's actual window and silently
  discarding the window budget for any non-default window
- Proxy: an unexpected throw inside the request pipeline left the client
  socket hanging until its own timeout; `createProxy` now catches pipeline
  crashes, logs `pipeline_crash`, and answers with an OpenAI-shaped 500 (or
  destroys the response if headers were already sent)
- Heatmap: the in-stream overlay was replaced by the pinned dashboard. The old
  implementation saved and restored the cursor around each render, so redraws
  interleaved with log lines appeared duplicated, and the startup banner
  (printed after the heatmap started) mixed static configuration with live
  output. The dashboard owns a fixed bottom region, erases only its own lines
  with absolute/relative cursor movement plus `ESC[2K`/`ESC[J`, and redraws
  once per second
- Heatmap: buckets are now laid out oldest → newest (newest second in the
  bottom-right cell) instead of newest → oldest, and the grid width follows
  the terminal instead of a fixed 12×5
- Heatmap: counts are recorded per upstream dispatch attempt (including
  retries) instead of on request arrival, so queued or abandoned requests that
  never reach NVIDIA no longer inflate the graph

## [Bootstrap]

- Repository bootstrap infrastructure (README, AGENTS.md, .gitignore,
  .gitattributes, .editorconfig, docs/DECISIONS.md, CHANGELOG.md)
- `LICENSE` — GNU General Public License v3.0
