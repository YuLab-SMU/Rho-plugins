# Product & Component Decisions (Human-Owned Invariants)

Decisions explicitly locked by the human maintainer across `Rho-plugins`
capabilities, MCP entries, and field evaluations.

**Rule for all Agents:** Do **not** silently reverse, weaken, or work around any
decision recorded here. Surface any conflict explicitly for human decision.

## Locked Decisions

| Date | Area | Decision | Why / Source |
| --- | --- | --- | --- |
| 2026-10-25 | Reusable plugin boundary | Keep dataset names, contrasts, column names, and fixed pipeline sequences out of generic plugin contracts and routing; fixed workflows remain project recipes or examples. | `AGENTS.md`, `docs/PLUGIN-MODEL.md` |
| 2026-10-25 | Unsaved buffer protection | Editor components protect unsaved buffers, local content versions, undo, and concurrent writes; Git history never substitutes for an unsaved-buffer check. | `AGENTS.md` |
| 2026-12-30 | Human review authority | `agent:*` principals cannot transition human-authored review annotations to `resolved` via `annotation.update` or `annotation.reply({ resolve: true })`; replies are preserved while resolution stays with the human reviewer. | `field-2XRW2t` (`Intake-F`, `Summer-F`) |
| 2026-12-30 | Compact domain-visible MCP | Keep 5/6/7-tool MCP wire schemas within strict `<= 3,200 / 3,900 / 4,500 B` caps while exposing domain nouns (`annotations`, `comments`, `reviews`, `notes`, `tables`) and normalizing common call aliases without widening grants. | `field-2XRW2t` (`Intake-F`, `Intake-H`, `Summer-G`) |
