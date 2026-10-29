# Troubleshooting

## Common failures

### Proxy won't start: "Configuration validation failed"

**Cause:** `NIM_API_KEY` is missing or set to a placeholder value.

**Fix:** Copy `.env.example` to `.env` and set `NIM_API_KEY` to your real
NVIDIA NIM API key. Then restart the proxy.

### Proxy returns HTTP 502 on all requests

**Cause:** Upstream NIM endpoint is unreachable, or the API key is invalid.

**Fix:** Verify `NIM_BASE_URL` in `.env` points to a reachable NVIDIA NIM
endpoint. Confirm your API key is valid. Check structured logs for the
upstream error details.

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

**Fix:** Lower `TARGET_RPM` and/or `ASSUMED_RPM_CEILING`. The adaptive
controller will lower the effective rate after repeated 429s and recover
gradually after sustained success. Check `GET /_/status` for the current
effective RPM.

### Client disconnects before the proxy responds

**Cause:** Known Node.js undici abort-signal limitation — aborting a fetch
before the response arrives may not reliably reject the client's promise.

**Fix:** This is a known limitation. The proxy completes the response safely
and releases concurrency slots. The client may observe a delay before the
abort error surfaces.

### Queue full (HTTP 503)

**Cause:** More requests arrived than the concurrency gate + queue can handle
at the configured rate.

**Fix:** Increase `MAX_IN_FLIGHT` and/or `MAX_QUEUED`, or lower `TARGET_RPM`
to reduce dispatch pressure. Clients should handle 503 with `Retry-After`.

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
- Node.js undici abort signal behavior may differ across Node versions; the
  project is tested on Node.js v26.
