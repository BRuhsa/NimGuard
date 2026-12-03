# Architecture

NimGuard v1.0.0 is a Rust HTTP proxy for OpenAI-compatible NVIDIA NIM clients.

## Project layout

NimGuard is a Cargo workspace with two crates:

| Crate | Responsibility |
|---|---|
| `nimguard-core` | Library: scheduler, adaptive, metrics, upstream, proxy, request, retry, response, persistence, heatmap, config, logger, terminal |
| `nimguard` | Binary entry point + Ratatui terminal dashboard: argument parsing (`parse_args`), mode resolution, main loop, proxy + TUI startup, graceful shutdown, app state, `tokio::select!` event loop, all widgets |

## Request flow

1. The client sends a request to the local proxy.
2. `proxy.rs` routes status and local-only paths.
3. `request.rs` buffers the body and starts the request pipeline.
4. `scheduler.rs` applies the concurrency limit and rolling RPM window.
5. `upstream.rs` forwards the request to NVIDIA NIM.
6. `retry.rs` applies cooldown and backoff after retryable failures.
7. `adaptive.rs` adjusts the effective rate after 429 responses and successful requests.
8. `response.rs` streams or returns the final response.

## Scheduling

Rate limiting and concurrency are independent:

- The rolling window controls dispatch frequency over 60 seconds.
- The concurrency gate controls active upstream requests.
- The FIFO queue holds requests until either a dispatch slot or concurrency slot becomes available.
- Retries consume rate slots like initial attempts.

The scheduler is shared by every client connected to one NimGuard process. It is a `Mutex`-protected struct with `Notify` for slot wakeups; `SlotGuard` uses `Drop` for exactly-once slot release.

## Retries

NimGuard retries configured transient statuses (`408`, `429`, `500`, `502`, `503`, `504`) and transient transport failures, including timeouts, connection failures, interrupted sends, and response bodies that terminate before they can be decoded. It uses `Retry-After` when present, then bounded exponential backoff with jitter.

Retries stop when the attempt limit is reached or the client disconnects. Each scheduled retry emits an `upstream retry scheduled` warning with the attempt number, delay, and sanitized status or transport error; request bodies and authorization headers are not logged.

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

## Terminal UI

The interactive dashboard uses Ratatui + crossterm with a `tokio::select!` event loop (1 Hz tick + crossterm keys + mpsc log sink). Text and JSON log modes do not instantiate the TUI.

## JSON schema

All `GET /_/status` snapshot structs use `#[serde(rename_all = "camelCase")]` so the output is byte-compatible with the original Node.js implementation.
