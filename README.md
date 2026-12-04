# pi-curate

**Model-curated, two-zone structured context rollovers for the Pi coding agent.**

`pi-curate` stays completely out of the way during normal work (no periodic note prompts, no message ID trailers, no background classifier, no mid-window pruning) and hands the model a compact full-window outline at rollover time so it curates exactly what carries into the next window.

## Two-Zone Handoff (default 32K pure handoff budget)

Persisted structurally in `compaction.details` (`kind: "pi-curate/rollover"`, `version: 1`) so repeated rollovers (`W1 -> W2 -> W3`) can selectively keep, update, merge, or drop every section and evidence item without collapsing into opaque prose:

1. **Zone 1 — Handoff Summary (`keepSections` / `sections`)**: canonical `Task`, `State`, `Decisions`, `Next`, `Refs` (up to 8 sections, custom names allowed; default `<= 10K` total, `<= 3K`/section).
2. **Zone 2 — Curated Evidence (`keep` / `items`)**: verbatim short entries or single tool calls (`<= 6K` each) and condensed rewrites (`<= 3K` each) with flattened `[history: ...]` provenance pointing strictly to original transcript entry IDs.
3. **Zero-tail by default**: when no new business messages arrive between outline preview and rollover commit, the compaction cuts cleanly with `firstKeptEntryId: null` (zero outline/submission leakage). If new user messages or late tool results arrive after the outline cutoff, they are automatically kept at the head of the new window.

## Tools & Command

- **`new_context`**:
  - `new_context()` — previews a paginated outline with a locked `draftId` (does not set `busy` or roll over).
  - `new_context({ draftId, page })` — inspects additional pages.
  - `new_context({ draftId, keepSections?, sections?, keep?, items? })` — atomically validates and schedules rollover.
- **`history`**:
  - Exact ID read (`{ id, offset?, context? }`, re-attaching original image attachments when present), literal OR search (`{ query, ... }`, matching linked tool descriptions like `codemode.description`), and branch listing (`{ list: true, ... }`). Read-only compatible with legacy `note-context/notebook` and `v1` rollovers.
- **`/context`**: displays current window, pressure thresholds, active drafts, and inherited sections/evidence.

## Configuration

Optional `~/.pi/agent/pi-curate.json`:

```json
{
  "maxHandoffTokens": 32000,
  "maxSectionsTokens": 10000,
  "maxSectionTokens": 3000,
  "maxKeepItemTokens": 6000,
  "maxRewriteItemTokens": 3000,
  "maxOutlineTokens": 16000,
  "reminderThresholdTokens": 480000,
  "fallbackThresholdTokens": 840000,
  "minReclaimTokens": 120000,
  "idleTidyEnabled": true,
  "idleTidyAfterMinutes": 25,
  "idleTidyMinContextTokens": 250000,
  "idleTidyMinReclaimTokens": 180000,
  "excludeCustomTypes": ["day-pulse"]
}
```