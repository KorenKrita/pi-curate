# pi-curate (v3 — Content-Addressed Single-Step Rollover)

Minimal, model-curated structured context rollovers for Pi (`new_context` + `history`).

## How v3 works

No outline preview, no `draftId`, no pagination. Because the full current window is already in front of the model, `new_context` commits in a single step using content-addressed anchors (just like `edit()`):

- **Default retention rule**:
  - **Human `user` messages** (excluding machine callbacks such as `Delegated task ...`, `Background job ...`, `[T3 Code: ...]`, `Context handoff (`, `Attached image(s) from tool result:`, `[note-context]`, `[pi-curate]`): auto-kept verbatim (with `<skill>` blocks folded to `[skill: name]`) and snowballed across future windows (`carry=user`), unless explicitly replaced or dropped.
  - **Everything else** (assistant replies, tool calls/results, machine callbacks, non-`carry=user` inherited items/sections): dropped by default and never snowballs unless explicitly kept or rewritten.
- **`new_context({ keepSections?, sections?, keep?, rewrites?, replaceUserItems?, dropUserItems?, userRequested? })`**:
  - Empty calls (`new_context({})`) are rejected with the compact preflight summary and cheat-sheet (no full roster dump). Unknown parameters are rejected.
  - `keepSections`: inherited section names from the prior window to carry verbatim.
  - `sections`: summary sections (`Task`, `State`, `Decisions`, `Next`, `Refs`, or custom names; empty string omits). No direct history ID.
  - `keep`: unique 15–35 char verbatim phrases (from this window) or inherited IDs for assistant/tool/machine entries to preserve verbatim (human `user` messages are auto-kept and deduplicated if listed).
  - `rewrites`: `{ id?, label, body, anchors }` — distill work/tool/assistant evidence and attach `[history: id]` (`anchors` required; copy a unique 15–35 char verbatim phrase or inherited/history ID and avoid bare paths/hashes that match >5 entries). Never suppresses cited user originals and does not snowball.
  - `replaceUserItems`: `{ id?, label, body, targets, anchors? }` — `targets` (required, each uniquely matching 1 carried/human user item by ID, exact text, or unique quote) are replaced **in place** (preserving the earliest targeted slot and window) by a self-contained model note (`kind=rewrite carry=user note=model`) that keeps snowballing; optional `anchors` cite extra non-replaced context (such as an assistant options turn). Use for oversized/noisy messages, short replies depending on dropped assistant context (e.g. `"3"`), or budget warnings.
  - `dropUserItems`: `string[]` — remove obsolete or noisy carried/human user items from future rollovers (each must uniquely match 1 user item; skip tiny routine confirmations on normal rollovers; raw history stays intact).
  - Oversized single verbatim items (> `maxKeepItemTokens`, default 2,000) and over-budget handoffs (> `maxHandoffTokens`, default 32,000) are rejected with previews/breakdowns during normal rollovers, and gracefully truncated/trimmed (evicting non-user items before oldest user-carried items, with a top-level header notice) during forced/mechanical fallback.
  - Soft reminders, maintenance requests, and idle tidy prompts include a compact rules cheat-sheet, runnable example, pre-flight list of any oversized user items, and top-5 largest carried user items once the user snowball reaches 50% of budget.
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