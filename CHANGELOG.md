# Changelog

All notable changes to this repository are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this
project adheres to Semantic Versioning where applicable.

## [Unreleased]

### Added

- nimvidia-limiter MVP: rate-limit-aware local API proxy for NVIDIA NIM
  - `src/config.js` — configuration loading and validation
  - `src/logger.js` — structured JSON logging (no secrets/prompts)
  - `src/scheduler.js` — rolling-window rate limiter, concurrency gate,
    bounded FIFO queue, drain timer
  - `src/retry.js` — retry policy, 429 cooldown, bounded backoff + jitter
  - `src/adaptive.js` — conservative adaptive rate control
  - `src/upstream.js` — upstream API client with streaming support
  - `src/metrics.js` — in-process metrics collector
  - `src/persistence.js` — optional state persistence (JSON)
  - `src/proxy.js` — OpenAI-compatible HTTP proxy server with streaming
  - `src/index.js` — application entry point with graceful shutdown
- `tests/mock-upstream.js` — mock upstream server for testing
- `tests/scheduler.test.js` — scheduler unit tests (3 tests)
- `tests/retry.test.js` — retry unit tests (11 tests)
- `tests/adaptive.test.js` — adaptive rate control unit tests (8 tests)
- `tests/proxy.test.js` — proxy integration tests (8 tests)
- `docs/ARCHITECTURE.md` — system architecture
- `docs/DECISIONS.md` — technical decisions
- `docs/ROADMAP.md` — planned improvements
- `docs/TROUBLESHOOTING.md` — common issues and fixes
- `.env.example` — sanitized environment configuration template
- `package.json` — Node.js project manifest (stdlib-only)

### Changed

- `README.md` — replaced bootstrap placeholder with full project
  documentation (features, setup, configuration, usage, limitations)
- `AGENTS.md` — replaced bootstrap skeleton with verified agent instructions
- `.gitignore` — added Node.js, state, and secret file rules
- `docs/DECISIONS.md` — expanded with stack selection and key technical
  decisions

### Fixed

- Scheduler queue drain now scheduled via timer when interval pacing blocks
  dispatch (prevents queued requests from stalling)

## [Bootstrap]

- Repository bootstrap infrastructure (README, AGENTS.md, .gitignore,
  .gitattributes, .editorconfig, docs/DECISIONS.md, CHANGELOG.md)
- `LICENSE` — GNU General Public License v3.0
