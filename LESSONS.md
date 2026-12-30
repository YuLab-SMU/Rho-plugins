<!-- reviewed-through: b403713 (2026-12-30) -->
# Lessons Learned (`Rho-plugins`)

Append verified regressions and review findings here (`<= 250` lines). When an
item hits `Seen 3×` across distinct dates—or repeats twice in one wave—promote
it up the 4-level enforcement ladder (`Architecture -> Type/Lint -> Behavior Test -> Docs`)
and move it under `## Promoted`.

## Active lessons

- **Keep MCP wire schemas within strict byte caps while preserving domain nouns.** Plumbing-only descriptions (`ops`, `catalogRef`, `contractRefs`) hid annotations/reviews from deferred `ToolSearch` (`0/6` in unindexed trials), while verbose schemas break the `<= 3,200 / 3,900 / 4,500 B` wire budgets.
  - Done right: Include domain nouns (`annotations`, `comments`, `reviews`, `notes`, `tables`) inside `plugins/agent/src/mcp-entry.ts` and enforce byte budgets in `test/layered-ergonomics.test.mjs`.
  - Seen 1× (2026-12-30).

## Promoted

- **Agents must never unilaterally mark a human-authored review thread `resolved`** -> Promoted to Level 1/3 (`plugins/annotations/src/index.ts`, `plugins/agent/src/mcp.ts`, `test/annotations.test.mjs`): `annotation.update({ status: "resolved" })` by `agent:*` on a human review thread is rejected naming `annotation.reply`, and `annotation.reply({ resolve: true })` by `agent:*` records the reply while keeping `status: "open"` (`resolutionDeferredToReviewer: true`).
- **Normalize plural/graph operation aliases and reply payload shapes at the MCP boundary** -> Promoted to Level 1/3 (`plugins/agent/src/layered.ts`, `test/layered-ergonomics.test.mjs`): eliminates the 5-error retry loop (`annotations.*`, `graph.note.reply`, `note:<id>`, `body -> text`, omitted `expectedVersion`) observed in external Agent trials.
