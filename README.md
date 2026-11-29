# NimGuard

A local proxy that keeps NVIDIA NIM requests within a configured rate and concurrency budget.

NimGuard gives OpenAI-compatible clients a stable local endpoint, handles retries and 429 responses, and exposes live request metrics.

## Quickstart

Requires Node.js 18 or newer.

```bash
git clone https://github.com/BRuhsa/nimguard.git
cd nimguard
npm install
cp .env.example .env
```

Set your NVIDIA API key in `.env`:

```dotenv
NIM_API_KEY=nvapi-your-key
```

Start NimGuard:

```bash
npm start
```

Configure your client with:

```text
Base URL: http://127.0.0.1:8765/v1
API key:  any non-empty placeholder
```

NimGuard replaces the client key with `NIM_API_KEY` before forwarding requests.

## Use

NimGuard accepts OpenAI-compatible requests at `http://127.0.0.1:8765`.

```bash
curl http://127.0.0.1:8765/v1/models

curl http://127.0.0.1:8765/_/status
```

For `/v1` clients, you can use either of these base URLs:

- `http://127.0.0.1:8765`
- `http://127.0.0.1:8765/v1`

NimGuard normalizes the path before forwarding.

### OpenCode

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "nvidia-nimguard": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "NVIDIA NIM (via NimGuard)",
      "options": {
        "baseURL": "http://127.0.0.1:8765/v1",
        "apiKey": "local-proxy"
      },
      "models": {
        "deepseek-ai/deepseek-v4.1-flash": {
          "name": "DeepSeek V4.1 Flash"
        }
      }
    }
  }
}
```

## Features

- OpenAI-compatible proxying for chat completions and model listing
- Rolling RPM limit with a separate in-flight concurrency limit
- FIFO queue with configurable depth
- HTTP 429 handling with `Retry-After`, exponential backoff, and jitter
- Adaptive rate reduction and gradual recovery
- Streaming and non-streaming responses
- Live status endpoint and pinned terminal dashboard
- Interactive Ink terminal dashboard: health banner, progress bars for rate/concurrency/queue budgets, color-coded metrics with success rate and p95 latency, latency sparkline, 30-second request heatmap with time axis, recent-requests table with top endpoints, bounded logs, and keyboard controls
- Optional state persistence across restarts
- Localhost binding by default

The proxy runtime uses Node.js standard-library modules. The terminal dashboard uses Ink and React; install them with `npm install` if they are not already present.

## Command line

```bash
npm start -- [options]
node src/index.js [options]
```

Run `npm start -- --help` for all options.

To install a global `nimguard` command, run `npm link` once from the repository root. After that you can start the proxy from any directory with `nimguard [options]`.

| Option | Description |
|---|---|
| `-p`, `--port <n>` | Listen port |
| `--host <addr>` | Listen address |
| `--base-url <url>` | NVIDIA NIM base URL |
| `--target-rpm <n>` | Target requests per minute |
| `--rpm-ceiling <n>` | Assumed RPM ceiling |
| `--max-in-flight <n>` | Maximum concurrent upstream requests |
| `--max-queued <n>` | Maximum queued requests |
| `--dashboard` | Pinned terminal dashboard |
| `--text` | Human-readable scrolling logs |
| `--json` | JSON Lines logs |
| `--quiet` | Suppress startup banner and dashboard |
| `--env-file <path>` | Load a different environment file |

Examples:

```bash
npm start -- --port 9000 --target-rpm 15
npm start -- --json
```

## Configuration

The `.env` file loads on startup from the current directory. If there is none, NimGuard falls back to the `.env` in its install directory, so a globally linked `nimguard` finds its configuration from any directory. Existing environment variables take precedence over either file.

| Variable | Default | Description |
|---|---|---|
| `NIM_API_KEY` | required | NVIDIA NIM API key |
| `NIM_BASE_URL` | `https://integrate.api.nvidia.com/v1` | Upstream base URL |
| `LISTEN_HOST` | `127.0.0.1` | Listen address |
| `LISTEN_PORT` | `8765` | Listen port |
| `ASSUMED_RPM_CEILING` | `40` | Provider RPM ceiling |
| `SAFETY_MARGIN` | `0.25` | Headroom below the ceiling |
| `TARGET_RPM` | `30` | Dispatch target |
| `MAX_IN_FLIGHT` | `2` | Concurrent upstream requests |
| `MAX_QUEUED` | `20` | Queue size; `0` rejects immediately |
| `MAX_RETRIES` | `3` | Maximum retry attempts |
| `BASE_BACKOFF_MS` | `1000` | Initial retry delay |
| `MAX_BACKOFF_MS` | `30000` | Maximum retry delay |
| `REQUEST_TIMEOUT_MS` | `60000` | Upstream timeout |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error` |
| `LOG_FORMAT` | auto | `text` or `json` |
| `MAX_REQUEST_BODY_BYTES` | `1048576` | Maximum buffered request body |
| `ALLOW_NETWORK_BIND` | unset | Set `true` to allow non-loopback binding |
| `PERSISTENCE_ENABLED` | `false` | Restore rate state across restarts |
| `PERSISTENCE_PATH` | `./nimguard-state.json` | State file |

See [`.env.example`](.env.example) for the full template.

## Status endpoint

```bash
curl http://127.0.0.1:8765/_/status
```

The response includes configuration, scheduler state, adaptive rate state, queue depth, cooldown status, and metrics.

## Terminal dashboard

When run on an interactive terminal, NimGuard shows a pinned Ink dashboard with:

- **Health banner** — service identity, endpoints, rate/ceiling, and a HEALTHY / DEGRADED / UNHEALTHY badge (based on 429s, cooldown, latency, and queue pressure) pinned to the right edge
- **Live state** — health-colored panel with progress bars for the rolling rate window, in-flight concurrency, and queue depth; plus 429s, retries, success %, p95 and average latency (with sparkline), totals, cooldown, persistence, uptime, and the adaptive rate-change reason
- **Request heatmap** — full 30-second requests-per-second graph (idle ░ → green → yellow → red) with a −30s … now time axis, totals, and a color-matched legend
- **Recent requests** — top-endpoints summary line plus a per-request table with time, method, path, color-coded status, latency, and retry count
- **Recent logs** — bounded scrolling log lines above the pinned panel
- **Footer** — clock, terminal width, live/paused state, and key hints

Keyboard controls while the dashboard is open:

| Key | Action |
|-----|--------|
| `q`, `Esc`, `Ctrl+C` | Quit |
| `p` | Pause / resume auto-refresh |
| `c` | Clear recent logs |
| `r` | Refresh now |
| `h`, `?` | Show / hide this help |

The dashboard refreshes every second. On non-TTY output (piped or redirected) NimGuard emits JSON Lines logs instead; the plain-text export includes `Health:` and `success … · p95 …` summary lines.

## Persistence

Persistence is disabled by default:

```dotenv
PERSISTENCE_ENABLED=true
PERSISTENCE_PATH=./nimguard-state.json
```

NimGuard writes metrics, adaptive rate state, and dispatch timestamps on graceful shutdown. It does not persist queued or in-flight requests or an active cooldown.

## Development

```bash
npm test
npm run lint
```

No build step is required. Tests use Node.js `node:test` and a mock NVIDIA-compatible upstream.

## Limitations

- Client disconnect cancellation depends on Node.js undici behavior.
- Multi-key and distributed scheduling are not implemented.
- Response caching and request deduplication are not implemented.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Technical decisions](docs/DECISIONS.md)
- [Roadmap](docs/ROADMAP.md)
- [Troubleshooting](docs/TROUBLESHOOTING.md)
- [Changelog](CHANGELOG.md)

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).
