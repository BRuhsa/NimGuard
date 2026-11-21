# Troubleshooting

## Common failures

### Proxy won't start: "Configuration validation failed"

**Cause:** `NIM_API_KEY` is missing or set to a placeholder value.

**Fix:** Copy `.env.example` to `.env` and set `NIM_API_KEY` to your real
NVIDIA NIM API key. Then restart the proxy.

### Proxy returns HTTP 502 on all requests

**Cause:** Upstream NIM endpoint is unreachable, or the API key is invalid. The
proxy now returns a JSON error body (`{"error":{"message":...}}`) containing
the upstream failure reason.

**Fix:** Verify `NIM_BASE_URL` in `.env` points to a reachable NVIDIA NIM
endpoint. Confirm your API key is valid. Check structured logs for the
upstream error details.

### Client fails with `Invalid unsecured/JWS/JWE header: Invalid JSON object`

**Cause:** the message comes from NVIDIA's own Java auth gateway — not from
the client and not from the proxy. It means a non-JWT string arrived at
`integrate.api.nvidia.com` as a bearer token. The usual way to land there: the
proxy URL was pasted into the client's **API key** field while its **base
URL** still pointed at NVIDIA, so chat requests bypass the proxy entirely and
carry the URL as the token. The proxy log settles it either way: every proxied
request appears there, and during this failure no chat request ever did.

**Fix:** put `http://127.0.0.1:8765/v1` in the client's base URL / `baseURL`
option, and any non-empty placeholder in its API key field — the proxy replaces
that value with `NIM_API_KEY`. See the OpenCode example in the README.
Verify it took effect by sending one message and checking the log for
`upstream_success` or `upstream_error` on the chat path (a request the proxy
answers itself appears as `local_not_found`).

**Variants, now caught at startup:** the same gateway error appears when a
full `Bearer nvapi-...` header line (the proxy would inject
`Bearer Bearer ...`) or a URL is pasted into `NIM_API_KEY` itself. The proxy
now rejects those shapes with an actionable configuration error, and logs a
`config_warning` for suspicious-but-legal keys — anything not `nvapi-`
prefixed, or JWT-shaped (e.g. an OAuth access token pasted by mistake).

**Telling bypass from a bad key:** run `curl http://127.0.0.1:8765/_/status`
while the client fails. If `metrics.attempts` never increases, the requests
are bypassing the proxy — fix the client's base URL. If attempts increase
and the log shows `upstream_error` with status 401, the proxy forwarded a key
NVIDIA rejected — fix `NIM_API_KEY`.

### Model listing or non-chat requests fail

**Cause:** older builds attached an empty body to `GET`/`HEAD` requests (Node's
fetch rejects that) and duplicated a `/v1` base path, so `GET /models` and any
request from a client configured with `.../v1` failed.

**Fix:** update to the current build and restart the proxy. Base URLs with or
without `/v1` are both supported, and `GET /models` passes through.

### Requests are paced slower than expected

**Cause:** The rolling-window rate limiter enforces a minimum interval between
dispatches (target RPM). With `TARGET_RPM=30`, dispatches are spaced ~2 seconds
apart. This is by design to smooth bursts.

**Fix:** Increase `TARGET_RPM` (up to `ASSUMED_RPM_CEILING`) if you need
higher throughput, but be aware this increases the risk of provider 429
throttling.

### HTTP 429 responses persist

**Cause:** The target rate is too aggressive for your account's actual quota,
or NVIDIA NIM is throttling more strictly than the assumed ceiling.

**Fix:** Lower `TARGET_RPM` and/or `ASSUMED_RPM_CEILING`. The dispatcher never
exceeds the effective ceiling `ASSUMED_RPM_CEILING * (1 - SAFETY_MARGIN)`, and
the adaptive controller will lower the effective rate after repeated 429s and
recover gradually after sustained success. Check `GET /_/status` for the
current effective RPM and ceiling.

### Client disconnects before the proxy responds

**Cause:** Known Node.js undici abort-signal limitation — aborting a fetch
before the response arrives may not reliably reject the client's promise.

**Fix:** This is a known limitation. The proxy completes the response safely
and releases concurrency slots. The client may observe a delay before the
abort error surfaces.

### Proxy won't start: "Port 8765 is already in use"

**Cause:** Another instance of the proxy — or another program — already
listens on the configured `LISTEN_HOST:LISTEN_PORT`.

**Fix:** Stop the other process, or set a free `LISTEN_PORT` in `.env` and
restart. The proxy reports the busy port and exits with status 1.

### Logs are JSON and hard to read (or I need JSON)

**Cause:** The output mode is chosen automatically: a pinned dashboard on an
interactive terminal, JSON when output is piped or redirected (files, CI).

**Fix:** Force a mode with `npm start -- --dashboard`, `--text`, or `--json`,
or set `LOG_FORMAT=text|json` in `.env` (`--dashboard` is TTY-only and degrades
to scrolling text otherwise). `--help` prints all CLI options.

### The dashboard is missing, or the panel is duplicated/garbled

**Cause:** The pinned dashboard needs a TTY. Piped or redirected output
automatically uses JSON, and `--dashboard` degrades to scrolling text when
stdout is not a terminal. A very short terminal window can leave too little
room for the panel plus log lines.

**Fix:** Run the proxy directly in a terminal window. Use `--text` for plain
scrolling log lines, or `--json` for machine output. Resize the window taller;
the panel recomputes its width and row count on resize and on each refresh.
`--quiet` disables the banner and the dashboard entirely.

### Queue full (HTTP 503)

**Cause:** More requests arrived than the concurrency gate + queue can handle
at the configured rate.

**Fix:** Increase `MAX_IN_FLIGHT` and/or `MAX_QUEUED`, or lower `TARGET_RPM`
to reduce dispatch pressure. Set `MAX_QUEUED=0` if you would rather reject
immediately than queue. Clients should handle 503 with `Retry-After`.

### Rate limit resets after a restart

**Cause:** Persistence only stores safe-to-resume information: metrics
counters, adaptive state, and dispatch timestamps. Queued and in-flight
requests are never persisted (it is uncertain whether the upstream completed
them after a crash), and the active cooldown is not restored — each run starts
with no cooldown.

**Fix:** Resubmit any in-flight or queued requests after a restart. If
persistence is enabled, the restored adaptive rate is reapplied to the
scheduler and dispatch timestamps continue the rolling window; stale timestamps
evict automatically. Disable persistence with `PERSISTENCE_ENABLED=false` or
`--no-persistence` to always start with a fresh window.

### HTTP 429s are counted even when retries are exhausted

**Cause:** Real HTTP 429 responses are counted independently of the retry
budget, so a 429 arriving after retries are exhausted (or with
`MAX_RETRIES=0`) is still recorded in `metrics.status429`.

**Fix:** This is by design. A 429 storm is paced by the rolling-window rate
limiter — every retry attempt spends a rate-budget token — so retries cannot
push upstream traffic past the RPM ceiling. Check `GET /_/status` for the
current effective RPM and cooldown state.

## Diagnostic commands

- Check proxy status:
  ```cmd
  curl http://127.0.0.1:8765/_/status
  ```
- Verify upstream reachability:
  ```cmd
  curl -I https://integrate.api.nvidia.com/v1/models
  ```
- Run the test suite:
  ```cmd
  npm test
  ```
- Syntax-check all files:
  ```cmd
  npm run lint
  ```

## Known environment-specific issues

- Windows: PowerShell does not support `&&` as a command separator; run
  commands individually.
- Node.js undici abort signal behavior may differ across Node versions; local
  development is tested on Node.js v26, and CI validates Node.js 18, 20, 22,
  and 24 on Ubuntu.
