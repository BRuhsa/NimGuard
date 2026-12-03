# Troubleshooting

NimGuard v1.0.0

## NimGuard will not start

Run `target/release/nimguard.exe --help` to confirm the CLI.

If the configuration error names `NIM_API_KEY`, copy the key template and set a raw key:

```bash
cp .env.example .env
```

Do not include `Bearer ` or paste a URL into `NIM_API_KEY`.

## HTTP 502 from every request

Check the upstream and key:

```bash
curl -I https://integrate.api.nvidia.com/v1/models
curl http://127.0.0.1:8765/_/status
```

Set a valid `NIM_BASE_URL` in `.env` and verify `NIM_API_KEY`.

## HTTP 502 after `error decoding response body` or `error sending request`

These reqwest errors mean the upstream response body ended before it could be decoded, or the connection failed while the request was being sent. NimGuard classifies both as transient transport failures and retries them with bounded backoff. Look for `upstream retry scheduled` warnings and check `metrics.retries` at `/_/status`.

A final 502 means the failure continued through `MAX_RETRIES`. Check upstream availability and network stability. If large or streaming responses are cut off, increase `REQUEST_TIMEOUT_MS`; the default is 60000 ms. The proxy advertises only `Accept-Encoding: gzip` upstream because it decodes the body before forwarding it, regardless of the encodings requested by the client.

## Requests bypass the proxy

Set the client base URL to:

```text
http://127.0.0.1:8765/v1
```

Use any non-empty placeholder API key. The proxy injects `NIM_API_KEY`.

If `metrics.attempts` does not increase, the client is bypassing NimGuard.

## Requests are paced slowly

With `TARGET_RPM=30`, dispatches are spaced by about two seconds. Lower or raise `TARGET_RPM` as needed:

```bash
target/release/nimguard.exe --target-rpm 15
```

NimGuard will not dispatch above the effective RPM ceiling.

## 429 responses continue

Lower `TARGET_RPM` or `ASSUMED_RPM_CEILING`, or increase `SAFETY_MARGIN`.

Check the current effective rate:

```bash
curl http://127.0.0.1:8765/_/status
```

## HTTP 503 queue full

Raise `MAX_IN_FLIGHT` or `MAX_QUEUED`. To reject immediately when the proxy is full:

```dotenv
MAX_QUEUED=0
```

## Port already in use

Stop the existing process or choose another port:

```bash
target/release/nimguard.exe --port 9000
```

## JSON logs or no dashboard

Interactive terminals use the dashboard by default. Piped output uses JSON.

```bash
target/release/nimguard.exe --dashboard
target/release/nimguard.exe --text
target/release/nimguard.exe --json
```

## TUI rendering

The dashboard is the interactive default on a TTY. Use `--text` for scrolling lines or `--json` for machine-readable output.

Press `q`, `Esc`, or `Ctrl+C` to stop. If the terminal is too narrow or its size is unknown, use `--text` for a stable single-line log view.

## Client disconnect

The scheduler slot is released on disconnect, but upstream fetch cancellation depends on tokio abort propagation. A client may observe an abort after a delay.
