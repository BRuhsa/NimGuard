# Agent instructions

NimGuard is a local API proxy for NVIDIA NIM. It paces outbound requests and
shares one scheduler across all clients in a process. Node.js 18 or newer is
required. The proxy core uses only the Node.js standard library; the terminal
dashboard depends on Ink and React, so run `npm install` before starting.

## Project architecture and important directories

- `src/` — application source: `cli.js` (flags, config overrides, usage text),
  `terminal.js` (color policy, ANSI styling, alignment), `dashboard.js` (pinned
  terminal dashboard), `heatmap.js` (10-second request heatmap, 30-second
  dashboard display), `config.js`,
  `logger.js`, `scheduler.js`, `retry.js`, `adaptive.js`, `upstream.js`,
  `metrics.js`, `persistence.js`, `proxy.js` (HTTP surface: routing + status),
  `request.js` (per-request pipeline + exactly-once bookkeeping), `response.js`
  (response primitives), `index.js`
- `tests/` — mock-based test suite: `scheduler.test.js`, `retry.test.js`,
  `adaptive.test.js`, `proxy.test.js`, `config.test.js`, `cli.test.js`,
  `terminal.test.js`, `dashboard.test.js`, `heatmap.test.js`,
  `upstream.test.js`, `mock-upstream.js`
- `scripts/` — tooling: `check-syntax.js` (runs `node --check` per file for
  `npm run lint`, since globs are not expanded on Windows)
- `docs/` — architecture, decisions, roadmap, troubleshooting
- Root: `package.json`, `.env.example`, `.gitignore`, `.editorconfig`,
  `.gitattributes`, `LICENSE`, `README.md`, `CHANGELOG.md`

## Setup and execution commands

- `npm start` — start the proxy (requires `.env` with `NIM_API_KEY`)
- `npm start -- --help` — print CLI usage and every setting (works without `.env`)
- `npm start -- --json` — force JSON logs (default when output is piped;
  an interactive terminal gets readable text plus a startup banner)
- `npm test` — run the mock-based test suite
- `npm run lint` — syntax-check all `.js` files

Run `npm install` once (it installs Ink and React for the dashboard). Copy
`.env.example` to `.env` and set `NIM_API_KEY` before starting.

## Formatting, linting, testing, and validation requirements

- Lint: `npm run lint` (syntax check via `node --check`)
- Tests: `npm test` (mock-based, no real NVIDIA credentials needed)
- All source files must pass `node --check`
- Tests use `node:test` + `node:assert`; mock upstream server simulates NIM

## Code style and naming conventions

- 2-space indentation, UTF-8, LF line endings, final newline
- `.editorconfig` governs formatting
- All modules are ESM (`"type": "module"` in package.json)
- CamelCase for classes, camelCase for functions/variables, UPPER_CASE for
  config env var names

## Architectural constraints

- Rate limiting and concurrency control are separate concerns
- Scheduler is a singleton shared by all clients through one proxy instance
- API key is injected by the proxy; client authorization headers are replaced
- Secrets and prompts are never logged
- Binds to localhost by default; explicit opt-in for network exposure

## Dependency management rules

- The proxy core uses only the Node.js standard library
- The terminal dashboard is the only place that may use external packages:
  `ink` and `react`, pinned in `package.json` and `package-lock.json`
- Do not add dependencies just to satisfy a checklist

## Security and secret-handling rules

- Never commit real API keys; `.env` is gitignored
- `.env.example` contains placeholders only
- `NIM_API_KEY` read from environment; never hardcoded
- Authorization headers and prompt contents are never logged
- Proxy binds to `127.0.0.1` by default

## How to handle failed tests and uncertain requirements

- Never hide, delete, or weaken a failing test merely to make validation pass
- Explain test failures that existed before your changes
- Mark unknown information as unresolved rather than fabricating it
- Client-disconnect handling is best effort: the proxy releases its scheduler
  slot and cancels the upstream body, but Node.js undici abort propagation is
  not guaranteed. `tests/proxy.test.js` covers slot release; document any
  remaining abort-signal gaps rather than fabricating a fix

## Documentation update expectations

- Update documentation when commands, architecture, setup, configuration, or
  behavior changes
- Keep this file short; put detailed reference material in `docs/`

## What to avoid changing

- `LICENSE` — do not modify; it is the full GNU GPL v3 text
- Do not reset, clean, stash, checkout over, or discard user changes
- Do not create commits, push, publish, or change remotes unless explicitly
  requested