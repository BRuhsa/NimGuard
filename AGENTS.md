# Agent instructions

`nimvidia-limiter` is in its initial bootstrap phase. There is no source code,
no runtime, and no configured tooling yet. Treat this repository as a skeleton
until a stack and scope are established.

## Project architecture and important directories

- Repository root: license + README only. No `src/`, `lib/`, or app directories
  exist yet.
- `docs/` — project continuity documents (create only when they provide genuine
  value; do not write filler).
- No source directories, package manager files, or config files exist yet.

## Setup and execution commands

None verified yet. Do not invent or run installation/build commands until a
stack is chosen and a `package manager` / build system is configured.

## Formatting, linting, testing, and validation requirements

None configured yet. Do not add duplicate formatters, linters, or test
frameworks. When tooling is added, prefer a single maintained tool per concern.

## Code style and naming conventions

None established yet. Follow existing project conventions once code exists; use
`.editorconfig` for indentation, encoding, and line endings.

## Architectural constraints

None established yet.

## Dependency management rules

- Do not add dependencies just to satisfy a checklist.
- Preserve existing working versions unless an upgrade is necessary and justified.
- Never regenerate or replace a lockfile without understanding the package
  manager and expected dependency changes.

## Security and secret-handling rules

- Never commit real API keys, passwords, tokens, private certificates, or
  production credentials.
- Provide a sanitized `.env.example` (placeholders only) if environment
  variables are ever needed; never real credentials.
- Ensure local secret files are ignored via `.gitignore`.

## How to handle failed tests and uncertain requirements

- Never hide, delete, or weaken a failing test merely to make validation pass.
- Explain test failures that existed before your changes.
- Mark unknown information as unresolved rather than fabricating it.

## Documentation update expectations

- Update documentation when commands, architecture, setup, configuration, or
  behavior changes.
- Keep this file short enough to remain useful in every session.
- Put detailed reference material in `docs/` instead of duplicating it here.

## What to avoid changing

- `LICENSE` — do not modify; it is the full GNU GPL v3 text.
- Do not reset, clean, stash, checkout over, or discard user changes.
- Do not create commits, push, publish, or change remotes unless explicitly
  requested.
