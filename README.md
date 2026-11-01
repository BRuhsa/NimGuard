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
  cooldown status. Readable logs on a terminal, structured JSON logs when piped (`--text`/`--json`
  to force); logs never record API keys or prompt contents.
- **Graceful shutdown** — In-flight requests complete; optional state persistence survives restart.
- **Security** — Binds to localhost by default; API key from environment variable; secrets never
  logged.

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
| `--json` | One JSON object per line (files, CI, log shippers) |
| `--text` | Human-readable log lines |

`--help` and `--version` work without a valid `.env`. Unknown options exit
with status 1 instead of being silently ignored.

**Log format.** On an interactive terminal the proxy prints readable lines and
a startup banner. When output is piped or redirected it switches to JSON
automatically, so log files stay machine-parseable. Force either form with
`--text` / `--json` or `LOG_FORMAT=text|json`:

```text
21:17:27 INFO  [app] starting version=0.1.0 listen=127.0.0.1:8765 upstream=https://integrate.api.nvidia.com/v1 targetRpm=30 assumedCeiling=40
21:17:27 INFO  [app] listening address=127.0.0.1:8765

nimvidia-limiter v0.1.0 — rate-limit proxy for NVIDIA NIM

  Endpoint      http://127.0.0.1:8765/v1
  Status        http://127.0.0.1:8765/_/status
  Upstream      https://integrate.api.nvidia.com/v1
  Rate budget   30 RPM target / 40 ceiling · 2 in flight · queue 20
  API key       configured (injected upstream; never logged)
  Logging       text at info — pass --json for one JSON object per line
  Persistence   disabled

  Point your client at the Endpoint above:
  base URL http://127.0.0.1:8765/v1, API key any non-empty placeholder.

  Press Ctrl+C to stop.
```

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
| `REQUEST_TIMEOUT_MS` | `60000` | Upstream request timeout |
| `LOG_LEVEL` | `info` | Logging verbosity (`debug`/`info`/`warn`/`error`) |
| `LOG_FORMAT` | (auto) | `text` on a terminal, `json` when piped; `--text`/`--json` override |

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

There is no separate build step (plain Node.js source). Type checking is via `node --check`.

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
        "deepseek-ai/deepseek-v4.1-flash": { "name": "DeepSeek V4.1 Flash" }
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

## Known limitations

- Client disconnection before the proxy responds may not reliably abort the in-flight fetch
  (Node.js undici abort-signal behavior); the proxy completes the response safely but the client
  may observe a delay.
- Multi-key and distributed coordination are not implemented.
- Request deduplication and response caching are not implemented.
- Persistence is optional and only stores rate-accounting counters and adaptive state — queued
  or in-flight requests are not replayed after a restart.
- Tested on Windows with Node.js v26; other platforms should work but are not validated.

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