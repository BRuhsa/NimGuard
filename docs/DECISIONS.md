# Technical decisions

## Node.js

NimGuard uses Node.js 18 or newer and the standard library.

The proxy core has no runtime dependencies. Native `http`, `https`, `fetch`, `node:test`, and `node:assert` cover the proxy and test suite.

The interactive terminal dashboard is built with Ink and React (`ink` and `react` in `package.json`). They are the only runtime dependencies and are installed with `npm install`.

## Separate rate limiting and concurrency

The RPM limiter controls dispatch frequency. The concurrency gate controls active upstream requests.

This keeps queue pressure and provider throughput visible and independently configurable.

## Rolling window

NimGuard uses a 60-second rolling window with minimum interval pacing.

The rolling window avoids boundary bursts. Interval pacing keeps parallel client requests from dispatching together.

## Bounded retries

HTTP 429 responses and transient upstream errors use bounded retries.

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

The interactive dashboard uses Ink and React so layout, resize handling, live updates, and keyboard input are owned by a tested component renderer rather than handwritten ANSI cursor code. Text and JSON log modes do not instantiate the TUI.
