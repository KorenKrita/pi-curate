# pi-curate (v3 — Content-Addressed Single-Step Rollover)

Minimal, model-curated structured context rollovers for Pi (`new_context` + `history`).

## How v3 works

No outline preview, no `draftId`, no pagination. Because the full current window is already in front of the model, `new_context` commits in a single step using content-addressed anchors (just like `edit()`):

- **`new_context({ keepSections?, sections?, keep?, rewrites?, userRequested? })`**:
  - `keepSections`: inherited section names from the prior window to carry verbatim.
  - `sections`: summary sections (`Task`, `State`, `Decisions`, `Next`, `Refs`, or custom names; empty string omits).
  - `keep`: inherited item IDs or exact 10–35 char verbatim quotes from the current window to preserve verbatim (tool results automatically pair with their owning assistant call).
  - `rewrites`: `{ id?, label, body, anchors? }` condensed milestones citing backing entries via short quotes or inherited IDs.
  - Normal standalone submissions commit a zero-tail rollover (`firstKeptEntryId: null`), while preserving any late-arriving user/business entries.
- **`history({ id } | { query } | { list: true }, limit?, offset?)`**: lossless cross-window inspection across the current branch; `history({ id })` re-attaches original images verbatim.
- **`/context`**: display current window number, token usage, and effective soft/hard thresholds.

## Config (`~/.pi/agent/pi-curate.json`)

```json
{
  "enabled": true,
  "maxHandoffTokens": 32000,
  "reminderThresholdTokens": 480000,
  "fallbackThresholdTokens": 840000,
  "minReclaimTokens": 120000,
  "historyReadMaxChars": 12000,
  "idleTidyEnabled": true,
  "idleTidyAfterMinutes": 25,
  "idleTidyMinContextTokens": 250000,
  "idleTidyMinReclaimTokens": 180000,
  "excludeCustomTypes": ["day-pulse"]
}
```