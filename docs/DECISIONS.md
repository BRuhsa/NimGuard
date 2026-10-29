# Technical decisions

## Repository bootstrap (current)

**Decision:** Initialize `nimvidia-limiter` with repository bootstrap
infrastructure only (README, AGENTS.md, .gitignore, .gitattributes,
.editorconfig) and the existing GNU GPL v3 LICENSE. No source code, runtime,
package manager, or build tooling is added yet.

**Context:** The repository contained only a one-line `README.md` and a
`LICENSE`. The project purpose, features, and scope are undefined. Rather than
guess a tech stack or fabricate features, installation commands, or milestones,
the repository was left as an intentional bootstrap skeleton.

**Alternatives considered:**
- Adopt the Nim language based on the repository name ("nimvidia"). Rejected:
  not verified; no Nim code or tooling exists yet.
- Add a full CI workflow, lint/format/test config, and docs suite. Rejected:
  would reference nonexistent scripts and create unverified claims.

**Consequences and trade-offs:**
- New agent sessions get honest, verified information with unknowns marked
  unresolved rather than fabricated.
- No development, test, lint, or build commands exist yet; they must be added
  once a stack is chosen.

**Status:** Proposed / in effect.
