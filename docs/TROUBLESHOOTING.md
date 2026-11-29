# Troubleshooting

## NimGuard will not start

Run `npm start -- --help` to confirm the CLI.

If startup fails with `ERR_MODULE_NOT_FOUND: Cannot find package 'react'` (or `'ink'`), the dashboard dependencies are missing. Install them from the repository root:

```bash
npm install
```

If the configuration error names `NIM_API_KEY`, copy the key template and set a raw key:

```bash
cp .env.example .env
```

Do not include `Bearer ` or paste a URL into `NIM_API_KEY`.

When running a globally linked `nimguard` from another directory, NimGuard looks for `.env` in the current directory first and then in the install directory. Use `--env-file <path>` to point at a specific file.

## HTTP 502 from every request

Check the upstream and key:

```bash
curl -I https://integrate.api.nvidia.com/v1/models
curl http://127.0.0.1:8765/_/status
```

Set a valid `NIM_BASE_URL` in `.env` and verify `NIM_API_KEY`.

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
npm start -- --target-rpm 15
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
npm start -- --port 9000
```

## JSON logs or no dashboard

Interactive terminals use the dashboard by default. Piped output uses JSON.

```bash
npm start -- --dashboard
npm start -- --text
npm start -- --json
```

## TUI rendering

The dashboard is the interactive default on a TTY. Use `--text` for scrolling lines or `--json` for machine-readable output.

Press `q`, `Esc`, or `Ctrl+C` to stop. If the terminal is too narrow or its size is unknown, use `--text` for a stable single-line log view.

## Client disconnect

The scheduler slot is released on disconnect, but upstream fetch cancellation depends on Node.js undici behavior. A client may observe an abort after a delay.
