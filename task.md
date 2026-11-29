# Task: TUI visual redesign (Concept A — "Control Room")

Goal: redesign the Ink dashboard (`src/ink-dashboard.js`) into a box-heavy,
high-contrast "control room" layout while keeping all existing behavior
(key bindings, pause, clear logs, refresh, narrow-mode stacking) and all
exported helpers intact.

## Checklist

- [x] Header: double border, title + subtitle left, health badge + uptime right, endpoints grouped below
- [x] Stat strip: pressure bars with explicit units (Rate RPM, In flight, Queue, Success, p95)
- [x] Thin dim dividers between major sections
- [x] Main body: Live state panel + Requests/sec heatmap side-by-side on wide, stacked on narrow
- [x] Collapsed empty states for Recent requests / Recent logs
- [x] Semantic colors: green=ok, yellow=warning, red=critical, cyan=primary, gray=muted
- [x] Paused indicator (`⏸ PAUSED` chip in header + `⏸ paused · p resume` in footer)
- [x] Footer: clock + key hints (q quit · p pause · c clear · r refresh · h help)
- [x] Keep test-required strings: "NimGuard v", "X / Y RPM", "Live state", "Requests / sec", "Recent logs", "q quit"
- [x] Keep exports: NimGuardApp, formatDuration, formatCooldown, sparkline, percentile, healthStatus, shouldQuitInput
- [x] `npm run lint` passes — "Syntax check passed for 33 file(s)"
- [x] `npm test` passes — 145 tests, 145 pass, 0 fail
- [x] Rendered frames via ink-testing-library as visual evidence (populated, empty, paused)

## Implementation notes

- Only `src/ink-dashboard.js` was rewritten. `src/dashboard.js` (plain-text
  fallback + Ink host) is untouched; all key bindings and callbacks work as before.
- Layout quirks handled (same as before): numeric `width: columns` instead of
  `'100%'` so `flexGrow` spacers distribute space; no `justifyContent:
  'spaceBetween'` (not honored by this Ink/Yoga build).
- StatStrip root gets `width: columns` so its spacer rows spread full width.
- Heatmap wrapper hugs the graph width; LiveState (`flexGrow: 1`) absorbs the rest.
- Empty states collapse to one dim line: "Recent requests: none" /
  "Recent logs: Waiting for activity...".
- Pre-existing, unrelated: the test run prints React "error occurred in
  <NimGuardApp>" boundary noise from ink's `render()` with a fake stream in
  `tests/dashboard.test.js`; verified the same noise occurs with the HEAD
  version of the file, and all tests pass. Not introduced by this change.

## Evidence (rendered frame, 100 cols, populated state)

```
╔══════════════════════════════════════════════════════════════════════════════════════════════════╗
║ NimGuard v0.1.0                                                             ● HEALTHY   up 11:01 ║
║ Local rate-limit proxy for NVIDIA NIM                                                            ║
║                                                                                                  ║
║ Endpoint     http://127.0.0.1:8765/v1                                   Rate         30 / 30 RPM ║
║ Status       http://127.0.0.1:8765/_/status                             Ceiling      30 RPM      ║
║ Upstream     https://integrate.api.nvidia.com/v1                                                 ║
╚══════════════════════════════════════════════════════════════════════════════════════════════════╝
────────────────────────────────────────────────────────────────────────────────────────────────────

Rate         ██░░░░░░░░░░ 5/30 RPM                                     In flight    ██████░░░░░░ 1/2

Queue        █░░░░░░░░░░░ 2/20                                 Success      100%  p95          310ms

────────────────────────────────────────────────────────────────────────────────────────────────────

╭────────────────────────────────────────────────────────╮ ╭───────────────────────────────────────╮
│ Live state                                             │ │ Requests / sec                        │
│ 429s         0                                         │ │ ░░░░░░░░░░░░░░░░░░░░░░░░░░░░░█        │
│ Retries      0                                         │ │                                       │
│ Total        57                                        │ │ −30s                       now        │
│ Avg latency  240ms  ▄▅▇█▇▆                             │ │ 3 total · 3 peak/s · 30-second window │
│ Cooldown     0s                                        │ │ idle ░  1-2 █  3-4 █  5+ █            │
│ Persistence  off                                       │ │                                       │
╰────────────────────────────────────────────────────────╯ ╰───────────────────────────────────────╯

────────────────────────────────────────────────────────────────────────────────────────────────────

Recent requests: none            (when empty)
Recent logs: Waiting for activity...   (when empty)

13:45:25 · 100 cols · q quit · live · c clear · r refresh · h help
```

Paused state header shows: `⏸ PAUSED   ● HEALTHY   up 11:01`, footer shows `⏸ paused · p resume`.

## Done

Refactor complete. `npm run lint` clean (33 files), `npm test` 145/145 pass.
