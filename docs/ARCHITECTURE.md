# Architecture

NimGuard is a Node.js HTTP proxy for OpenAI-compatible NVIDIA NIM clients.

## Request flow

1. The client sends a request to the local proxy.
2. `proxy.js` routes status and local-only paths.
3. `request.js` buffers the body and starts the request pipeline.
4. `scheduler.js` applies the concurrency limit and rolling RPM window.
5. `upstream.js` forwards the request to NVIDIA NIM.
6. `retry.js` applies cooldown and backoff after retryable failures.
7. `adaptive.js` adjusts the effective rate after 429 responses and successful requests.
8. `response.js` streams or returns the final response.

## Modules

| Module | Responsibility |
|---|---|
| `cli.js` | Argument parsing and CLI help |
| `config.js` | Environment loading and validation |
| `proxy.js` | HTTP routes and local responses |
| `request.js` | Per-request lifecycle and retry pipeline |
| `scheduler.js` | FIFO queue, concurrency gate, and RPM pacing |
| `retry.js` | Retry policy and cooldown |
| `adaptive.js` | Effective rate adjustments |
| `upstream.js` | NVIDIA NIM transport and path handling |
| `response.js` | JSON and streaming response primitives |
| `metrics.js` | Counters and latency samples |
| `persistence.js` | Optional JSON state file |
| `logger.js` | Text or JSON logging |
| `terminal.js`, `dashboard.js`, `ink-dashboard.js`, `heatmap.js` | Terminal output and Ink TUI |

## Scheduling

Rate limiting and concurrency are independent:

- The rolling window controls dispatch frequency over 60 seconds.
- The concurrency gate controls active upstream requests.
- The FIFO queue holds requests until either a dispatch slot or concurrency slot becomes available.
- Retries consume rate slots like initial attempts.

The scheduler is shared by every client connected to one NimGuard process.

## Retries

NimGuard retries 429 and configured transient errors. It uses `Retry-After` when present, then bounded exponential backoff with jitter.

Retries stop when the attempt limit is reached or the client disconnects.

## Adaptive control

The effective RPM starts at `TARGET_RPM` and never exceeds the effective ceiling:

```text
effective ceiling = ASSUMED_RPM_CEILING * (1 - SAFETY_MARGIN)
```

Repeated 429 responses lower the effective RPM. Sustained successful requests raise it gradually.

## Metrics

`GET /_/status` returns:

- `config`: effective limits and listen settings
- `scheduler`: queue depth, in-flight count, cooldown, and scheduler counters
- `adaptive`: current and configured RPM values
- `metrics`: attempts, completions, failures, abandoned requests, 429s, retries, and latency

Every attempted request is accounted for once:

```text
attempts = completions + failures + abandoned
```

## Persistence

When enabled, NimGuard writes this state on graceful shutdown:

- Metrics and latency samples
- Adaptive controller state
- Dispatch timestamps

It does not write queued requests, in-flight requests, or an active cooldown.

The state file defaults to `./nimguard-state.json`.

## Security

- `NIM_API_KEY` is injected upstream.
- Client authorization headers are replaced.
- Keys and prompt contents are not logged.
- Loopback binding is the default.
- External binding requires `ALLOW_NETWORK_BIND=true`.
