# pi-curate (v3 — Content-Addressed Single-Step Rollover)

Minimal, model-curated structured context rollovers for Pi (`new_context` + `history`).

## How v3 works

No outline preview, no `draftId`, no pagination. Because the full current window is already in front of the model, `new_context` commits in a single step using content-addressed anchors (just like `edit()`):

- **`new_context({ keepSections?, sections?, keep?, rewrites?, userRequested? })`**:
  - Everything not explicitly included in `keepSections`, `sections`, `keep`, or `rewrites` (including inherited items/sections) is dropped from the fresh window and remains accessible via `history()`.
  - `keepSections`: inherited section names from the prior window to carry verbatim.
  - `sections`: summary sections (`Task`, `State`, `Decisions`, `Next`, `Refs`, or custom names; empty string omits). No direct history ID.
  - `keep`: inherited item IDs or exact 10–35 char verbatim quotes from the current window to preserve verbatim (expanded `<skill>` blocks on user turns fold to `[skill: name]`; newly kept entries over `maxKeepItemTokens` are rejected with a head/tail preview outside forced fallback).
  - `rewrites`: `{ id?, label, body, anchors }` condensed artifacts/milestones citing backing entries via quotes, inherited IDs, or readable earlier-window branch IDs (`anchors` required; use `sections` for unbacked notes).
  - Normal standalone submissions commit a zero-tail rollover (`firstKeptEntryId: null`), while preserving any late-arriving user/business entries and rewinding past all visible tool owners.
- **`history({ id, offset? } | { query, window?, order? } | { list: true, window?, order? }, limit?, offset?)`**: lossless cross-window inspection across the current branch (newest-first by default; respects `context_edit(null)`, reads `bashExecution` output, and re-attaches original images on page 1).
- **`/context`**: display current window number, token usage, and effective soft/hard thresholds.

## Config (`~/.pi/agent/pi-curate.json`)

```json
{
  "enabled": true,
  "maxHandoffTokens": 32000,
  "maxKeepItemTokens": 2000,
  "reminderThresholdTokens": 480000,
  "fallbackThresholdTokens": 840000,
  "minReclaimTokens": 120000,
  "historyReadMaxChars": 12000,
  "idleTidyEnabled": false,
  "idleTidyAfterMinutes": 25,
  "idleTidyMinContextTokens": 250000,
  "idleTidyMinReclaimTokens": 180000,
  "excludeCustomTypes": ["day-pulse"]
}
```