# nimvidia-limiter

Rate-limit-aware local API proxy for NVIDIA NIM hosted API. `nimvidia-limiter` sits between coding agents
(and other OpenAI-compatible clients) and NVIDIA NIM, pacing outbound requests so a coding agent can
operate reliably within a limited API request budget without exhausting it or triggering unnecessary
HTTP 429 throttling.

## Project purpose and current status

`nimvidia-limiter` is a lightweight local middleware service that controls request dispatch
before requests reach NVIDIA NIM. It enforces a configurable request budget (assumed 40 RPM by
default), smooths bursts, respects a concurrency ceiling, handles HTTP 429 with bounded retries and
cooldowns, and adaptively adjusts the effective rate based on upstream throttling signals.

Status: MVP implemented and tested. Mock-based test suite verifies scheduling, retry, and adaptive
control behavior. Ready for local development use on Windows.

## Core features

- **Local API proxy** — OpenAI-compatible passthrough (`chat/completions`, `models`, ...) to NVIDIA
  NIM; change your client's base URL to `http://127.0.0.1:8765` or
  `http://127.0.0.1:8765/v1` to use it. No client modifications required.
- **Streaming and non-streaming** — Both response modes are supported; streaming chunks are relayed
  and concurrency slots are held until the stream terminates.
- **Central rate scheduler** — Rolling-window rate limiter (target RPM) plus bounded concurrency
  gate plus FIFO queue. Parallel workers cannot bypass the scheduler.
- **HTTP 429 and retry management** — Honors `Retry-After`; bounded exponential backoff with jitter;
  bounded retry count; non-retryable errors are not retried.
- **Adaptive rate control** — Lowers effective RPM after repeated 429s; gradually raises it after
  sustained success; never exceeds the effective ceiling (assumed ceiling minus `SAFETY_MARGIN`).
- **Observability** — `GET /_/status` endpoint returns rate state, queue depth, counters
  (attempts, completions, failures, abandoned, 429s, retries, queue rejections), latency, and
  cooldown status. A pinned terminal dashboard shows live counters and a request heatmap on an
  interactive terminal; readable log lines or structured JSON are used elsewhere (`--dashboard`,
  `--text`, `--json` to force). Logs never record API keys or prompt contents.
- **Pinned dashboard** — on an interactive terminal the proxy keeps a fixed panel at the bottom
  with the endpoint, rate/concurrency settings, live counters (in-flight, queued, 429s, retries,
  average latency, cooldown, uptime), and a 10-second requests-per-second heatmap (shown over a
  30-second dashboard window). The most recent 10 log lines appear above the panel; older lines
  are discarded so the terminal never floods. The heatmap is oldest → newest with the newest
  second in the bottom-right cell, and its width follows the terminal. Disabled when output is
  piped or JSON so logs stay machine-parseable.
- **Graceful shutdown** — In-flight requests complete; optional state persistence survives restart.
- **Security** — Binds to localhost (`127.0.0.1`) by default; API key from
  environment variable; secrets never logged. Binding to an external interface
  (e.g. `0.0.0.0`) logs a warning and requires `ALLOW_NETWORK_BIND=true`:
  the proxy injects `NIM_API_KEY` into every upstream request, so exposing it
  remotely is a credential-exposure risk.

## Technology stack

- **Node.js** (>=18) — event-driven, non-blocking I/O; already present on Windows developer machines;
  no new runtime install required
- **Native `http`/`https` and `fetch`** — proxy server and upstream client; no external runtime
  dependencies for the initial release
- **Native `node:test` + `node:assert`** — test framework and assertions

## Prerequisites

- Node.js >=18 (tested with v26)
- A NVIDIA NIM API key

## Installation and setup

1. Clone or copy this repository to a local directory.
2. No `npm install` is required — the project uses only Node.js standard library modules.
3. Copy `.env.example` to `.env` and set `NIM_API_KEY` to your real API key:
   ```cmd
   copy .env.example .env
   ```
   The value must be the raw key only (e.g. `nvapi-...`) — no `Bearer ` prefix,
   no full `Authorization` header line, and no URL. Paste mistakes like those
   are rejected at startup with an actionable error instead of surfacing later
   as an opaque NVIDIA gateway failure.
4. Edit `.env` as needed (upstream URL, listen port, rate limits, etc.).
5. Start the proxy:
   ```cmd
   npm start
   ```

## Command line

```cmd
node src/index.js [options]
npm start -- [options]
```

| Option | Description |
|---|---|
| `-h`, `--help` | Print usage and every setting, then exit |
| `-V`, `--version` | Print the version, then exit |
| `--dashboard` | Pinned bottom dashboard: banner, live counters, heatmap (default on a TTY) |
| `--json` | One JSON object per line (files, CI, log shippers) |
| `--text` | Scrolling human-readable log lines, no dashboard |
| `-q`, `--quiet` | No startup banner or dashboard; logs still flow |
| `--env-file <path>` | Load configuration from a file other than `.env` |

Any setting can be overridden for one run without editing `.env`. These flags
win over both `.env` and the environment; everything else falls back to its
default:

| Flag | Setting |
|---|---|
| `-p`, `--port <n>` | `LISTEN_PORT` |
| `--host <addr>` | `LISTEN_HOST` |
| `--base-url <url>` | `NIM_BASE_URL` |
| `--target-rpm <n>` | `TARGET_RPM` |
| `--rpm-ceiling <n>` | `ASSUMED_RPM_CEILING` |
| `--safety-margin <f>` | `SAFETY_MARGIN` |
| `--max-in-flight <n>` | `MAX_IN_FLIGHT` |
| `--max-queued <n>` | `MAX_QUEUED` |
| `--max-retries <n>` | `MAX_RETRIES` |
| `--request-timeout <ms>` | `REQUEST_TIMEOUT_MS` |
| `--log-level <lvl>` | `LOG_LEVEL` |
| `--persistence <path>` / `--no-persistence` | `PERSISTENCE_ENABLED`, `PERSISTENCE_PATH` |

Flags accept both `--flag value` and `--flag=value` forms. `--help` and
`--version` work without a valid `.env`. A mistyped flag is reported with a
"did you mean" suggestion, and unknown options exit with status 1 instead of
being silently ignored.

```cmd
npm start -- --port 9000 --log-level debug
npm start -- --target-rpm 15 --json
```

**Output modes.** On an interactive terminal the proxy draws a pinned dashboard:
a fixed panel at the bottom holding the startup summary, live counters, and the
10-second request heatmap (shown over a 30-second dashboard window), while the
most recent 10 log lines appear above it. When output is piped or redirected it
switches to JSON automatically, so log files stay machine-parseable. The mode can
be forced:

| Flag | Mode |
|---|---|
| `--dashboard` | Pinned bottom panel (TTY only; degrades to scrolling text otherwise) |
| `--text` | Scrolling human-readable lines, no panel |
| `--json` | One JSON object per line |
| `--quiet` | No banner and no panel; ordinary log lines only |

Precedence: `--json`/`--text` win, then `--quiet`, then `--dashboard`, then
`LOG_FORMAT`, then the TTY default (dashboard on a terminal, JSON otherwise).
The dashboard is a presentation layer only: it never appears in JSON output and
is erased on shutdown.

Scrolling text mode (`--text`) prints readable lines and a startup banner:

```text
21:17:27 INFO  [app] starting version=0.1.0 listen=127.0.0.1:8765 upstream=https://integrate.api.nvidia.com/v1 targetRpm=30 assumedCeiling=40
21:17:27 INFO  [app] listening address=127.0.0.1:8765

nimvidia-limiter v0.1.0  rate-limit proxy for NVIDIA NIM

  Endpoint        http://127.0.0.1:8765/v1
  Status          http://127.0.0.1:8765/_/status
  Upstream        https://integrate.api.nvidia.com/v1
  Rate budget     30 RPM target / 30 effective ceiling
  Safety margin   40 assumed − 25% margin
  Concurrency     2 in flight · queue 20
  API key         configured (injected upstream; never logged)
  Logging         text at info
  Persistence     disabled

  Point your client at http://127.0.0.1:8765/v1 with any non-empty API key placeholder.
  Press Ctrl+C to stop.
```

The dashboard (`--dashboard`, the TTY default) replaces that banner with a
pinned panel that refreshes once per second:

```text
───────────────────────────────────────────────────────────────────────────────
nimvidia-limiter v0.1.0  rate-limit proxy for NVIDIA NIM
endpoint http://127.0.0.1:8765/v1  ·  status http://127.0.0.1:8765/_/status
upstream https://integrate.api.nvidia.com/v1
rate 28→30 RPM  ·  30 ceiling  ·  concurrency 2  ·  queue 20
in-flight 1  ·  queued 3  ·  429s 2  ·  retries 1
avg 120ms  ·  cooldown 0s  ·  up 00:04  ·  persistence off
requests/sec — 42 total · 7 peak/s (last 30s)
█ █ █ █ █ █ █ █ █ █ █ █ █ █ █ █ █ █ █ █ █ █ █ █ █ █ █ █ █ █


█ 0   █ 1-2   █ 3-4   █ 5+
```

The heatmap counts upstream dispatches (including retries), not arrivals, so
width follows the terminal; colors are omitted when color is disabled. Only the
10 most recent log lines are kept above the panel.

Configuration errors, unknown options, and a busy port are reported as a
plain message on stderr with exit status 1.

## Environment configuration

Configuration is via environment variables (loaded from `.env` if present; existing env vars take
precedence). See `.env.example` for all available settings with placeholder values.

Key settings:

| Variable | Default | Description |
|---|---|---|
| `NIM_API_KEY` | (required) | Your NVIDIA NIM API key — the raw `nvapi-` value; a `Bearer ` prefix, whitespace, or a URL fails validation at startup |
| `NIM_BASE_URL` | `https://integrate.api.nvidia.com/v1` | Upstream NIM base URL |
| `LISTEN_HOST` | `127.0.0.1` | Local bind address (localhost by default) |
| `LISTEN_PORT` | `8765` | Local proxy port |
| `ASSUMED_RPM_CEILING` | `40` | Assumed upstream RPM ceiling (hard cap) |
| `SAFETY_MARGIN` | `0.25` | Headroom kept below the ceiling; effective ceiling = ceiling × (1 − margin), i.e. `30` by default |
| `TARGET_RPM` | `30` | Target dispatch rate (RPM); must not exceed the effective ceiling |
| `MAX_IN_FLIGHT` | `2` | Maximum concurrent in-flight requests |
| `MAX_QUEUED` | `20` | Maximum queued requests (`0` = do not queue: reject immediately with 503) |
| `MAX_RETRIES` | `3` | Maximum retry attempts |
| `BASE_BACKOFF_MS` | `1000` | Initial exponential retry backoff |
| `MAX_BACKOFF_MS` | `30000` | Maximum exponential retry backoff |
| `REQUEST_TIMEOUT_MS` | `60000` | Upstream request timeout |
| `LOG_LEVEL` | `info` | Logging verbosity (`debug`/`info`/`warn`/`error`) |
| `LOG_FORMAT` | (auto) | `text` on a terminal, `json` when piped; `--dashboard`/`--text`/`--json` override |
| `MAX_REQUEST_BODY_BYTES` | `1048576` | Maximum client request body bytes buffered for retries; oversized bodies receive HTTP 413 |
| `ALLOW_NETWORK_BIND` | (unset) | Set to `true` to explicitly opt in to binding on an external interface (`0.0.0.0`, `::`, or a LAN IP); localhost is always allowed |
| `PERSISTENCE_ENABLED` | `false` | Persist safe rate-accounting state on graceful shutdown |
| `PERSISTENCE_PATH` | `./nimvidia-limiter-state.json` | JSON file used when persistence is enabled |

Configuration is validated at startup; invalid settings produce actionable
errors, and suspicious-but-legal key shapes (anything not `nvapi-`-prefixed,
or JWT-shaped) log a startup warning.

## Development commands

| Command | Description |
|---|---|
| `npm start` | Start the proxy server (readable logs on a terminal) |
| `npm start -- --help` | Print CLI usage and all settings |
| `npm start -- --json` | Start with machine-readable JSON logs |
| `npm test` | Run the mock-based test suite |
| `npm run lint` | Syntax-check all source and test files |

## Build, test, lint, and type-check commands

- `npm test` — runs the complete mock-based test suite (scheduler, retry, adaptive, proxy)
- `npm run lint` — runs `node --check` on all `.js` files for syntax validation

There is no separate build step (plain Node.js source). `node --check` performs
syntax validation, not type checking.

## Usage examples

Point the client's base URL at the proxy. The path may include or omit the
`/v1` prefix — it is normalized, so `http://127.0.0.1:8765/v1` and
`http://127.0.0.1:8765` both work:

```
Base URL: http://127.0.0.1:8765/v1
API key:  (any non-empty placeholder; the proxy injects its own NIM_API_KEY)
```

OpenCode custom provider (`opencode.json`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "nvidia-via-proxy": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "NVIDIA NIM (via nimvidia-limiter)",
      "options": {
        "baseURL": "http://127.0.0.1:8765/v1",
        "apiKey": "local-proxy"
      },
      "models": {
        "deepseek-ai/deepseek-v4.1-flash": { "name": "DeepSeek V4.1 Flash" },
        "moonshotai/kimi-k3.1-pro": { "name": "Kimi K3.1 Pro" }
      }
    }
  }
}
```

Put the proxy URL in the client's base URL setting and any placeholder in its
API key setting. Entering the URL in an API-key field makes clients that inspect
the key as a token (JWT) fail before they ever reach the proxy.

Requests are forwarded to your configured `NIM_BASE_URL` with the proxy's own
`NIM_API_KEY` as the bearer token; the client's `Authorization` header is
replaced. Model listing (`GET /models`) and other OpenAI-compatible endpoints
pass through, as well as `chat/completions`.

Error replies are always OpenAI-shaped JSON (`{"error": {"message": ...}}`):
upstream plain-text or `problem+json` errors are normalized, and unknown local
paths — such as the bare `/v1` — are answered without touching upstream.

## State persistence

Persistence is optional (`PERSISTENCE_ENABLED=true`) and writes a JSON state
file (default `./nimvidia-limiter-state.json`) atomically on graceful
shutdown (SIGINT/SIGTERM). Only safe-to-resume information is persisted:

- Metrics counters and recent latency samples.
- Adaptive controller state (effective RPM, min/max, consecutive
  successes/throttles), which is reapplied to the scheduler on restore.
- Dispatch timestamps for the rolling-window rate limiter, so rate-budget
  continuity survives a restart (stale timestamps are evicted on first use).

What is deliberately **not** persisted: queued and in-flight requests (it is
uncertain whether the upstream completed them after a crash), and the active
cooldown (each run starts with no cooldown). Corrupt or version-mismatched
state files are logged as warnings and ignored. See
[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for the full guarantees and the
`GET /_/status` response schema.

## Known limitations

- Client disconnection before the proxy responds may not reliably abort the in-flight fetch
  (Node.js undici abort-signal behavior); the proxy completes the response safely but the client
  may observe a delay.
- Multi-key and distributed coordination are not implemented.
- Request deduplication and response caching are not implemented.
- Persistence is optional and only stores rate-accounting counters and adaptive state — queued
  or in-flight requests are not replayed after a restart.
- Local development is tested on Windows with Node.js v26; CI also validates
  Ubuntu with Node.js 18, 20, 22, and 24.

## Links to relevant documentation

- [AGENTS.md](./AGENTS.md) — coding-agent instructions
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — system architecture
- [docs/DECISIONS.md](./docs/DECISIONS.md) — technical decisions
- [docs/ROADMAP.md](./docs/ROADMAP.md) — planned improvements
- [docs/TROUBLESHOOTING.md](./docs/TROUBLESHOOTING.md) — common issues and fixes
- [CHANGELOG.md](./CHANGELOG.md) — release history
- [LICENSE](./LICENSE) — GNU General Public License v3.0

## License

This project is licensed under the GNU General Public License v3.0. See
[LICENSE](./LICENSE) for the full license text.
