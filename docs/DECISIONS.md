# Technical decisions

## Rust

NimGuard v1.0.0 is written in Rust (edition 2021). Rust 1.70+ is required.

The proxy core uses the Rust standard library plus `tokio`, `reqwest`, `serde`, `serde_json`, `tracing`, `thiserror`, `anyhow`, `dotenvy`, `http`, and `hyper`. The interactive terminal dashboard uses `ratatui` and `crossterm`. These are pinned in `Cargo.toml`/`Cargo.lock`.

## Separate rate limiting and concurrency

The RPM limiter controls dispatch frequency. The concurrency gate controls active upstream requests.

This keeps queue pressure and provider throughput visible and independently configurable.

## Rolling window

NimGuard uses a 60-second rolling window with minimum interval pacing.

The rolling window avoids boundary bursts. Interval pacing keeps parallel client requests from dispatching together.

## Bounded retries

HTTP 429 responses and transient upstream errors use bounded retries. Interrupted request sends and truncated or otherwise undecodable response bodies are classified as connection resets so they follow the same retry policy instead of immediately becoming a 502.

Retry-After headers take priority. Otherwise NimGuard uses capped exponential backoff and jitter.

Every retry is subject to the same scheduler and RPM budget as the initial attempt.

## OpenAI-shaped errors

All local and normalized upstream errors use an OpenAI-compatible JSON envelope:

```json
{"error":{"message":"...","type":"...","param":null,"code":"..."}}
```

Success responses pass through without rewriting the body.

## Safe persistence

Persistence stores metrics, adaptive state, and dispatch timestamps.

Queued and in-flight requests are not restored because a restart cannot prove whether they reached NVIDIA NIM. Callers should resubmit those requests.

## Localhost binding

NimGuard binds to `127.0.0.1` by default.

Network binding requires an explicit `ALLOW_NETWORK_BIND=true` because NimGuard injects the NVIDIA API key into upstream requests.

## Terminal UI

The interactive dashboard uses Ratatui + crossterm so layout, resize handling, live updates, and keyboard input are handled by a tested widget system rather than handwritten ANSI cursor code. Text and JSON log modes do not instantiate the TUI.

## Scheduler implementation

The scheduler is a `Mutex`-protected struct (not a tokio actor as originally planned) with `Notify` for slot wakeups. `SlotGuard` uses `Drop` for exactly-once slot release.

## `FakeClock`

Tests use a `FakeClock` backed by `AtomicU64` for deterministic timing, replacing the JS injectable clock pattern.
