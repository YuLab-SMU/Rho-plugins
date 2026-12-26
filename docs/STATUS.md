# Current component status
- Updated 2026-12-26. [Tables](../plugins/tables/src/ui-grid.tsx) measures content once and reuses widths as a pane changes size. The native grid owns the rows and headers. React owns the host and controls. In Chrome, 500 narrow and wide round trips left the original two retired focus handlers, down from 462. Closing the table released both. A manual width survived a resize. Four column notes received with drawing paused appeared together on return. A failed filter now shows an error until recovery. [Figure tables](../plugins/tables/src/ui-figure.tsx) keep both changes when a click selects one row and deselects another.
- Updated 2026-12-24. [WorkBuddy](../plugins/agent/README.md#native-workbuddy-sessions) retains project-relative table and script paths for completed file calls. Two existing conversations recovered their input table and one recovered its script. [Notebook](../plugins/kernel/README.md#views) accepts a request for a cell in a specific project and view. Selecting an earlier run opens it under the replacement. The view reads up to 500 cells. All 21 focused component checks passed.
- Updated 2026-12-24. [WorkBuddy conversations](../plugins/agent/README.md#native-workbuddy-sessions) now retain the Notebook cell ID from matching Rho CLI replies alongside filtered Bash input. Two project records yielded one and four cell references. Raw results stay excluded. [Plots](../plugins/kernel/README.md#views) can open a specific output in the selected view, including a retained image from an ended session. All 19 focused checks passed.
- On 2026-12-23. [Tables](../plugins/tables/src/ui.tsx) now caps narrow numeric columns with readable default precision (`.00` / `Raw` toggle preserving `<= 6`-decimal values and full tooltips), fixes hover sticky-note clicks, and clears dark-mode scrollbar corners; [Kernel](../plugins/kernel/src/ui-base.tsx) formats multi-day session durations cleanly and bounds `kernel.servers` reads with a 5 s timeout; [Documents](../plugins/documents/src/ui.tsx) wraps code at word boundaries (`55/55` focused component tests pass, 6 Windows skips). [Kernel 0.5.34](../plugins/kernel/README.md) stops a Notebook read when saved pages lack their index or a saved index lacks its folder. Both [recovery cases](../test/record-index.test.mjs) passed. A project with a record store commits the Notebook index there. [Standalone recovery](../test/kernel-output-store.test.mjs) uses the shared file history primitive and refuses writes if a project marker or migration directory is present. The optional [metadata port](../packages/contracts/src/metadata.ts) lets the host save a draft with its merge base and a Console command with its receipts. Agent, Annotations, Files, Figures, Kernel and Skills use the same port for selected records. Ordinary files remain the default. A [rejected write](../test/metadata.test.mjs) left the draft, base and undo intact. Kernel keeps live output updates separate from notifications of committed saves. Opening Project notes in Chrome exposed a Node platform check at import time. The [contract import check](../test/boundaries.test.mjs) and the browser replay passed after moving that check into the standalone write. The macOS component suite passed 396 tests with 12 skips. Agent reads native SQLite sessions in read-only mode on Node 22.22.3, 24.15.0 and 26.5.0. [Media](../test/media-ui.test.mjs) keeps an image URL valid until a pending decode ends, even after the tab closes. Leaving a loading image reproduced premature release on macOS and Linux. The same rapid switch passed on both after the fix. Console coalesces pending terminal saves until serialization begins.
- On 2026-12-22. [Kernel](../plugins/kernel/README.md) 0.5.31 starts the interpreter in a standard Windows x64 R installation directly. Two [CI timeouts](https://github.com/YuLab-SMU/Rho/actions/runs/51016291615/job/157505014526) led to a local reproduction. The launcher exited on Ctrl+Break and the next cell lost its variables. [Direct and supervised tests](../test/kernel.test.mjs) now keep the same session, PID and value after interrupt. Windows direct SSH uses one connection per request since 0.5.30. All seven [connection checks](../test/kernel-places.test.mjs) passed with both R path layouts on Windows 11 using local clients, Git Bash, R and Python. No live server was contacted.
- Local checks on 2026-12-21. [Kernel 0.5.32](../plugins/kernel/README.md) checks pages alongside private writes before publication, seals outputs earlier on Linux and macOS, synchronizes history before the index flush on macOS, keeps both file syncs on other systems, preserves retired identities across reattachment and retries passive reads after a matching restore. Earlier interrupted 0.5.24–25 histories still block adoption. [Files 0.5.5](../plugins/files/README.md) distinguishes snapshot availability from verification, checks both byte streams at equal timestamps and supports sequential cursors. [Console 0.3.9](../plugins/console/README.md) waits for command persistence within a read budget. The macOS storage tests reopened mixed batches and recovered from a missing page after restoration. In Windows PE without PowerShell, the host's isolated Python helper interrupted a reattached Python cell and preserved its session. The earlier [Windows failure](https://github.com/YuLab-SMU/Rho/actions/runs/50739574015) remains a regression case. This selection has no remote result.
- [Kernel](../plugins/kernel/README.md) 0.5.29 saves the Python interrupt phase with the last processed frame. A missing output page blocks execution and leaves the index intact on shutdown. On Windows, the supervisor now stops the process tree before the runner can exit. [Session](../test/kernel.test.mjs), [storage](../test/kernel-output-store.test.mjs) and [frame](../test/kernel-frames.test.mjs) checks passed all 23 focused cases on Windows 11. [Console](../test/console.test.mjs) passed 19, including both PowerShell versions, with three Unix-only skips.
- [Files](../test/verified-artifacts.test.mjs) checks a complete inventory against retained content before handing the set to the original operation for publication. Partial and captured files keep their own registration. A [Windows failure](https://github.com/YuLab-SMU/Rho/actions/runs/50739574015) exposed stale reuse of a digest. With identical metadata, the earlier reader accepted new content. Files now hashes the stream that supplies the page. External inline Notebook histories remain observable without a session list. An incomplete history cannot seed recovery. All 42 focused checks passed locally. [Interrupted upgrades](../plugins/kernel/README.md) from Rho 0.5.24 and 0.5.25 exposed an older writer that could execute a cell without recording its identity. Kernel 0.5.28 blocks takeover of unfinished history from that writer. Orderly shutdowns still permit upgrade. The local owner run passed 136 checks and skipped two platform cases.
- [Selected package calls](../plugins/r/README.md#comparing-code-at-one-package-version) identified a changed R function, a move between project libraries, a replaced native binary and a changed called helper at one package version. An unused export left no call record. Changing a captured coefficient went unseen. The 31 local checks include pure R packages, real binary replacement, limits, conflicting locations and a link outside the project. [R execution](../plugins/r/README.md#following-a-child-script) can follow selected synchronous Rscript calls through three levels on request. In a monthly analysis it recorded a qualified source, a package unloaded during the run and two deeper file versions. A hidden file remained private and the record stayed partial. Tests also cover ambiguous callers, profile selection, failed or missing receipts, shared read limits and private values. Native reads and other launchers can remain unseen. A Windows run exposed a separator mismatch in child receipt checks. The runner now builds both temporary names from the canonical directory and rejects redirected receipts. A delayed shell exit reproduced a separate test race. The terminal test waits for exit and a saved command log before reopening it.
- The [kernel](../plugins/kernel/README.md) now reconciles local and remote supervisors before advancing the queue. A retained Python session keeps its negotiated start notice and the current cell's interrupt phase. [Frame tests](../test/kernel-frames.test.mjs) separate received, processed and saved positions. The [remote replay](../test/remote-reattach.test.mjs) uses local transport and the actual Python shim. The macOS suite passed 108 checks and skipped two platform cases. Ordinary Python names complete without loading the interactive line editor. Previously nine of twelve local probes still showed a running cell after the wait. Three repeats with the change interrupted all 36 cells. The next cell read the original session variable. An interrupt request alone never confirms that execution stopped. The kernel saves each request before sending code and commits the result before acknowledging completion. A cold timeline read leaves Python detached. A late checkpoint retry preserves the replacement. [Console](../plugins/console/README.md) keeps command identity through simultaneous submissions, receipt eviction and restart. Injected write failures and cancellation during dispatch preserved one request. Large closed outputs now share immutable, digest-checked pages. [Recovery checks](../test/kernel-output-store.test.mjs) cover commit failures, eviction, damage and export to the inline format. The [storage benchmark](../scripts/kernel-state-cost.mjs) measures durable response time and bytes replaced. Python import completion filters names before inspecting package directories.
- Sessions opens the notebook and language of the session it starts. Notebook and Console can reopen a running session. A browser check with two Python processes kept each draft in its notebook and ran one cell in the chosen process. Console shows selectable figures inline, including retained figures from ended sessions. The [kernel views](../plugins/kernel/README.md#views) offer a personal CRAN installation for recognized R plot dependencies in the live session. A test with an unwritable library and a retry showed that repeating the same plot after installation must record the new page. Notebook Console wraps past commands at the pane edge. A prompt marks each original line and stays out of copied text. Wide printed output keeps its columns. Notebook and Tables use thin scrollbars with transparent tracks. Seven focused component checks passed. The application replay covered R history and a Python cell.
- Slurm sessions now count down from the allocation and save eligible values when idle near expiry. Reattaching resumes the timer. A connected host is required. Isolated R and Python runners exercised same-place restoration, busy cells, failure and recovery. The application places the Notebook server chooser outside clipped toolbars. Slurm places start R and Python on a verified compute node. The login host relays sessions. Enabling Slurm blocks further cells in existing direct sessions. A live CPU partition check drew the R plot and kept a Python job, PID and value across interruption and reattachment. Closing the idle step after EOF produced a completed job. Scheduler refusal, mismatched node and mismatched job checks left setup and code unrun. See the [kernel](../plugins/kernel/README.md) for placement, resource sampling and limits. Headless R previews use Cairo where available and a failed preview preserves variables. Notebook and Console offer an editable question about a failed cell.
- Files can keep a read-only Hoploom connection for a selected root. Reads of five small folders took 10–20 ms each after connecting on one host. Tests covered queue limits, idle expiry, disconnection, a moved root and ordinary browsing after a failed probe. Files keeps up to eight recent listings while rechecking the server. Server text now opens directly in Documents. Explicit saves check the bound folder and original bytes, then replace the server file. A real Hoploom read, edit, save and independent reread preserved Unicode with no project copy. Disposable checks covered conflicts, moved roots, links, undo and lost replies. Servers shows the installed Hoploom version and searchable host aliases and tags. The host application can open server folders in Files. Changing a source clears its copy records while keeping local files. A browser replay checked navigation, refresh, changed copies and local conflicts. Python reads UTF-8 requests independently of the pipe encoding. A test opened a Chinese filename with CP1252 as the default.
- Figures can offer the host a note action for the selected marks and the elements that draw them. The Markdown reader can expose source lines on rendered blocks and the existing editor in source mode. The application check reopened the same note in both modes. The 22 focused Figures and Markdown tests passed.
The HTML view can relay a selection from an interactive page to an opt-in host through a private message port. Reading and synthetic clicks alone leave the draft untouched. Chromium verified the selection on a live Codex panel in Rho. Tables explains missing headers and headers wider than 256 columns. Tables and Agent capture now read .tsv and .tab with a declared tab delimiter, preserving quoted cells, leading zeros and literal NA under the same byte limits as CSV. The compact Notebook confines its flexible editor height to the new cell, keeping edited code above the old output. Tables, Charts, Documents, Annotations 0.5.5, Agent icons, Semantic figures 0.1.2 and sclet 0.1.1 received two-round blind review fixes (source): lexical CSV `contains`/numeric `lt`/`gt` filtering and numeric sorting, dynamic pane-resize column refit, portaled viewport-clamped table popovers, right-aligned numeric diff columns with added/removed schema banners, explicit `keyColumn` scatter plotting with drag-brushing and high-contrast halos, `document.undo`/`undoOwn` clearing `dirty` when content matches disk bytes, Review inline version switching and inline empty-draft alerts (building on searchable 12-match result filtering and retained draft edits), dark-safe `codex`/`kimi` marks, CTM-aware circular `ggtree` framing with non-overlapping tip offsets, clickable tip labels and `.rds` initial source prefill, and `sclet` in-session resize state restore with distinct `Required · Missing` vs `Unavailable (needs sclet)` badges. Full `npm run build` and `npm test` (294 tests, 5 Windows-only skips, 0 failures) pass locally; browser replays used Rho on disposable copies, and `sclet` execution with installed single-cell packages remains unverified here.
The literature-review and teaching replays used an existing 14 MB CSV and 2.1 MB HTML lesson. Files now exposes `maxCsvSnapshotBytes` (16 MiB by default). The application passes the lower of that and `maxFileBytes` through Agent capture and lexical Tables validation. Standalone callers retain their 8 MiB preview default. Excess bytes are refused before a new snapshot replaces anything. Tables keeps up to 32 recent filters of at most 1,024 characters per client, table version and view. It drops the oldest and skips longer values. A new client starts unfiltered. Chart points in small plots have numbered, selectable value rows. Unmatched rectangles disclose coordinates. HTML and Markdown use optional host reading positions, and Semantic figures can recover a layout name. These changes passed 70 targeted component checks. The generic evaluator separately checked subset keys and summary arithmetic. No evaluation of paper quality or human performance was made.
- Notebook, Figures, Documents, Annotations and Tables preserve analysis context across restart and edits. Remote leases distinguish unverified observations from connected sessions. SSH and Hoploom support same-place disk recovery and independent notebook forks. A busy session can serve a dated preview without a memory fork. Interactive figures include remote inline plots, scalar `imshow` grids, recorded PDF pages and external PNG regions with explicit source rows. Failed Python restores block queued code, shared pickles retain aliases and compact run identities survive receipt eviction. Saved figures disambiguate identical files by path and validate selections against the original cell and record. Direct pandas scatter retains bounded drawing-time snapshots. R inspection supports list-backed ggplots. Shared draft bases, reply preflight and delimited record parsing are available to the application. See the [kernel](../plugins/kernel/README.md) and [figures](../plugins/figures/README.md) limits.

Subagent rollout opt-in, double-nested `rho_call` envelope unwrap, `rho_visual_read` scan dedup, 1-step `annotation.reply` `resolve` & `skills.review` (Agent, Annotations, Skills, source): `@rho-workspace/plugin-agent` separates Codex internal approval-classifier rollouts (`guardian`/`approval_review`/`internal`, still always excluded) from spawned worker subagent rollouts in `native-sessions.ts` (hidden from default top-level listings, yet opt-in via `{ includeSubagents: true }` with `subagent`, `parentSessionId` and `agentRole` metadata and cache-safe isolation, and resolvable by explicit ID in `readNativeSession`), unwraps unambiguous double-nested `{ input: { operation?, changeId?, input } }` `rho_call` envelopes (rejecting conflicting `changeId`s) and parses JSON-object string `input` values in `layered.ts`/`mcp.ts` while preserving full contract and grant checks, reports ungranted/unknown `rho_call` operations honestly with matching-prefix sibling hints (instead of directing callers to `rho_resolve`), coerces conflicting non-`scan` `rho_visual_read` calls carrying `preset`/`targets` (without WebUI target fields) to `mode: "scan"` (fast-failing explicit WebUI conflicts without launching Chromium), adds `includeImage` and per-MCP-session unchanged-`sha256` contact-sheet deduplication (`<= 3,900 B` / `<= 4,500 B` 6/7-tool budgets preserved), and appends `handoffSatisfied` reply hints on open handed-off `annotation.reply` calls; `@rho-workspace/plugin-annotations` adds optional atomic `resolve?: boolean` to `annotation.reply` (preserving legacy `requestDigest` when omitted); `@rho-workspace/plugin-skills` adds append-only, version-checked, idempotent `skills.review` (`kind: 'reviewed'`, `effect: 'metadata'`) that captures any unrecorded outside edit first and acknowledges the current version without rewriting `SKILL.md` (preserving `skills.change` unchanged-body rejection).

Local Agent Skills discovery, ACP `available_commands_update`, Turn-1 `/command` preservation & Codex Guardian filtering (Agent, source): `@rho-workspace/plugin-agent` adds strictly read-only, cold-read `agent.skills.list` / `agent.skills.read` (`src/local-skills-contract.ts`, `src/local-skills.ts`, `src/presentation.ts`, `localSkillLimits`: `maxSkills: 512`, `maxReadBytes: 128 KiB`, `maxFilesPerRoot: 2048`, `cacheTtlMs: 3000`, supporting YAML multiline/Unicode frontmatter and home-confined symlinks across `.codex/skills` incl. `.system`, `.claude/skills`, `.agents/skills`, `.gemini/antigravity/skills`, `.config/opencode/skills`, `.cursor/skills`, `.workbuddy/skills`, `.codebuddy/skills` and project skill roots without starting any Agent); retains ACP v1 `available_commands_update` in `SessionObserver` (`maxCommands: 256`, `src/session-contract.ts`, `src/session-observation.ts`) instead of counting commands as unrepresented; preserves Turn-1 leading `/command` at byte 0 of `prompt[0]` in `AcpConversation` (`src/acp-conversation.ts`) by placing workspace instructions in a trailing text block; and filters Codex Guardian internal approval-assessment prompts and subagent/guardian/review rollouts from `native-sessions.ts` and incremental graph tailing. Verified by `test/local-skills.test.mjs` (4/4), `test/native-sessions.test.mjs` (5/5), `test/presentation.test.mjs` (2/2), and full owner suite **267/272** (5 Windows-only skips, 0 failures).

WP-19A/C/E strict ACP v1 capability gating, sticky-note `handoff.epoch` & advisory TTL `claim`, and OpenCode cold-read discovery (Agent, Annotations, source): `@rho-workspace/plugin-agent` gates non-standard `NewSessionRequest.systemPrompt` behind `supportsSessionSystemPrompt` / server `agentCapabilities` (`GenericAcpConversation` defaults `false`, prepending `[Rho workspace session context]` once on Turn 1 with `/\u2060` slash escaping while `ClaudeAcpConversation` / `CodexAcpConversation` retain `true`, `src/acp-conversation.ts`, `src/generic-acp.ts`, `src/claude-acp.ts`, `src/codex-acp.ts`), and extends `native-sessions.ts` with strictly read-only `NativeProducer = 'opencode'` discovery over OpenCode v2 SQLite (`session_v2`/`session_message`), v1 SQLite (`session`/`message`/`part`) and legacy JSON (`storage/session/...`, `O_RDONLY | O_NOFOLLOW` refusing symlinks) scoped by `realpath(root)` with `redactSecrets`, `confineProjectPath` and monotonic watermark incremental reads; `@rho-workspace/plugin-annotations` adds monotonic `handoff.epoch` fencing on `annotation.reply` (rejecting stale epochs with typed `stale` `reason: 'stale_handoff_epoch'`, `currentHandoffEpoch` and `latestText`) and advisory non-blocking TTL `claim` leases (`defaultClaimTtlMs: 300_000`, `maxClaimTtlMs: 900_000`) on `annotation.update` that auto-expire and never block human edits/reassignment (`plugins/annotations/src/contract.ts`, `src/index.ts`). Verified by `test/acp-strict-compliance.test.mjs` (3/3) and full owner suite **261/266** (5 Windows-only skips, 0 failures).

WP16–WP21 zero-hash auto-resolve MCP, Claude tool-shape diet, first-class `rho_kernel_run`, optional `resource.list` `operationId`, bound-row previews & MCP `instructions` parity (Agent, Contracts, Annotations, Files, source): `@rho-workspace/plugin-agent` transparently resolves and caches authorized `rho_call` operations on first call (`autoResolve: true` by default in live MCP, opt-out via `RHO_MCP_REQUIRE_EXPLICIT_RESOLVE=1`), heals pasted neighboring `contractRef` values, strips leaked envelope keys, safely infers unambiguous pre-seeded operations (`annotation.reply`/`notes.append`/`data.page`/`kernel.run`) when both `operation` and `contractRef` are omitted, normalizes English-heading/array `notes.append` sections and `resource: "<id>@<ver>"` `data.page` shorthand (`src/layered.ts`, `src/layered-contract.ts`), exposes conditional top-level `rho_kernel_run` (`standard` & `strict` wire schemas, 7-tool total `<= 4,500 B`, `<= 6,144` chars inline stdout with `ResultPages.retainResult` overflow, `isError: false` on Python/R user exceptions, auto `changeId`, `waitMs: 120000`, `src/mcp-entry.ts`, `src/mcp.ts`, `src/result-pages.ts`), injects `<rho_work_state_digest>` into MCP `InitializeResult.instructions` via `/api/v2/graph.digest` (skipped via `RHO_MCP_OMIT_INSTRUCTIONS=1` when Claude `SessionStart` hook already provides it), and trims ~58 KB/turn of unused CLI-TUI built-ins via `defaultClaudeDisallowedTools` (`RHO_CLAUDE_KEEP_ALL_TOOLS=1` opt-out) plus opt-in `CLAUDE_CODE_ENABLE_TODO_TOOLS` (`src/claude-acp.ts`, `src/claude-cli.ts`, `src/acp-conversation.ts`, `src/conversation.ts`), and sanitizes `.rho/plugins/runs/<64-hex>/artifacts/<file>` paths to `run-artifact:<opId>/<file>` with `data.page` hints in MCP `resource.list`/`artifact.check` replies (`src/mcp.ts`) without altering low-level HTTP `publicResource`; `@rho-workspace/plugin-annotations` attaches bounded `rowPreview` (`<= 180` chars) to cold `readOpenAnnotationSummaries()`; `@rho-workspace/plugin-files` makes `operationId` optional on `resource.list`. Verified by `test/layered-ergonomics.test.mjs` and full owner suite **258/263** (5 Windows-only skips, 0 failures).

WP11–WP13a operation-only `rho_call`, defaulted `data.page`/`annotation.reply`, `Stop` hook & `.rho/` anchor hygiene (Agent, Tables, Annotations, source): `@rho-workspace/plugin-agent` makes `contractRef` optional in `McpCallInput` when `operation` resolves to a verified cached contract (`LayeredMcp.call()` still enforces server-side `x-rho-contract-ref`, evicts stale refs on mismatch, and rejects uncached ops with `condition`), transparently unwraps accidental `rho_call`-style `{ contractRef, input }` envelopes for `graph.read` while emitting field-level Ajv `allowedFields` + `rho_call` redirect hints on non-`graph.read` payloads (`src/layered-contract.ts`, `src/layered.ts`, `src/mcp-entry.ts`, `src/mcp.ts`), and adds optional-matcher `Stop` hook support in `ClaudeHookEvent` (`src/claude-plugin.ts`); `@rho-workspace/plugin-tables` defaults `data.page` `offset = 0` and `limit = 50` (`required: ['resource']`); `@rho-workspace/plugin-annotations` makes `replyTo` optional in `annotation.reply` (resolving to the latest thread message after `expectedVersion` OCC verification) and sanitizes internal `.rho/plugins/runs/<sha256>/artifacts/<file>` anchor paths to `run-artifact:<file>` while preserving `resource: { id, version }` (`src/contract.ts`, `src/index.ts`). Verified by `test/layered-ergonomics.test.mjs` and full owner suite **257/262** (5 Windows-only skips, 0 failures).

WP6/WP7 sticky-note fidelity, layered MCP self-healing & Claude ToolSearch cache stability (Agent, Annotations, source): `@rho-workspace/plugin-annotations` enriches cold zero-wakeup `readOpenAnnotationSummaries()` with full project-relative `path`, bound `resource` (`{ id, version }`), thread `version`, `replyTo` message ID and `locus`, and adds `readAnnotationThreadCold()` (`plugins/annotations/src/index.ts`); `@rho-workspace/plugin-agent` accepts `query` as a `search` alias in `McpIndexInput`/`LayeredMcp.index()`, makes `operation` optional in `McpCallInput` when derivable from a verified cached `contractRef` (keeping unresolved and mismatched calls strictly rejected with `condition`), reports field-level Ajv validation diagnostics (`src/mcp.ts`, `src/layered.ts`), honors `RHO_DISABLE_WORK_GRAPH=1` in `mcpToolsForConnection` and Claude adapters while keeping the 5 standard MCP schemas `<= 3,200 B`, and defaults `ENABLE_TOOL_SEARCH=auto` in `ClaudeAcpConversation`/`ClaudeCliConversation` so the compact 3 KB progressive gateway pins cleanly in the Turn-1 prefix cache without mid-run `ToolSearch` cache busts. Verified by `test/annotations.test.mjs`, `test/layered-ergonomics.test.mjs` and full owner suite **256/261** (5 Windows-only skips, 0 failures).

Cross-lifecycle continuity hardening, cold owner readers & MCP optimization (Agent, Kernel, Console, Documents, Annotations, Files, source): `@rho-workspace/plugin-agent` deduplicates `topology` in `rho_graph_read` text output and tightens inline page budgets (`src/mcp.ts`), scopes immutable SHA-256-verified `knowledgeStore` cache to `[projectId, profile]` for hot multi-session handoff without widening grants or crossing projects, attaches bounded `≤ 1.5 KB` inline previews (kernel cell state/error/tail text or object key summary) and missing-pointer `availableKeys`/`arrayLength` diagnostics in `ResultPages` (`src/result-pages.ts`), compacts the 5 standard MCP tool schemas to `3,067 B` (`src/mcp-entry.ts`) and pre-allows `rho_graph_read` in Claude adapters (`src/claude-acp.ts`, `src/claude-cli.ts`); `@rho-workspace/plugin-kernel` separates bounded request identity receipts (`maxReceipts: 4096`) and ended-session snapshots from `maxCells` (`500`) / `maxEndedSessions` (`20`) eviction, rejects cross-notebook `changeId` reuse, settles undispatched `queued` cells as `not-run` on detach/recovery so `kernel.read` never dispatches code, and exports `reattach()`, `retainedCells()`, `readKernelHistory()`, `readKernelSnapshotCold()` and `readKernelPlacesCold()`; `@rho-workspace/plugin-console` adds `receipts.json` deduplication (`maxReceipts: 2048`), `retainedCommands()`, `readConsoleCommandsCold()` and `readTerminalCommandsCold()`; `@rho-workspace/plugin-documents` exports non-mutating `peekDocument()` / `Documents.peek()` (respecting unsaved buffers without letting clean buffers shadow external native disk edits); `@rho-workspace/plugin-annotations` exports `readOpenAnnotationSummaries()`; `@rho-workspace/plugin-files` exports `readCapturedText()`. Full owner suite **255/260** passes (5 Windows-only skips).

Antigravity native sessions, sub-resource Sticky Notes and Studio intent previews (Agent, Agent icons, Annotations, Tables, Figures, source): `@rho-workspace/plugin-agent` discovers and incrementally tails Google Antigravity conversations (`~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`, scoped by `workspace_uris`, excluding subagents and archived sessions, with secret redaction and async subagent wakeup alignment), adds `@rho-workspace/plugin-agent-icons` Antigravity mark (`antigravity-color.svg`), records sub-resource `locus` facts on activity entries, and provides TTL-bounded `PreviewStore` operations (`workspace.preview.set` / `workspace.preview.clear` for upcoming tabs, planned columns and pending row dispositions); `@rho-workspace/plugin-annotations` adds draftless `{ text }` sticky notes across 5 sub-resource anchors (`document` UTF-16 + line/quote relocation, keyed or keyless `table` row/column/cell/filter snapshots, `figure` marks/entities, `media` normalized regions, whole `resource`), conditional `annotation.update` (resolve/reopen, pin, Agent handoff, own-message edit), `annotation.delete` (tear-off removal by the browser person or sole un-replied Agent author), automatic `agent:*` read receipts, and cross-version projection (`projectDocumentNote`, `projectTableNote`, `projectFigureNote`, `projectMediaNote`); `@rho-workspace/plugin-tables` adds bounded parsed/view caches, figure-linked views, left-pinned hover checkboxes + sticky-note pin gutter, inline column header locus/note/planned-column chips and readable pending-exclusion rows without number strikethrough. `npm run build`, `test/agent-icons.test.mjs`, `test/native-sessions.test.mjs`, `test/annotations.test.mjs` and `test/resources.test.mjs` (20/20) pass.

Layered Work Graph v2.0 owner support (Agent, Kernel, source): `@rho-workspace/plugin-agent` adds `SessionStart` hook generation in `writeClaudePlugin`, byte-offset incremental native transcript tailing (`listNativeSessionFiles`, `readNativeSessionIncremental`) with project-scope path confinement and secret redaction, a `./mcp-entry` flat 8-parameter `rho_graph_read` tool with 4-vendor `RHO_WIRE_SCHEMA=standard|strict` normalization whenever a grant includes `graph.read`, and SEP-2640 `skills/list` & `skills/get` (`io.modelcontextprotocol/skills` serving `rho.work-graph`); `@rho-workspace/plugin-kernel` separates runtime-hooked file I/O (`cell.observedFiles` via R closure tracers on base/utils/tidyverse/arrow readers & writers and Python `sys.addaudithook` + lazy module hooks) from static `cell.files` mentions, and folds folder variables across `file.path`, `paste0`, `os.path.join` and `pathlib.Path` `/` in `analyzeScriptFlow`. `npm run build`, `test/boundaries.test.mjs`, `test/claude-plugin.test.mjs`, `test/native-sessions.test.mjs`, `test/external-session.test.mjs`, `test/kernel-script-flow.test.mjs`, `test/kernel-lineage.test.mjs` (18/18) and `test/kernel.test.mjs` runtime I/O checks pass.
UI view readiness and flicker-free mounts (Kernel, Figures, Tables, Media, source): `rho.variables`, `rho.plots` and `rho.flow` accept an optional `notebook` view prop; `useKernel` / `usePlot` and `SemanticFigure` keep bounded synchronous resolved-snapshot caches (with `useLayoutEffect` SVG mounting in Figures and `data-rho-figure-state="empty"` for fallback-only non-notebook images); Kernel, Tables and Media panes expose `data-rho-view-state="loading|ready|empty|error"` for deterministic paint-settled capture. `npm run build`, `test/figures.test.mjs` (12/12), `test/kernel.test.mjs` (29/30, 1 Windows skip), `test/resources.test.mjs` (8/8) and `test/owners.test.mjs` (1/1) pass.
Notebook **0.5.24** adds local session supervision (`keepSessions`, `runners/supervisor.mjs`) and notebook-scoped checkpoints (`kernel.checkpoint`, `restore` on `kernel.start`/`kernel.run`, `save` on `kernel.stop`, `checkpoints` on `kernel.read`, `restoredFrom` on sessions): local R and Python processes stay alive across service restarts and reattach over token-authenticated local sockets, while stopping an idle local session or calling `kernel.checkpoint` saves serializable values within byte budgets and records external handles or oversized objects in `skipped`; cold Variables, Sessions, Notebook, Data flow and sidebar values read saved checkpoints without starting R or Python, with Restore, Start clean and Discard controls. 29/30 kernel owner tests pass (1 Windows-only skip), and `scripts/pack.mjs` packs `plugin-kernel` cleanly. Local loopback runs also restored independent branches through OpenSSH and serverctl.
Kernel **0.5.10** lets an embedding conversation select exact Notebook `cellIds` from
native tool receipts, so sessions sharing one connection grant do not acquire each
other's cells. A focused scope regression and the owner build pass; the application
checked the original two cells in its real Harness Studio without rerunning them.
Tables **0.5.1** uses Agent-neutral selection feedback. See the [external work episode](https://github.com/YuLab-SMU/Rho/blob/a70389d5b607c536c7985b3cb61246bab9251e9c/docs/EXTERNAL-WORK-EPISODE.md) for the separate application evidence and limits.

The optional [Semantic figures 0.1.2](../plugins/semantic-figures/README.md) plugin captures native ggtree tree layouts and enrichplot dotplot/cnetplot views from project RDS files. Two separate adapters retain clade membership and term/gene identities; conditional shared selections are readable by Agents. Five owner checks pass; the [Rho episode](https://github.com/YuLab-SMU/Rho/blob/a70389d5b607c536c7985b3cb61246bab9251e9c/docs/SEMANTIC-FIGURES-EPISODE.md) passed with public package data, real R and Chrome, including layout switching, bidirectional linking, reopening and failure recovery. Views remain on Plugins; no automatic Agent interpretation, semantic migration, npm publication or update to the user’s running instance.

Agent **0.4.33** records its shared MCP export, stdio transport and four tools in
`plugin.agent.mcp`. The server and descriptor use `src/mcp-entry.ts`, so discovery
does not maintain another list or start a server. Three intent/unreachable-MCP
regressions pass; Rho separately checked actual stdio tool discovery and its
[plugin disclosure episode](https://github.com/YuLab-SMU/Rho/blob/a70389d5b607c536c7985b3cb61246bab9251e9c/docs/PLUGIN-DISCLOSURE-EPISODE.md).
The [README entry records](../README.md#entry-records) identify the current owner declarations and distinguish capability, UI extension and asset packages.

Agent **0.4.30** lists and reads the Claude Code and Codex sessions recorded for a project folder from the Agents' own files, with where each started, whether another
process holds it now and its resume command; reading starts no Agent and is bounded
by `nativeSessionLimits`. ACP conversations can continue a copy of a session
(`forkFrom`, ACP fork), and the adapter no longer passes inherited Claude Code session
markers that turn off transcript saving. [Native sessions](../plugins/agent/README.md#native-claude-code-and-codex-sessions);
32 Agent owner tests pass. The application's continuity episode with a real Claude
Code is separate from this component check.

Native sessions (source after Agent 0.4.33): Codex keeps every folder's sessions in
one place, and the summary kept for each file did not record which project it was
checked for, so after one project was listed, another project opened in the same
process listed and could read the first project's Codex sessions (and missed its own
when the order was reversed). The kept summary now carries the session's own folder;
`test/native-sessions.test.mjs` fails on the previous source and passes.

Agent **0.4.31**: the MCP bridge sends its client's own `clientInfo` name and version
to the application in `x-rho-client` ([Layered MCP](../plugins/agent/README.md#layered-mcp-and-optional-presentation)),
so a connected Agent can be named by what it reports. 33 Agent owner tests pass.

Agent icons **0.1.0** is a new web-only package: the marks and names of 62 Agents and
model makers. These are mostly lobehub icons (MIT), each identified by whole words of
the name an Agent gave, in catalog order. The build refuses icons with scripts, outside
references or no entry. [Agent icons](../plugins/agent-icons/README.md); 4 tests pass.

Agent 0.4.29 retains native Harness conversations in project-local observations,
with original session/turn/call identities, visible replies, separate tool/exit
outcomes and reported or exact-version results. Its operations and UI entry read and
send nothing; Agent 0.4.34 presents them as Agent conversations, whichever window
started the session, and an application continues one through the Agent's own session.
[Budgets and boundaries](../plugins/agent/README.md#external-conversations)
cover partial records, backwards/conflicting sources, symlinks and writer locks.
Four focused owner regressions pass; the application's real Harness episode is
separate from this component check.

The optional [sclet package](../examples/sclet-plugin/README.md) is the first
consumer of Rho's runtime third-party API 1. It lives outside the base catalog:
public sclet operations, a driver Skill and prebuilt UI share the project's R
session. R 4.5.2/sclet 1.1.0 completed a synthetic 200-gene, 60-cell preprocessing
and PCA trial, result recording and audited report; stale plans were refused.
The application [episode](https://github.com/YuLab-SMU/Rho/blob/a70389d5b607c536c7985b3cb61246bab9251e9c/docs/THIRD-PARTY-PLUGINS-EPISODE.md)
keeps failures and limits. No npm publication or biological validity is claimed.

Review opens the saved question first. Project files are separate from a reply's linked evidence. Annotations 0.5.4 retains the question draft across result changes and identifies the exact subject. Direct replies are distinguished from frozen-context delivery. Console 0.3.8 separates editing from rerunning and preserves pending input. A local browser replay covered both, including a disabled project. Focused checks passed on macOS with four Windows-only skips.
Tables 0.5.3 counts literal column values in bounded complete CSV and TSV captures. Files 0.5.0, Annotations 0.5.4 and Tables supply immutable captures,
version-bound human decisions and explicit multi-field comparison. Documents
0.4.8 adds confirmed selection review and captured text comparison, and hands an
embedding view its editor (`onEditor`); 0.4.9 shows its header controls only while
they can act (Save with unsaved edits, Review with a selection, Highlight changes
while Agent or disk edits remain). Agent 0.4.23
delegates the compatible capture entry to Files and exposes frozen-context delivery
facts. It keeps a command's whole text (8 KiB) instead of its first line, so a
here-document an Agent ran can be read and run again, and the Agent's own words on
what the command is for (`purpose`). The embedding application's
session instructions are appended to the Agent's own system prompt when a session is
created and loaded (ACP `systemPrompt`, append). `describeFile` asks the person's own
Claude Code, with no tools and no kept session, for one sentence on what a file holds
from facts and its first lines, the image itself, or the code that made it
(`describeLimits`); `./models` reads models.dev for image input and prices and
estimates a call's cost when Claude Code does not know it (`modelCatalogLimits`). Console 0.1.0 runs a person's
shell commands in the project folder and retains each one's identity, ending and
bounded output; 0.2.0 adds `./ui`, the person's command line and records for a page to place
among its own; 0.3.0 adds `console.events`, who ran each command and when, for a timeline.
Notebook 0.1.0 (`plugins/kernel`) keeps a live R and a live Python
session per project that an Agent and the person share: cells keep their identity,
order, output as it is printed, plots and the session's variables; interrupt names a
cell and stop names a session; supervised sessions can survive a host restart. Its
`kernel.inspect` reads one value as its session describes it (table, model, vector,
list, function) with a page of it and the code that reaches each part, without
starting, waiting for or changing a session, and each cell names the values it made,
changed and removed. While a cell runs, a local R session on macOS or Linux is read from a
copy of itself forked when the cell started (as it was then, `runningCell` naming the cell),
unless its values exceed the configured share of memory. Windows, servers and Python
offer completed-cell summaries, cached pages and identified PNGs with `snapshot: true`.
New or unavailable parts return `busy` until the cell ends. A cell run by an Agent the person connected
from its own window is named for that Agent (the application's `agents`), not "An Agent". Notebook 0.4.0 draws its own views: `./ui` holds the Notebook, Variables,
Plots, Data flow, Servers and a value's view, registered as six components, and `./code` the
statement, load-code and data-flow functions that moved from Rho. Notebook 0.5.0 adds
`kernel.events`, who ran each cell, when, where and how it ended; the contracts package carries
the shared event shape (`timelineContract`) and a descriptor's `timeline` names a plugin's events read. Markdown 0.2.0 ticks to-dos in place, edits with a formatting toolbar
and hides comment-only lines; its view contract stays 0.1.0. The earlier
code/highlight/command-output work is retained.
Agent 0.4.24 has both ACP adapters drive the person's installed `claude` and `codex`
(selected path, `CLAUDE_CODE_EXECUTABLE`/`CODEX_PATH`, else `PATH`), so an application
can omit the adapters' optional native clients. A missing client fails the message
before the adapter starts, with a reason naming it ("Codex was not found on PATH"),
where the adapters reported only a closed connection. The pack script adds Notebook and
Skills, with Notebook's two runners as its only non-`dist` files.
Agent 0.4.26 passes Claude Code a step cap only when the application sets one, and takes
`preferred` settings for a new session: each applies only where the person chose nothing,
the Agent offers the value and the session opened with a value it replaces (Rho prefers Auto
over Manual). Agent 0.4.27's MCP bridge waits for a call as long as the `waitMs` it asked
for plus 30 s, over `node:http`: a 30 s cut-off, and fetch's 300 s one, had ended Notebook
cells still running within their wait with an unknown outcome. Agent 0.4.28's bridge reports a
refused connection — Rho not running at the connection's address — as `unavailable`, with
nothing delivered, instead of an unknown outcome. Notebook 0.5.3 starts a session with a program the
project names (`kernel.run` `interpreter`, such as `.venv/bin/python`, kept for later sessions),
records each session's and each cell's program and version, and lets a caller start again a
session only it ran cells in. Notebook 0.5.4 names, under each cell and each variable, the cell
that made what it read and the later cells that read what it made; reads a script's values from
its text alone (`scriptFlow`, R and Python), drawn as Data flow's boxes for a script beside its
editor (`ScriptFlowView`) and for a cell that makes its values over three or more steps; and has
its runners look at path-like strings first, so a script's labels no longer crowd out the figure
it writes last. Documents 0.4.11 lets a page keep the editor's `flow` switch. Notebook 0.5.5
redraws Data flow as a graph of values from the files read to the results, with functions and
constants named on what uses them, a bar to trace one result and the chosen value's path and
details; each node is titled with the meaning its `# means:` comment gives, with its name beneath (the
Agent writes these, and `scriptFlow` and each session cell read them from the text: `sessionGraph`,
`scriptGraph`); `lanes`, `related`, `flowPath` and `scriptStepAt` are gone. Notebook 0.5.6 says
"on this machine" in the Overview only for a live session: the project Rho ships listed its
ended sessions, recorded where the example was made with R 4.5.2, as "R 4.5.2 on this machine"
on a Windows machine with R 4.5.1 ([Rho#112](https://github.com/YuLab-SMU/Rho/issues/112)). On
Windows it also starts a local session without a POSIX `C.UTF-8` value in `LC_ALL`, `LC_CTYPE`,
`LC_COLLATE`, `LC_TIME` or `LC_MONETARY`, which an Agent's Git Bash passes on to Rho: Windows has
no such locale, so R warned at startup, ran in the C locale and printed "3 × 2 中文" as
"3 <U+00D7> 2 <U+4E2D><U+6587>". The new Windows test fails without the change; in that
environment the kernel tests also left an R session that kept the test file from exiting.
Notebook 0.5.16 lets several notebooks share a project's sessions: `kernel.run` takes `notebook`,
an identity its cell keeps, and a Notebook view given one lists the cells run in it and runs its
own there, while the view without one lists every cell and names the notebook of each. There is
still one session per language, with one numbering and one set of values.
Console 0.3.2 adds the person's terminal (`TerminalHost`, `console.terminal.*`): their shell on a
pseudo-terminal that a few lines of Python open on macOS and Linux, with the last 1 MiB of output
kept for the page that draws it. It ends with Rho; Windows has one from Console 0.3.6 (below).
Notebook 0.5.17 gives the live sessions one set of views. Sessions (`rho.sessions`) shows each
language's process, where it runs, who started it, its cells and what it holds, with Interrupt,
Restart, Stop and Start; `kernel.start` starts a session without a cell, the person's alone like
`kernel.stop`. Variables unfolds a value in place through `kernel.inspect`, grouped as Data,
Values and Functions, sorted and found by name. Given the page's links, the Notebook shows each
plot as a thumbnail that opens Plots and its session as a chip that opens Sessions, without its
own strip or variables pane. Restart on a server and the Python session were not tried.
Notebook 0.5.18 gives each notebook its own R and Python sessions: `kernel.run`, `kernel.start`
and `kernel.inspect` name the notebook (none: the project's), a value made in one is not in
another, and at most 8 sessions run at once in a project. Variables, Plots and Data flow follow
the notebook last worked in, and Sessions lists them by notebook. Console 0.3.3 lets an Agent use
a terminal: `console.terminal.screen` reads what it shows as text (`@xterm/headless` 6.0.0, MIT),
after waiting for output past an offset to come and stop; `write` keeps the latest input of
anyone but the opener as `typedBy`. Notebook 0.5.19 calls the project's own sessions the
Project notebook and shows the first Notebook drawn until another is chosen. Console 0.3.4
records each command run in a zsh or bash terminal (`console.terminal.commands`): who typed it,
the folder, the exit status and the start of its output, from marks the shell prints with a
nonce, and gives the shell a history file of its own; macOS zsh and bash were run, Linux was not.
Console 0.3.5 records fish (hooks) and sh, dash and ksh93 (marks in the prompt; the command is
the line read from the screen, checked against the lines typed, so a line dash read after it
was typed ahead is recorded as it ran); mksh and pdksh, which scroll a long line sideways, keep
Rho's history but are not marked. A command's output is read line by line from the emulator:
past the record's 16 KiB a file keeps the first 512 KiB and last 64 KiB with the gap counted,
and the last 4 screens a full-screen program left, under 64 MiB per project
(`console.terminal.output` reads it in pages). macOS bash, zsh, /bin/sh, dash and ksh and Debian
12 arm64 bash, fish 3.6, dash, ksh93u+m and mksh were run: 17 and 19 console tests passed.
Notebook 0.5.21 draws a cell as notebooks do, after the user judged the gutter's language pill
over a lone number and the chips beside the new cell's code ugly: the count beside the code's
first line, who and why only for an Agent's or a named cell, how it ended under the code, the two
ways to run it again over the code's corner, the language named on a cell only among cells of
both, and a new cell drawn as a cell with its code coloured as typed. A page may place the
session's state and where it runs in a bar of its own (`toolbar`). Views only; the builder's
reading in a real browser at three widths.
Notebook 0.5.23 edits a cell where it stands and completes what is typed. Its Overview work
section accepts the host application's Notebook-name map, so a named Notebook is shown in the
section heading and each session row instead of falling back to the generic label. `kernel.run` takes
`replaces`: a new cell in the place of an ended one of its notebook and language, the earlier run
kept in the record and shown under it. Pressing a cell's code makes it a box to type in; that box
and the new cell are the page's editor when the page gives one (`codeBox`). `kernel.complete`
gives the names a live session offers after a line being typed, in R (its console's completion,
plus a table's columns in a subscript and installed packages in `library()`) and in Python,
without running a call, starting a session or waiting for a cell. The builder's reading in a real
browser. Python also completes keyword arguments and import names without calling a function, evaluating annotations or importing packages; a rerun after a session ends stands in its new session, leaving the old cells in theirs. Real R/Python sessions passed editing, completion, error repair and rerunning after stop locally and over SSH in Chrome; a conversation Studio passed with a controlled ACP peer and real Python cells ([application record](https://github.com/YuLab-SMU/Rho/blob/a70389d5b607c536c7985b3cb61246bab9251e9c/docs/NOTEBOOK-FOLLOWUP-EPISODE.md)). The owner suite ran 227/235, none failed, with five Windows-only and three unavailable Python plotting checks skipped.
Notebook 0.5.1 runs local R sessions on Linux. Node hands the R runner its answer descriptor
as a socket, which Linux will not open as `/dev/fd/3` (ENXIO); there a `cat` that ignores
the session's interrupts relays the answers. Printed text after a mark now waits up to a
second for that mark's answer, and joins the answers' queue instead of landing at once, so
output keeps its order whichever stream arrives first (the relay, ssh, or a held answer
released by its mark: on macOS a warning sometimes landed after the value printed below it).
On Debian 12 arm64 the local Notebook tests went from 7 passed and 5 R failures to 12 passed
(Matrix absent, one skipped).
On Windows a process an owner starts and stops as a group (a Notebook session, a Console
command, an Agent client) gets a console of its own without a window, which what it starts
shares, so no window opens. Interrupt and Stop raise Ctrl+Break on that console, or Ctrl+C for
a Python session, which turns its Ctrl+C handling back on so that a wait ends at once; a stop
that is not obeyed ends the process tree (`taskkill /T /F`). A process id Windows may since
have reused is not signalled. Notebook 0.5.2: R there cannot open descriptor 3, so the host
serves a named pipe the runner opens, and printed `\r\n` becomes `\n`. Console 0.3.1 runs
cmd.exe unless a shell is named. Agent 0.4.25 looks for `claude` and `codex` with PATHEXT's
extensions (`claude.exe`, an npm `codex.cmd`) and compares Windows paths in either case.
Files 0.5.1, Documents 0.4.10 and R 0.4.2 name project paths with `/`, and skip directory
flushes, which Windows refuses (EPERM). Annotations, Markdown and HTML accept Documents
0.4.10; Markdown named only 0.4.7 before. Requirements 0.4.2 sends its dependency probe as one
line of fixed text, with the project library path in the environment: on Rho's Windows CI runner,
Rscript 4.6.2 ran only the first line of a multi-line `-e`, and nothing of one naming a path with
characters cmd treats specially, exiting 0 both times, so managed R runs there were refused as
unknown. Its output is split on CRLF too.
Console 0.3.6 opens the terminal on Windows ([Rho#116](https://github.com/YuLab-SMU/Rho/issues/116)):
the console host Windows runs for a pseudo-terminal (`conhost.exe --headless`, as ConPTY starts
it) with a few lines of Windows PowerShell as its first program, both part of Windows, so nothing
compiled ships. The bridge turns Ctrl+C back on for the shell (a program started in the background
passes on a flag that ignores it: with it, Ctrl+C reached nothing), says the shell's exit code
(the console host always ends with 0), and keeps the shell and all it starts in a job object it
ends after the grace period when Rho closes the terminal (a subshell Git Bash forks as its console
closes otherwise stayed for minutes, holding the folder). A size goes in as `CSI 8;rows;cols t`.
The shell is the one named, else pwsh, Windows PowerShell or ComSpec. The console host passes a
shell's marks on at once but draws its text on its next frame: with no wait 5 of 30 marks came
before the output they followed, so a shell waits 50 ms before each (30 of 30 in order), and
output is read as rows scroll off the screen or at the command's end, as the host repaints rows.
PowerShell 5.1 and 7 are marked through PSReadLine (`PSConsoleHostReadLine`, `prompt`), with
their history in Rho's file and exit codes unsigned; Git Bash through bash's hooks with Windows
folders; cmd.exe is not marked. On GitHub's Windows Server 2022 runner (console host build 20348)
a full-screen program was not seen as one and kept no screen, as that host draws its screen as
the main one. Console 0.3.7 wakes a reader waiting for quiet when recording begins only on
Windows, where a reader from the start waits for the first prompt: elsewhere that wake ended the
wait early, and a ksh command typed then was taken as typed ahead (macOS CI). Agent 0.4.35 starts a batch file (an npm `codex.cmd` or `dsh.cmd`,
which Node 24 refuses with EINVAL) through cmd.exe with each argument escaped, refuses an argument
over several lines for one, and says the reason an ACP Agent gave for an internal error (a Claude
Code older than the adapter's: `unknown option '--plugin-dir-no-mcp'`). Notebook 0.5.20 answers a
program named in a missing folder of the project as `not_found` rather than outside it; Windows R
cannot fork. Explicit preview requests use the last completed cell where available.
On Windows 11 x64 (Node 24.15.0, R 4.5.1, Miniconda Python 3.13.9, pwsh 7.7.0, Windows
PowerShell 5.1, Git Bash 5.2) the owner suite passes 218 of 229 and skips 11: the three `/bin/sh`
terminal tests, whose Windows counterparts pass, five for remote places (Unix only), the two
fork tests and ComplexHeatmap (not installed). Real Claude Code ran in Rho on Windows (Rho's
episode); Codex was not run. Application composition and installation are checked by Rho,
separately from component checks.

| Owner | Implemented boundary | Material limit |
| --- | --- | --- |
| Files | Independent digest-checked snapshots with path/time/source; original bytes survive overwrite/delete; legacy registration unchanged | 8 MiB snapshot default, existing 512 MiB/1024-resource store; no inferred production claim |
| Annotations | Sub-resource sticky notes and questions (`document`, `table`, `figure`, `media`, `resource`), draftless `{ text }` or frozen drafts, conditional `update` and `delete`, `agent:*` read receipts, cross-version projection and append-only decisions | Only embedding-authenticated humans record review decisions; Agents delete only their own un-replied notes; later versions inherit no review approval |
| Tables | One to sixteen numeric field pairs, explicit keys/namespaces/mapping, full/left/inner join, before/after/delta and row presence | Missing row/null/zero differ; invalid mapping/duplicates/non-finite delta refused; no inferred scientific comparability |
| Documents | Single shared buffer, own undo, disk conditions/merge, native-edit hook, snapshots; confirmed range review and immutable text comparison | Disk/buffer capture stays distinct; 1 MiB comparison read and 64 KiB preview |
| Agent | Claude/Codex ACP, native tools normally, optional Core, bounded activity/commands, frozen contexts, explicit response facts and tool-less one-sentence file descriptions | Unknown outcomes preserved; no arbitrary session-history access or human decision authority; a description is generated and unchecked |
| Agent icons | Marks and names of Agents and model makers, looked up by the words of the name an Agent or its client gave; one-colour marks follow the theme's ink | A name that matches no alias gets no mark; a mark identifies its owner only, from lobehub 1.102.0 or the product's site |
| Markdown | Optional reader over Documents with to-dos ticked in place, an editor with formatting controls, relative links/media and math | Same buffer; not an additional document owner; a to-do whose line moved is left alone |
| Console | Person-run commands in the project folder: change identity, process-group stop, exit/signal, head-and-tail output, continuing/unknown after restart | 200 records, 4 running, 1 MiB kept output (64 KiB tail); the host decides who may run; never reruns a known identity |
| Notebook | Live R and Python sessions shared by an Agent and the person: per-caller cell identity, one queue per session, streamed output in order, R and matplotlib plots, variables, interrupt by cell, stop by session, rho-closed/unknown/not-run after restart | 16 waiting cells, 256 KiB output and 8 plots (4 MiB each) per cell, 500 cells, 200 variables; a cell's own memory and time unbounded; the host decides who may stop |

The Rho [review episode](https://github.com/YuLab-SMU/Rho/blob/a70389d5b607c536c7985b3cb61246bab9251e9c/docs/REVIEW-EVIDENCE-EPISODE.md)
records real airquality, Python/R and browser observations. A context read differs from a new explicit reply; responses already frozen into a context do not count as answers to that new context. A Codex permission without a title uses its original tool update's name; native tool spelling and original permission scope remain.

Native tools and ordinary files remain normal; Core is optional. The existing
execution/resource/domain/model boundaries are unchanged. Selected service ports
do not install other owners. Fixed datasets, months and analysis methods remain
in application scenarios, not generic contracts. Archives retain new decision
fields and exact resource provenance. Old archives without them remain readable.

Earlier work includes source-folder confinement; Documents merge/undo and the Claude edit hook; finite table paging/selection; feedback original-identity recovery; Agent ACP settings, idle observation and external-client relay; named-file capture; optional owner UI entries and pure schema/discovery imports. Their original observations remain in Git and the individual READMEs/examples.

No component result proves the assembled application's macOS installation, Windows/Linux support, scientific correctness or human usability. Independent researcher use and physical IME remain unobserved. Rho owns the selected assembly,
Graph, capture timing and evidence export. Core execution behavior was not changed.
