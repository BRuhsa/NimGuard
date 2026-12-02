# NimGuard TUI Redesign — Agent Brief & Persistent Work Checklist

> **Purpose:** This file is the source of truth for implementing NimGuard's TUI redesign. Read it at the start of every agent session, update the checklists as work is verified, and leave a useful handoff note before ending a session.
>
> **Design target:** A purpose-built, btop-inspired operations console: dense but readable, dark graphite surfaces, restrained amber accents, muted borders, compact metric panels, and useful time-series visualizations.
>
> **Important:** This is a visual and usability redesign, not permission to rewrite NimGuard's backend or change its runtime behavior. Preserve existing functionality unless a change is explicitly required and justified.

---

## 0. Agent operating instructions

When working from this brief:

1. **Read this entire file first**, especially the current status, project guardrails, and handoff notes.
2. Inspect the repository before editing. Identify the language/toolchain, Ratatui version, application entry point, render loop, state model, event loop, existing widgets, tests, and current key bindings.
3. Treat the codebase as authoritative for actual metrics, semantics, and behavior. The examples in this brief are design examples, not permission to invent metrics or alter their meaning.
4. Make incremental, testable changes. Prefer reusable widgets and small layout functions over a large rewrite.
5. Preserve request dispatch, budgets, queue behavior, cooldowns, endpoint configuration, logging, and all existing controls.
6. Do not fabricate data. Do not display placeholder values as live measurements. In particular, do not render `0 ms` when latency has no samples; display `—`, `N/A`, or a clear no-samples state.
7. Keep this document current. Mark a checkbox `[x]` **only after verifying the work in the repository**. Do not check items merely because they were planned or attempted.
8. Record blockers, design decisions, changed files, test commands/results, and the next concrete task in the handoff section before ending the session.
9. If the repository differs from assumptions in this brief, adapt the implementation while preserving the design intent. Document meaningful deviations here.
10. Do not claim tests, builds, or visual checks passed unless they were actually run and their results observed.

### Session completion protocol

Before finishing a work session:

- [ ] Update the progress checklists below.
- [ ] Update **Current status** with the actual state of the work.
- [ ] Append a dated entry to **Session log**.
- [ ] Update **Next session handoff** with the single most useful next step.
- [ ] Include exact commands run and whether they passed, failed, or were not run.
- [ ] Note any known regressions, unresolved questions, or temporary compromises.

---

## 1. Product and design intent

NimGuard is a request-protection / dispatch-monitoring TUI. Its interface should feel like a mature infrastructure operations tool rather than a generic neon cyberpunk terminal or a clone of a system monitor.

### Desired visual character

- Btop-inspired multi-panel composition and information density.
- Dark graphite background rather than absolute black everywhere.
- Thin, understated panel borders.
- Warm off-white primary text and muted gray secondary text.
- Amber used selectively for highlights and chart emphasis.
- Desaturated green, orange, and red reserved for semantic states.
- Small, legible monospace labels and aligned numeric columns.
- Fine line, sparkline, or block-style charts that communicate actual data.
- Compact panels with deliberate spacing and consistent title treatment.
- A clear distinction between live values, configured limits, historical values, and unavailable values.

### What to avoid

- Do not reproduce the old pure-black / neon-cyan / saturated-green look as the dominant theme.
- Do not make every panel border bright or every number an accent color.
- Do not use decorative graphs with made-up or meaningless data.
- Do not add CPU, GPU, memory, disk, or other host metrics unless NimGuard already exposes them and they are genuinely in scope.
- Do not add image rendering or terminal graphics protocols just for decoration. This is a data-first TUI; text, charts, gauges, tables, and Braille/block glyphs are sufficient.
- Do not cram every metric onto every terminal size. Preserve readability and useful prioritization.
- Do not introduce animation that makes the dashboard blink, flicker, or consume unnecessary CPU.

---

## 2. Visual reference and target composition

The user supplied a system-monitor TUI screenshot as the visual reference. Its defining characteristics are:

- Multiple rectangular panels with thin neutral borders.
- Small labels integrated with panel borders.
- Time-series graphs occupying meaningful areas.
- Compact tables and metric summaries.
- Muted gray text with restrained amber / yellow highlights.
- A practical, information-dense terminal layout.

Use the supplied screenshot as a **style reference**, not as a literal panel-for-panel template. NimGuard should expose request-guard information, not general machine statistics.

### Preferred wide-screen composition

At wide terminal dimensions, aim for this structure:

```text
┌─ NIMGUARD ─────────────────────────────── vX.Y.Z ─────────────────────────┐
│ ● HEALTHY   Dispatching normally              API 127.0.0.1:8765/v1      │
├──────────────────────────────────────────────────────────────────────────┤
│                                                                          │
│  ┌─ REQUEST RATE ─────────────────────────┐ ┌─ BUDGETS ────────────────┐ │
│  │                                        │ │ Rate        12 / 30 RPM │ │
│  │             rolling rate graph         │ │ [proportional gauge]    │ │
│  │                                        │ │ In-flight      2 / 5    │ │
│  │  current / peak / time window           │ │ [proportional gauge]    │ │
│  └────────────────────────────────────────┘ │ Queue          3 / 30   │ │
│                                               │ [proportional gauge]   │ │
│                                               └────────────────────────┘ │
│                                                                          │
│  ┌─ REQUEST ACTIVITY ─────────────────────┐ ┌─ LATENCY ────────────────┐ │
│  │ Attempts         ...  Completed    ... │ │ P50 ...   P95 ...       │ │
│  │ Failures         ...  Retries      ... │ │ P99 ...                 │ │
│  │ HTTP 429         ...  Queue rejects...│ │ rolling latency graph  │ │
│  └────────────────────────────────────────┘ └──────────────────────────┘ │
│                                                                          │
│  ┌─ RECENT EVENTS / LOGS ──────────────────────────────────────────────┐ │
│  │ TIME       LEVEL / TYPE       MESSAGE                      RESULT   │ │
│  │ ...        ...                ...                           ...      │ │
│  └─────────────────────────────────────────────────────────────────────┘ │
├──────────────────────────────────────────────────────────────────────────┤
│ q Quit   p Pause   c Clear logs   r Refresh   ? Help                     │
└──────────────────────────────────────────────────────────────────────────┘
```

This is a conceptual layout, not a pixel-perfect requirement. Use only fields and metrics the application can actually provide. If the existing application has different naming or semantics, preserve them and adapt the presentation.

### Layout priorities

1. **Header:** overall system/dispatch health, product/version, and endpoint or key connection detail.
2. **Request rate:** the primary historical graph; show useful current/peak values when available.
3. **Budgets:** configured capacity and current consumption for rate, concurrency, and queue. Make the distinction between configured maximum and current use obvious.
4. **Request activity:** attempts, completions, failures, retries, HTTP 429s, queue rejections, cooldowns, or other existing counters.
5. **Latency:** P50/P95/P99 and trend only if valid measurements exist.
6. **Recent events/logs:** recent operational messages, with timestamps and severity/type where supported.
7. **Footer:** essential key bindings only; full help can contain less common actions.

### Layout proportions (guidance)

For a wide terminal, a reasonable starting point is:

- Header: 3–4 rows, depending on current header content.
- First main row: request-rate graph about 60%, budgets about 40%.
- Second main row: activity and latency approximately balanced, adjusted for actual data density.
- Recent events/logs: full width, with enough height to show several lines.
- Footer: 1–2 rows.

Do not hard-code proportions if the available dimensions or contents make them impractical. Use Ratatui's layout constraints and calculate from the current terminal `Rect`.

---

## 3. Color and typography specification

Start with this palette, then tune it against the actual terminal and supported color backends. Centralize the theme so colors are not scattered through widget code.

| Token | Suggested hex | Intended use |
|---|---:|---|
| Background | `#16171D` | Main background / base surface |
| Panel surface | `#1B1D23` | Optional subtle panel distinction |
| Border | `#77746C` | Neutral panel borders |
| Primary text | `#C9C4B8` | Main labels and values |
| Muted text | `#888B9B` | Secondary labels, timestamps, hints |
| Amber | `#D5AD65` | Selected panel, key values, chart highlight |
| Healthy | `#91B58A` | Healthy/available state |
| Warning | `#D28A55` | Approaching limits / caution |
| Critical | `#CE7774` | Errors / critical state |

### Color rules

- Use amber as an accent, not as the default color for every value.
- Use semantic colors consistently. A healthy state should not change color arbitrarily between panels.
- Keep muted text readable; do not use low-contrast gray for essential information.
- Use neutral borders for normal panels. Use the accent border for keyboard focus or a deliberate selected state, not simply because a panel is important.
- Do not communicate status by color alone; include a label, symbol, or numeric value.
- If terminal color capability is limited, degrade gracefully to a readable palette.

### Typography and alignment rules

- Use the terminal's monospace grid as a layout tool: align numeric columns and units.
- Use bold primarily for values and panel headings, not every label.
- Use muted styles for supporting information, not for values users must monitor.
- Keep units visible (`RPM`, `ms`, `%`, `queued`, etc.).
- Avoid truncating important counters. Make layout responsive or abbreviate labels deliberately.
- Do not rely on italic styling to distinguish all secondary text.
- Prefer a small, consistent set of text styles over per-widget decoration.

### Glyph and graph rules

- Prefer portable Unicode glyphs with known fallback behavior.
- Consider `▁▂▃▄▅▆▇█`, `░▒▓█`, or Braille plots for compact charts, but test in the terminal environments the project supports.
- Ensure the unfilled portion of each gauge is visibly different from the filled portion.
- **Never show a full-looking gauge when utilization is zero.**
- Ensure progress is proportional to the actual value and clamp safely to the configured maximum.
- For very small values, consider a minimum visible marker only if the textual percentage remains truthful.
- Avoid Unicode glyph combinations that cause column-width inconsistencies.

---

## 4. Data and metric semantics

Before implementing graphs or summary widgets, inspect the existing state and determine precisely what each metric means.

### Required safeguards

- Do not conflate allowed rate, configured RPM limit, current RPM, and rolling-window count.
- Do not conflate in-flight concurrency with total completed requests.
- Do not conflate queued requests with queue capacity.
- Do not treat a missing sample as a numeric zero.
- Do not compute latency percentiles from insufficient or differently scoped data without documenting the semantics.
- Do not reset counters or alter their lifetime when only changing presentation.
- Do not create a new metric collection path if a valid existing data source is available.
- Avoid expensive per-request UI work. Prefer aggregation into time buckets or bounded history buffers.

### Empty and unavailable states

Provide explicit states for the following conditions where applicable:

- Healthy but idle: `Listening · no traffic` or equivalent.
- No latency samples: `—` / `No samples`.
- No recent events: `No events recorded yet`.
- Initializing: `Initializing…` or the existing startup state.
- Paused: clear paused state and explain what is paused.
- Disconnected / backend unavailable: visible warning or error, not a silent blank panel.
- Over limit / rejected requests: visible warning or critical state based on existing semantics.

An empty state should use available space deliberately and explain what the panel will show. It should not be represented by a large unexplained black rectangle or fabricated sample data.

---

## 5. Ratatui implementation guidance

Use the widgets already provided by the project's Ratatui version where practical. Verify the exact version and APIs before coding; do not assume current documentation matches the dependency in the repository.

| UI element | Likely Ratatui primitive | Notes |
|---|---|---|
| Panel frame/title | `Block` | Centralize border, title, padding, and focus styling |
| Request history | `Sparkline` or `Chart` | Use bounded, time-bucketed real samples |
| Latency history | `Sparkline` or `Chart` | Handle no-sample state honestly |
| Budget utilization | `Gauge` or `LineGauge` | Proportional, clearly empty at zero |
| Activity metrics | Custom widget, `Table`, or composed `Paragraph`s | Align columns and avoid long wrapped text |
| Recent events | `Table`, `List`, or current log widget | Preserve existing ordering/filter/clear behavior |
| Status indicator | Styled `Span` / composed text | Symbol plus explicit status label |
| Layout | Nested `Layout` constraints | Responsive to terminal `Rect` |

### Reusable component direction

Prefer small, testable helpers/widgets such as:

- A shared panel/block builder that applies the theme and title style.
- A reusable metric cell/row/grid that aligns labels, values, and units.
- A budget gauge component that receives current value and capacity.
- A bounded time-series model / sparkline adapter.
- A reusable empty-state renderer.
- A status badge or status-line component.

These are conceptual component boundaries. Follow the existing repository's architecture and naming conventions instead of forcing this exact structure.

### Rendering and performance

- Keep application state and data collection separate from widget rendering.
- Keep history buffers bounded; do not accumulate an unlimited number of samples.
- Aggregate traffic into appropriate time buckets for graphs.
- Make rendering cadence configurable or consistent with the existing event loop. A few renders per second is a reasonable starting point for a live dashboard, but measure rather than blindly increasing refresh frequency.
- Do not perform expensive calculations or blocking I/O during the draw call.
- Avoid unnecessary redraws and high-frequency blinking.
- Ensure terminal resize is handled without panic, clipping, or invalid layout constraints.
- Preserve graceful terminal restoration on exit and on errors.

### Image protocol decision

Do **not** add `ratatui-image` solely for this redesign. It is not needed for a metrics dashboard. Use native Ratatui widgets, line charts, sparklines, portable Unicode, and tables. Reconsider image support only if a genuine product requirement appears.

---

## 6. Responsive behavior

The exact breakpoints should be validated against the current dashboard and actual minimum supported terminal dimensions. Use these as initial targets:

| Terminal width | Suggested behavior |
|---|---|
| `>= 120` columns | Full multi-panel composition; side-by-side charts and metrics |
| `80–119` columns | More compact two-column or selectively stacked layout; reduce secondary labels |
| `< 80` columns | Single-column or tabbed/section-focused layout; never allow critical values to be silently clipped |

Also consider terminal height:

- At normal heights, show the main panels and a useful recent-events area.
- At shorter heights, shrink graph history/secondary panels before hiding critical status and key metrics.
- At very short heights, provide a deliberate compact mode or prioritize the most important sections.
- Ensure panel titles and borders do not consume a disproportionate amount of a small terminal.

Do not silently truncate important values, endpoint information, error messages, or key bindings. If a section cannot fit, use a clear compact representation or a deliberate alternate layout.

---

## 7. Interaction, key bindings, and usability

Inspect and preserve current key bindings. The examples below are presentation examples only; do not change keys without checking the implementation and avoiding conflicts.

### Footer

Show only the most useful controls, for example:

```text
[q] Quit   [p] Pause   [c] Clear logs   [r] Refresh   [?] Help
```

Move less frequently used controls into a help view. Clearly distinguish uppercase and lowercase bindings where they behave differently (for example `p` versus `P`).

### Focus and selection

- If panels are navigable, make focus visible with an accent border/title or equivalent.
- If the dashboard is passive, do not invent fake navigation or focus states for decoration.
- Focus styling must not be confused with system health.
- Ensure keyboard navigation, if present, remains usable at compact terminal sizes.

### Logs and events

- Preserve existing log semantics, ordering, clear behavior, and error details.
- Do not silently discard information in the name of visual polish.
- Where supported, show timestamp, level/type, message, and relevant outcome.
- Ensure long messages are wrapped, clipped with an obvious indication, or viewable through existing detail/help interactions.
- Differentiate an empty log from an unavailable log source.

### Error feedback

- Make connection failures, backend failures, rate-limit warnings, and rendering errors distinguishable.
- Prefer clear actionable wording over unexplained colors or symbols.
- Avoid hiding errors in a low-contrast log line when they materially affect operation.

---

## 8. Project guardrails — inspect and preserve

Before implementation, identify and document the current behavior of the following:

- [ ] Request dispatch and completion flow.
- [ ] Rate-limit / RPM budget calculation and rolling window.
- [ ] In-flight concurrency accounting.
- [ ] Queue capacity and queue rejection behavior.
- [ ] Retry behavior and retry counters.
- [ ] Cooldown behavior and clear-cooldown control, if present.
- [ ] Endpoint and status URL display/configuration.
- [ ] Health state calculation and transitions.
- [ ] Latency sampling and percentile calculation, if present.
- [ ] Logging/event generation, ordering, and clearing.
- [ ] Existing keyboard bindings and help behavior.
- [ ] Terminal startup, panic/error handling, resize behavior, and restoration.

The checklist above is an **inspection checklist**. Mark an item only after the behavior is located and understood. If any item is absent from the codebase, record it as `Not implemented` rather than assuming it exists.

---

## 9. Phased implementation plan and persistent checklist

Use the phases in order unless repository inspection reveals a dependency that requires a different sequence. Update these boxes as work is completed and verified.

### Phase 0 — Repository reconnaissance

- [ ] Identify the application entry point and TUI module structure.
- [ ] Record Rust edition, Ratatui version, Crossterm/backend version, and relevant dependencies.
- [ ] Locate the render loop, event loop, state model, and data sources.
- [ ] Inventory current panels and all displayed metrics.
- [ ] Inventory current keyboard bindings and interactions.
- [ ] Identify existing tests and build/lint/format commands.
- [ ] Record supported terminal sizes/backends, if known.
- [ ] Map existing behavior using the guardrail checklist in Section 8.
- [ ] Record any gaps between this brief and the actual repository.

**Deliverable:** A short repository map and an implementation plan grounded in the codebase.

### Phase 1 — Design foundation

- [ ] Add a centralized theme/palette module or extend the existing theme system.
- [ ] Define reusable text styles (heading, primary value, label, muted metadata, warning, critical).
- [ ] Define shared panel/block styling.
- [ ] Define consistent border/focus/status rules.
- [ ] Verify palette contrast in a real terminal or representative terminal emulator.
- [ ] Add a graceful fallback for limited color support if the project supports such terminals.

**Deliverable:** A coherent visual system that can be applied consistently to all panels.

### Phase 2 — Layout redesign

- [ ] Redesign the header hierarchy: product/version, health, dispatch state, endpoint/key connection information.
- [ ] Implement the wide-screen multi-panel composition.
- [ ] Allocate the primary graph and budget panel according to actual content needs.
- [ ] Implement balanced activity and latency panels where the underlying data exists.
- [ ] Integrate recent events/logs as a purposeful full-width or otherwise useful panel.
- [ ] Redesign the footer to show essential shortcuts only.
- [ ] Ensure panel titles, padding, borders, and spacing are consistent.
- [ ] Ensure no important metrics are clipped or wrapped awkwardly at the target wide size.

**Deliverable:** A coherent wide-screen dashboard matching the design direction.

### Phase 3 — Metrics and visualizations

- [ ] Correct budget gauges so zero utilization appears empty and all readings are proportional.
- [ ] Verify gauge values are clamped and handle zero/invalid capacities safely.
- [ ] Add a bounded rolling request-rate history from real application data, if available.
- [ ] Render request-rate history using `Sparkline`, `Chart`, or a suitable custom widget.
- [ ] Add latency percentiles and trend only if valid latency samples are available.
- [ ] Display unavailable latency as `—` / `N/A`, not `0 ms`.
- [ ] Redesign activity counters as aligned metric groups/table cells.
- [ ] Add explicit units and distinguish current values from configured limits.
- [ ] Ensure all graph axes/time windows and aggregation semantics are understandable.
- [ ] Verify no graph is populated with fabricated or static demo data in production.

**Deliverable:** Accurate, readable metrics and useful historical visualizations.

### Phase 4 — Empty, loading, warning, and error states

- [ ] Add a meaningful healthy-but-idle state.
- [ ] Add explicit no-samples states for metrics that require samples.
- [ ] Add an empty recent-events/logs state.
- [ ] Add or refine startup/initializing state.
- [ ] Add or refine paused state.
- [ ] Make disconnected/backend-unavailable state conspicuous and understandable.
- [ ] Make warnings and critical states semantically distinct.
- [ ] Ensure visual state does not rely on color alone.
- [ ] Check that state transitions update the correct panels without stale messages.

**Deliverable:** The dashboard remains informative and trustworthy when idle, starting, paused, degraded, or failing.

### Phase 5 — Responsive and interaction polish

- [ ] Implement a wide layout for approximately 120+ columns.
- [ ] Implement a compact layout for approximately 80–119 columns.
- [ ] Implement a narrow layout below approximately 80 columns.
- [ ] Handle short terminal heights deliberately.
- [ ] Verify resize behavior and avoid panics/invalid constraints.
- [ ] Preserve every existing keyboard binding and its behavior.
- [ ] Improve footer labels and key capitalization clarity.
- [ ] Update/help screen to reflect actual controls.
- [ ] Add focus styling only for genuinely selectable panels.
- [ ] Verify long endpoint values, counters, and log messages have acceptable overflow behavior.

**Deliverable:** A usable dashboard at multiple terminal sizes, with clear interactions and no accidental behavior changes.

### Phase 6 — Performance and code quality

- [ ] Keep metric history bounded.
- [ ] Aggregate graph samples efficiently.
- [ ] Keep blocking I/O and expensive calculations out of rendering code.
- [ ] Avoid unnecessary redraws and decorative high-frequency animation.
- [ ] Verify sampling and render cadences are appropriate for actual workload.
- [ ] Factor repeated layout/styling into appropriate reusable helpers/widgets.
- [ ] Keep state, data collection, and rendering concerns reasonably separated.
- [ ] Remove obsolete rendering code only after verifying it is unused.

**Deliverable:** A maintainable implementation with predictable rendering cost.

### Phase 7 — Verification and finishing

- [ ] Run formatter (for Rust, usually `cargo fmt --check` after formatting).
- [ ] Run relevant unit and integration tests.
- [ ] Run `cargo check` or the repository's equivalent.
- [ ] Run Clippy or the repository's configured linter where available.
- [ ] Run the application in a real terminal if possible.
- [ ] Inspect the dashboard at wide, medium, and narrow widths.
- [ ] Inspect idle, active, warning, failure, and no-samples states where reproducible.
- [ ] Verify gauges and graph values against known/test data.
- [ ] Verify terminal restoration after normal exit and an error/panic path where feasible.
- [ ] Check for regressions in request dispatch, limits, queueing, retries, cooldowns, and logs.
- [ ] Update this brief and add a final session log entry.

**Deliverable:** A tested redesign with known limitations clearly recorded.

---

## 10. Acceptance criteria

The redesign is ready for review when all applicable criteria below are satisfied.

### Visual

- [ ] The dashboard reads as a graphite/amber operations console, not the old neon dashboard.
- [ ] Borders are restrained and consistent.
- [ ] Accent color is selective and semantically meaningful.
- [ ] Primary metrics are immediately scannable.
- [ ] Numeric columns and units align consistently.
- [ ] The request-rate graph uses actual, bounded historical data when data exists.
- [ ] Budget gauges are proportional and never visually contradict their values.
- [ ] Panels use space intentionally; idle panels do not look accidentally unfinished.
- [ ] No important activity metric is truncated at the target wide layout.

### Correctness and trustworthiness

- [ ] Every displayed value comes from a real application source or is explicitly identified as configured/static metadata.
- [ ] Missing data is not represented as zero.
- [ ] Graphs and percentiles have documented/understood time windows and aggregation semantics.
- [ ] Request processing and budget behavior are unchanged by the presentation work.
- [ ] Existing counters and logs retain their meaning.

### Usability

- [ ] Idle, loading, paused, warning, error, and no-samples states are understandable.
- [ ] Essential key bindings are visible and accurate.
- [ ] Existing key bindings continue to work.
- [ ] Responsive layouts preserve the most important information.
- [ ] Resize and terminal shutdown behavior remain robust.

### Engineering

- [ ] Shared styles/widgets are reused where it improves consistency.
- [ ] Metric buffers are bounded.
- [ ] Rendering does not perform blocking work.
- [ ] Relevant formatter, build, test, and lint checks have been run and results recorded.
- [ ] Remaining known issues are documented below.

---

## 11. Current status

**Overall status:** `NOT STARTED — repository not yet inspected`

**Current phase:** `Phase 0 — Repository reconnaissance`

**Last verified commit / revision:** `Unknown — fill in after repository inspection`

**Last updated:** `Not yet started`

### Status legend

- `NOT STARTED` — not investigated or implemented.
- `IN PROGRESS` — work has begun but is not complete/verified.
- `BLOCKED` — cannot proceed; explain the blocker.
- `DONE` — implemented and verified against the relevant acceptance criteria.
- `NOT APPLICABLE` — genuinely does not apply; explain why.

### Verified completed work

_No work is marked complete yet. The agent must inspect the repository and verify each item before checking it off._

### Known gaps / blockers

- None recorded yet. Add concrete findings here.

### Decisions and deviations

- Target visual style is btop-inspired, not a literal btop clone.
- Target palette is graphite + restrained amber with semantic green/orange/red.
- `ratatui-image` is not part of the planned implementation because native text and chart widgets fit the product.
- The wide-screen layout is a starting point; adapt it to the actual terminal geometry and available metrics.
- Add any future deviations with a short rationale and date.

---

## 12. Session log

Append newest entries at the bottom. Keep entries concise but specific enough for a new agent session to resume without relying on chat history.

### Session entry template

```text
### YYYY-MM-DD — Session N

**Status:** IN PROGRESS / BLOCKED / DONE
**Phase:** Phase N — Name
**Repository revision:** commit hash or working-tree description

**Inspected:**
- ...

**Changed files:**
- `path/to/file` — what changed and why

**Checklist items completed:**
- [x] ... (only if verified)

**Commands and results:**
- `command` — PASS / FAIL / NOT RUN; include useful output/context

**Visual verification:**
- terminal size(s), state(s), and result; or NOT RUN with reason

**Known issues / risks:**
- ...

**Next step:**
- One concrete task to perform next
```

### Session entries

_No sessions recorded yet._

---

## 13. Next session handoff

**Next agent action:** Inspect the repository and complete Phase 0. Do not start a broad UI rewrite before understanding the existing state model, render/event loop, Ratatui version, metrics, and keyboard behavior.

**Files/areas to inspect first:**

- Repository root and project README.
- `Cargo.toml` and lockfile (or equivalent dependency manifests).
- TUI/application entry point.
- Current rendering/layout module(s).
- Application state and metric structs.
- Event loop and terminal backend initialization/restoration.
- Request dispatch / budget / queue / cooldown state sources.
- Logging and existing keyboard handling.
- Current tests and CI workflows.

**Do not forget:** Update this file before ending the next session. Check off only work that has actually been verified.

---

## 14. Final instruction to the coding agent

Implement the redesign in the existing NimGuard codebase, incrementally and with minimal behavioral risk. The result should feel like a compact, professional operations console inspired by the supplied system-monitor reference: muted graphite surfaces, restrained amber highlights, thin borders, aligned tables, accurate proportional gauges, and useful time-series graphs.

The most important outcomes are **readability, truthful metrics, useful information hierarchy, responsive behavior, and preservation of existing functionality**. Visual polish must never make the displayed operational data less accurate or less useful.

Start with repository reconnaissance. Then work through the phases, keep this checklist updated, run the available checks, and leave a precise handoff for the next session.
