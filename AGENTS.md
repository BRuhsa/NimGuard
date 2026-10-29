# Agent instructions

`nimguard` (nimvidia-limiter) is a lightweight local API proxy for NVIDIA NIM.
It paces outbound requests so coding agents can operate reliably within a
limited API request budget. Node.js >=18 is required; no `npm install` is
needed (stdlib-only).

## Project architecture and important directories

- `src/` — application source: `config.js`, `logger.js`, `scheduler.js`,
  `retry.js`, `adaptive.js`, `upstream.js`, `metrics.js`, `persistence.js`,
  `proxy.js`, `index.js`
- `tests/` — mock-based test suite: `scheduler.test.js`, `retry.test.js`,
  `adaptive.test.js`, `proxy.test.js`, `mock-upstream.js`
- `docs/` — architecture, decisions, roadmap, troubleshooting
- Root: `package.json`, `.env.example`, `.gitignore`, `.editorconfig`,
  `.gitattributes`, `LICENSE`, `README.md`, `CHANGELOG.md`

## Setup and execution commands

- `npm start` — start the proxy (requires `.env` with `NIM_API_KEY`)
- `npm test` — run the mock-based test suite
- `npm run lint` — syntax-check all `.js` files

No `npm install` is required. Copy `.env.example` to `.env` and set
`NIM_API_KEY` before starting.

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

- No external runtime dependencies (Node.js stdlib only)
- Do not add dependencies just to satisfy a checklist
- `package.json` has no `dependencies`; only `"type": "module"` and `engines`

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
- The client-disconnection test has a known Node.js undici abort-signal
  limitation; document rather than fabricate a fix

## Documentation update expectations

- Update documentation when commands, architecture, setup, configuration, or
  behavior changes
- Keep this file short; put detailed reference material in `docs/`

## What to avoid changing

- `LICENSE` — do not modify; it is the full GNU GPL v3 text
- Do not reset, clean, stash, checkout over, or discard user changes
- Do not create commits, push, publish, or change remotes unless explicitly
  requested