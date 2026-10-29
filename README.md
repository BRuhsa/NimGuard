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

- **Local API proxy** — OpenAI-compatible chat/completions passthrough to NVIDIA NIM; change your
  client's base URL to `http://127.0.0.1:8765` to use it. No client modifications required.
- **Streaming and non-streaming** — Both response modes are supported; streaming chunks are relayed
  and concurrency slots are held until the stream terminates.
- **Central rate scheduler** — Rolling-window rate limiter (target RPM) plus bounded concurrency
  gate plus FIFO queue. Parallel workers cannot bypass the scheduler.
- **HTTP 429 and retry management** — Honors `Retry-After`; bounded exponential backoff with jitter;
  bounded retry count; non-retryable errors are not retried.
- **Adaptive rate control** — Lowers effective RPM after repeated 429s; gradually raises it after
  sustained success; never exceeds the configured assumed ceiling.
- **Observability** — `GET /_/status` endpoint returns rate state, queue depth, counters, latency,
  and cooldown status. Structured JSON logs never record API keys or prompt contents.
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
4. Edit `.env` as needed (upstream URL, listen port, rate limits, etc.).
5. Start the proxy:
   ```cmd
   npm start
   ```

## Environment configuration

Configuration is via environment variables (loaded from `.env` if present; existing env vars take
precedence). See `.env.example` for all available settings with placeholder values.

Key settings:

| Variable | Default | Description |
|---|---|---|
| `NIM_API_KEY` | (required) | Your NVIDIA NIM API key |
| `NIM_BASE_URL` | `https://integrate.api.nvidia.com/v1` | Upstream NIM base URL |
| `LISTEN_HOST` | `127.0.0.1` | Local bind address (localhost by default) |
| `LISTEN_PORT` | `8765` | Local proxy port |
| `ASSUMED_RPM_CEILING` | `40` | Assumed upstream RPM ceiling (hard cap) |
| `TARGET_RPM` | `30` | Target dispatch rate (RPM) |
| `MAX_IN_FLIGHT` | `2` | Maximum concurrent in-flight requests |
| `MAX_QUEUED` | `20` | Maximum queued requests |
| `MAX_RETRIES` | `3` | Maximum retry attempts |
| `REQUEST_TIMEOUT_MS` | `60000` | Upstream request timeout |
| `LOG_LEVEL` | `info` | Logging verbosity |

Configuration is validated at startup; invalid settings produce actionable errors.

## Development commands

| Command | Description |
|---|---|
| `npm start` | Start the proxy server |
| `npm test` | Run the mock-based test suite |
| `npm run lint` | Syntax-check all source and test files |

## Build, test, lint, and type-check commands

- `npm test` — runs the complete mock-based test suite (scheduler, retry, adaptive, proxy)
- `npm run lint` — runs `node --check` on all `.js` files for syntax validation

There is no separate build step (plain Node.js source). Type checking is via `node --check`.

## Usage examples

Configure OpenCode or another compatible client to use the proxy by changing its base URL:

```
Base URL: http://127.0.0.1:8765
API key:  (any value; the proxy injects its own NIM_API_KEY)
```

All chat/completions requests are forwarded to `https://integrate.api.nvidia.com/v1/chat/completions`
(or your configured `NIM_BASE_URL`) with the configured API key as the bearer token.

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