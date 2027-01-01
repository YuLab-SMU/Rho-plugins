# Notebook

`@rho-workspace/plugin-kernel` 0.5.34 keeps a live R session and a live Python
session for a project and for each of its notebooks, on this machine or on a server: one the
person manages with Hoploom, reached through it, or one reached with ssh. An Agent's cells run
in the project's own sessions unless it names a notebook.

When the host stores the index in SQLite, keep the database and the Notebook
folder together. If either the index for saved pages or the folder for a saved
index is missing, reading stops. Restore the matching project backup before
continuing. Keep earlier receipts when a cell's outcome is uncertain.
The host passes its record store to readers and writers. A failed commit
leaves recovery to that store. Opening a migrated project without the store
fails at the project marker. A migration directory also blocks standalone
writes before they can create output pages.

`KernelHost` runs each cell in its language's resident process, in the project
folder: what one cell defines is there for the next, whoever ran it. R code runs
top-level expression by top-level expression in the global environment, printing
visible values as the console does, and the first error stops the rest of the cell.
Python code runs in one namespace and shows the value of a cell's last expression.
Each cell keeps what it printed, as it is printed, with its messages, warnings and
error in their place among the printed lines, and the plots it made (R base and grid
graphics, and matplotlib figures in Python, as PNG files). R draws on one recording
device that stays open for the session, as the console's does: a later cell can draw
over an earlier cell's plot (a line over its points) and reports the plot it changed,
and each page is recorded before a new one starts, so a sourced script that draws two
plots keeps both. Calls that only set graphics state (`par`, `palette`, `layout`) do not
make a page new.

For R previews with an Xlib default and no display, the runner uses Cairo if
available. This leaves the session's graphics options and the devices opened by
the script alone. A preview error marks the cell as failed after evaluation.
Earlier output and variables can still be present. Check them before rerunning
code with side effects.

In a shell with `draftAgent`, the person can ask about a failed cell, a cell that
did not run or one with an unknown outcome. The draft identifies the original
cell and includes excerpts of the code and diagnostics. The view keeps the start
and end of long text and marks the gap. The limits in `notebookViewLimits` are
`helpCodeChars` (2,400 characters of code) and `helpOutputChars` (2,000 each for
the problem and output). The action sends no request to an Agent or the runner.

A host constructed with `extensions.r` and `extensions.python` hands those
files to each local R or Python session it starts (`RHO_KERNEL_EXTENSIONS`); the Figures
plugin's describers are such files,
and a plot it described names its `figure` (layers, marks, how many are bound) or why it
was not described (`figureProblem`), and `figureRecord` returns the record beside the
PNG. A page the code saves to a project file on a device of its own (`ggsave`) is found by
the extension's `saved_page()` and described when the cell ends, at the size it was saved
at; the cell's `saved` names each such file with its bytes and SHA-256 and the figure's
summary or `figureProblem`. When several paths have the same bytes, `savedFigure(sha256)`
returns a `byPath` lookup for the latest matching record at each path. A unique match
returns the record directly. Changed bytes need a new record. A device
the code opens on a file (`png()`, `jpeg()`, `tiff()`, `bmp()`, `svg()`, `pdf()`, `cairo_pdf()`)
is noted with its file: the runner traces those functions and `dev.off()` in grDevices, so
`png` prints as a traced function. Its pages are recorded as they are drawn, and when
`dev.off()` closes it the last page (each page, for a name numbered with `%d`) is offered to
the extension like a ggsave page; a PDF of several pages is named with a `figureProblem`. A
device the code left open stays the current device in the next cell. A device opened through a
copy a package imported before the session started is not seen.
In Python, `Figure.savefig` (and so `plt.savefig`) is watched once `matplotlib.figure` is
imported: a figure saved to a file in the project is described as savefig wrote it and named
in `saved` when the cell ends, also when the cell closed the figure. Python closes its
figures after each cell. After each cell the
session lists its variables with their type, size and a one-line summary.
Each cell also names the values it made or changed (`defined`) and, when neither list
was cut, those it removed (`removed`). It names the values it read (`used`): the names
its code mentions, other than as a whole assignment's target, that the session held
before it ran. The arguments of a function, lambda or comprehension and what it assigns
for itself are its own (in R only `<<-` assigns from within a function), and the field
after `$` or `@` is part of its value. A name the cell assigned before it mentions it (in an
earlier statement, or a loop's variable in its body) is the cell's own, so a cell run
again does not read the value it replaces. A value changed in place (`m$x <- …`,
`d['b'] = …`, `x += 1`) counts as defined. It names the project paths its string
literals named that existed before it ran or after (`files`, each `read`, or `wrote`
when the file appeared or its size or modification time changed), as paths within the
project; a path outside the project is left out, and so is a string used as a key or an
index (`d['raw']`, `ann[, c("Locus.Tag")]`). A folder's path ends in `/`: it was
written to when it appeared or its entries changed, and a folder holding another named
path is left to that path. These come from the code as written, without running it
again: a name built at run time, a file named by a variable or one written by a function
the cell called is not seen. A value of an S4 class that `readRDS` has just loaded is
listed with its size at once, as printing it would show it.

`events` gives each cell as a timeline event, newest first, without its code or output:
who ran it, from when it started (or was queued) to when it ended, its language and place,
its purpose or first line of code, and how it ended (`done`, `failed` for an error,
`stopped` for an interrupt or a cell that never ran, `running`, `unknown`). The descriptor
names it as its `timeline` read (`kernel.events`).

`inspect` reads one value of a live session as its session describes it, by name and
by a path of parts within it (a list's element, a column, a model's component, an
attribute), with the code that reaches it (`fit$coefficients`, `d['b']`). It answers
what kind of thing the value is (table, model, vector, list, function, single value or
other), its class, size and facts, and a page of it: a table's rows with each column's
type, missing count and summary, sorted by a column on request; a model's formula, fit
statistics and coefficients (R `lm`, `glm` and other fits with `coef`, `htest`;
statsmodels results; scikit-learn estimators); a vector's elements and, when
categorical, its counts; a list's parts; a function's code; and otherwise the value as
printed. With `picture: true`, an R value that draws when it is printed (a ggplot)
comes with a PNG of what it drew last, drawn on a device of the reading's own with
Cairo where R has it; the Notebook's value view asks for it, and a reading without it
carries no picture. Reading never starts a session, waits for no cell, runs nothing the
person wrote except the value's own printing and changes nothing; a cell asked for
during a reading of the session itself waits for it.

While a cell runs, a local R session on macOS or Linux is still read. When the cell
starts, the session forks a copy of itself: the operating system shares the session's
memory with the copy, and only what either changes afterwards is held twice. The copy
answers readings left as files in a temporary folder of that cell, so a value is read
as it was when the cell started: `runningCell` names the cell and `afterCell` the one
before it, and a name the cell has made since answers `missing` and says so. The copy
runs nothing of the cell, prints nothing and is not among the session's own parallel
children (`parallel::mcparallel(detached = TRUE)`); the random number stream is where
it was. It ends with the cell, with an interrupt's cell, and with the session. A
reading of it that takes too long interrupts the copy alone, never the cell. The copy
draws a picture with Cairo only: R's own PNG device on macOS ends a forked process, so
an R without Cairo says the drawing shows when the cell ends. Windows, Python and remote
sessions have no live memory fork. Set `snapshot: true` on `kernel.inspect` to
accept a dated preview from the preceding completed cell. Variables and Object
request this mode. An identical earlier inspection can supply its page. Otherwise
a top-level name can supply its summary and, with `picture: true`, its last
identified matplotlib or ggplot drawing from that cell. The reply includes
`runningCell`, `afterCell`, `readAt` and the source of the preview in `problem`.
A new name, an uncached nested part or a page that cannot be answered still
returns `busy`. The runner never evaluates a new expression during that cell.
The per-session `inspectSnapshotBytes` budget defaults to 4 MiB of serialized
pages. Older entries go first, oversized entries are skipped and the next
completed cell clears the cache. Drawings reuse the retained PNG within
`inspectPictureBytes`.

Measured on a Mac
with R 4.5.2, the copy adds about 10 ms to a cell (2 ms of it the fork in a small
session, 9 ms beside a 4 GB matrix), and a reading of it takes 30 to 130 ms.

Each notebook of a project has sessions of its own. `kernel.run`, `kernel.start` and
`kernel.inspect` take an optional `notebook`, an identity (a letter or digit, then up to 63
letters, digits, `.`, `_`, `:` or `-`) that the cell and its session keep; without one they
are the project's own notebook's. A value made in one notebook is not in another, and cells are
numbered by session. At most 8 sessions run at once in a project (`maxSessions`); a cell or
start that would begin another is refused, naming those that run, until one is stopped. The
Notebook view (`SessionPane`) given `notebook` lists the cells run in it and runs its own in its
sessions; without it the view is the Project notebook and lists the project's own cells. In a
conversation's record it lists that conversation's cells wherever they ran and names the
notebook of each, from the `notebooks` names the page hands it. A notebook shown in several
views is one notebook. Variables, Plots and Data flow show the sessions of the notebook the
person last showed, pressed or ran a cell in (`showNotebook`, `useShownNotebook`), at first the
first Notebook drawn (`firstNotebook`), with a choice in their header when more than one
notebook has a session; Sessions lists every notebook's.

After Start, Restore, Start clean or Restart, Sessions passes the returned
notebook and language to the host through `onOpenSession`. Open notebook
on an active card uses the same route. In Notebook and Console, the session
menu shows the notebook, language, location and job or process ID when known.
Choosing a session opens its own notebook without sending code or starting a
process. When Run would start another Slurm job in the same language on the
same server, the prompt offers a way back to the running session.

A cell keeps its `changeId` per caller: repeating the same identity returns the same
cell and never runs it twice. Cells run one at a time in their session, in the order
they came. Running the first cell of a language starts that session; reading never
starts one. Interrupt sends `SIGINT` and stops the running cell while the session and
its values remain. Stop ends the session (`SIGTERM`, then `SIGKILL` after a grace
period); the running cell ends with an error and waiting cells are not run.

On Windows a session on this machine runs `Rscript` or `python` on a console of its own
without a window. The standard Windows x64 R launcher in `bin/Rscript.exe`
can exit on Ctrl+Break even when R handles the interrupt. For this layout the
kernel starts `bin/x64/Rscript.exe` in the same installation directly. This
keeps the session and its variables available to the next cell. A program
named by the project still runs by the name supplied. Other layouts and
linked x64 folders keep the configured launcher.
Interrupt raises Ctrl+Break on that console for R
and Ctrl+C for Python, whose runner turns its Ctrl+C handling back on so that a wait ends at
once. If Windows cannot find PowerShell, the host can send Python's Ctrl+C
through its configured Python in isolated mode. A failed or timed-out helper
never triggers a second signal.
When Stop or shutdown ends a supervised session, the supervisor calls the
system `taskkill /T /F` while the runner still identifies its process tree. If the
tool fails or exceeds `stopGraceMs` (3 seconds by default), the supervisor tries
to end the runner directly. Descendants may then survive. Detaching keeps the
session alive. Direct sessions still use Ctrl+Break on Stop. R cannot open descriptor 3,
so its answers come on a named pipe the host serves and names in `RHO_KERNEL_ANSWERS`. R and
Python end printed lines with `\r\n` there; a cell keeps them as `\n`, as elsewhere.

A session on this machine runs `Rscript` or `python3` from PATH until the project names
another program. `kernel.run` takes `interpreter`, a program in a folder of the project
such as the python of a virtual environment made there (`.venv/bin/python`): its folder
must resolve inside the project, while the file may be the link a virtual environment makes
to the Python it was made from, and it is started by that name so the environment is the
one that runs. A path outside the project is refused (`scope`), as is one that is not a
program (`not_found`) and one named for a session on a server. The project keeps the last
program named for each language, so later sessions, the person's too, start with it; one
that is gone is forgotten and the default runs. A cell naming another program than the live
session's is refused while anyone else ran cells in that session; a session in which only
the caller ran cells, none of them running, is stopped (recorded as stopped by that caller)
and started again with the program named. Each session records the program it ran as it
reported it (`sys.executable`, R's `Rscript`), relative to the project when it is in it, and
each cell keeps the program and version that ran it, since a cell outlasts its session's
record. The Notebook and the Overview name such a session by its environment's folder
(`Python 3.13.5 · .venv`). Where one session ends as the next starts, at the same instant,
the Notebook lists the end first.

A session can run on a server. A place names the server, a folder there (absolute
or `~/…`) and setup lines run in that folder before a session starts (`module load R`,
`conda activate env`). For a direct connection, setup lines that make the folder (`mkdir -p`) run in the home folder
while it is not there yet; a check runs them too and reports the folder they leave. For a saved
[Hoploom](https://github.com/xiayh0107/hoploom) host, use `via: hoploom` and its alias.
Rho calls `hoploom exec` with the host's saved settings. With no explicit program it
looks for `hoploom` on PATH first and falls back to the legacy `serverctl` executable.
The `serverctl` option and recorded `via: serverctl` places and checkpoints still work.
If you omit `via`, a matching alias selects Hoploom. Editing a managed place on the
same server keeps its original identity even when the registry is unavailable.
Another server is an
ssh destination (a Host in the person's ssh config, `user@host` or
`ssh://user@host:port`). The project chooses where each language's next session starts
(`use`, this machine unless chosen); a cell may name a place for a session that is not
live yet, and a cell naming another place than the live session's is refused, since
its values stay where they are. ssh runs as the person's own setup has it (their
config, keys and agent) in batch mode, so it never asks for a password or accepts a
new host key; when it or Hoploom cannot log in, what it said is the session's
problem. On macOS and Linux, direct SSH shares a connection per server using
`ControlMaster` and sockets in `/tmp/rho-ssh-<uid>`. On Windows, each direct
SSH request opens a separate connection, including a listing or an interrupt.
Batch mode, connection timeouts and keepalives still apply. Hoploom manages
its own connection reuse with `--reuse 60`.
The session runs in a login shell (`bash -lc`), so module systems and conda set up R
and Python as the person's terminal there has them, and what that shell prints on the
way in is not taken as an answer. A login whose character set is not UTF-8 (no locale,
or the client's locale not installed there) takes a UTF-8 `LC_CTYPE` the server has, so
text keeps its characters; a set `LC_ALL` is kept. The runner is sent on the session's own input and
kept in `~/.cache/rho/kernel/` under its digest; nothing else is installed. Its answers
come on ssh's standard output and what the code prints on its standard error, so a
server session's printed standard output and error are one stream. Plots are drawn in
the session's temporary folder there and sent with their answers. Interrupt and stop
signal the session's process group on the server through the selected transport. Without supervision, when
the connection is lost (ssh ends with 255), the session ends as `disconnected`: the
running cell is `unknown` and its process on the server was not seen to end; nothing
is run again. Through Hoploom, a session lasts at most Hoploom's limit for one
command, 7 days, and then ends with that said. A check connects and reports the system, the machine's name, the folder
as the server resolves it after the setup lines, R with jsonlite and Python with matplotlib. A session
reports the machine it runs on (`host`) and its folder. Lineage paths in a server
session are within its place's folder.

How a server is used is the server's own: its environments, where heavy work goes and
what to avoid there are written in the skills Hoploom binds to it, not here.
`servers()` (`kernel.servers`) reports the installed version when available and reads
Hoploom's registry without connecting. It lists each
server's name, system and tags, and the skills bound to it with Hoploom's status for
each; a server's address and account stay with Hoploom. `serverSkill(server, name)`
(`kernel.server.skill`) reads one skill's `SKILL.md` (up to 256 KiB) where Hoploom
resolves it. Every listed skill and every read result carries `kind: server`, the
server alias as `owner`, `mutable: true`, its resolved `source` and `path`, and
`access` routes naming `kernel.servers` and `kernel.server.skill`. Hoploom resolves
a server's skills together and fails when one is missing or invalid; then none of
them is read, as Hoploom intends. The Agent's
instructions say to read a server's skills before naming a place or running code
there, and to follow them, for example in the place's setup lines; they guide work on
that server and grant nothing.

For direct editing, `serverDocument` reads one existing regular file under the
selected place. It uses the same transport and a short Python 3 command on the
server. No kernel starts. Hoploom carries new bytes on binary stdin. Both reads
and writes use `remoteListTimeoutMs` (30 seconds by default) and the editor's
`maxBufferBytes`. Excess bytes are refused. A missing reply leaves the save
unconfirmed. Each directory below the root is opened without following links.
The helper checks the root identity and the original content digest, writes
a temporary file alongside the original, preserves owner, group and permission
bits, checks the file again, then replaces the name atomically. It refuses
multiple hard links and setuid or setgid files. Uncoordinated external writers
can still race the final check. The replacement does not promise to retain
extended attributes or custom ACLs.

For Slurm, set `place.slurm` with a partition name, `cpus`, `memoryMiB` and
`minutes`. Each new R or Python session requests a single task on one node
through `srun`. The login host runs the relay. The job excludes that host.
The compute step checks its job ID, name, owner, state, partition and node
against `scontrol` before setup or restore. Python 3, a shared home cache and
an existing shared working directory are required. The job must name the
worker by its short hostname. A start waits up to 30 seconds for resources
within `remoteStartTimeoutMs` (90 seconds by default). An unsuccessful start
leaves queued cells unrun. Slurm enforces the requested time even while idle.

The session reports `slurmTime` with `endAt`, `saveAt`, `source` and `status`.
The host uses the verified job's elapsed time and limit. If the scheduler
omits either duration, the requested minutes provide an estimate. Refreshing
a verified job corrects a changed deadline. Sessions counts down locally.

The connected host schedules a checkpoint `slurmCheckpointLeadMs` before
expiry (120,000 ms by default, at most half the allocation). It waits for
the queue to drain. A later completed cell in that window schedules another
save. A current manual save keeps its larger budget. A failed save keeps the
previous snapshot for explicit recovery. An empty workspace disables stale
automatic recovery. Check `skipped` for values outside the automatic limits.

The browser can close. Keep the service and remote connection running.
Reattachment before expiry resumes scheduling for the same allocation.
A long cell, disconnect or early termination can prevent the save. The timer
never submits a job. The next start or cell at the same place loads the
active checkpoint for that notebook and language before running code.

When both `srun` and `scontrol` are present, Check probes login tools without
running setup. A new direct launch is refused. After Slurm is enabled, a
pre-existing direct session retains its values but refuses new cells. The
person can stop or restart it. Reattachment retains the job and compute PID.
Interrupt targets the original named job with SIGINT. Stop closes the input
first so an idle runner can exit normally.

The Sessions view names the host the runner reported. A host can offer
`kernel.session.resources` for a connected remote session. For scheduled jobs
the relay checks the scheduler record against the job ID, user, session name
and compute node. It omits process samples because the PID belongs to the
worker. For direct sessions the probe uses Python 3 on the same Linux host and checks the process owner and identity
against the running supervisor's lease and parent PID, or a direct runner's
session marker. It starts no kernel, runs no setup or cell and requests no
allocation. An alias that connects to a different machine cannot verify the
runner. Concurrent checks share one request per session. The host stops the
probe and reports an error past `remoteResourceTimeoutMs` (18 seconds) or
`remoteResourceBytes` (16 KiB of response by default).

The process sample covers the runner alone. Slurm job data comes from
`scontrol`, with `sacct` for missing request or allocation records. When
available, `sstat` reports mean CPU time and peak task RSS for up to three
steps, with an ellipsis for further steps. Controller state and node-wide
allocations have their own labels. Missing accounting stays unknown.

With `kernel.place.connection` enabled for a managed place, one Hoploom
command handles folder listings and document reads under the selected root.
The stream uses Python 3 and accepts only a probe, a listing or a read.
Conditional saves and explicit copies use their own commands. Changes to
the place, removal and host shutdown close its file connection.
The host keeps at most one stream per place (`maxPlaces`). The default
`remoteBrowseIdleMs` closes an unused stream after five minutes. At
`remoteBrowseQueue` (16 outstanding requests) the host refuses further
reads. A timeout at `remoteListTimeoutMs` closes the stream and rejects
pending reads. A later read can reconnect within the renewal period.
It checks the same root identity and never replays a write.

Ordinary folder listings skip the extra Bash login profile. Sessions still load it.
The browser keeps up to eight recent listings per client in memory, evicting
the oldest when full. A return visit can show names and metadata for up to
five minutes after a read while checking the same location again. Failed
reads clear the preview and offer a retry. Opening and saving a file always
use the server independently of this preview.

A place's files are listed and copied within its folder only: a path with `..`, or one
that leads out through a link, is refused, and a link is not copied. A listing names
entries with kind, size and modification time (whole seconds); listing uses GNU `find`
or BSD `stat`. A copy lands in the project at `remote/<place>/<path>` with its size,
time on the server and SHA-256 digest; a copy that was changed here since it was made
is not replaced. The host can also reject a write if its editor has unsaved changes.
Changing the server or root folder or removing the place drops its copy records and
leaves the local files in place. A place with a running session cannot be removed.

With `keepSessions: true`, a local session runs under a resident wrapper
(`runners/supervisor.mjs`, authenticated by a random token on a mode-`0600` Unix socket
or Windows pipe recorded in `.rho/plugins/kernel/leases/`): `close()` detaches from it
so its R or Python process, memory and any running cell survive a restart of Rho and
reattach through `KernelHost.reattach()` at service startup. A call to
`close({ detach: false, save: true })` or a
removed lease file ends the session. A detached session expires after `idleDetachMs`
(24 hours by default). Cold reads of history, events and plots never attach the
interpreter. Inspect and completion need a connected session to query live values.

Stopping an idle local session (`stop` with default `save: true`), or calling
`checkpoint` (`kernel.checkpoint`, idempotent per caller and `changeId`), writes a
notebook-scoped checkpoint under `.rho/plugins/kernel/checkpoints/`: R saves
serializable values smallest-first into an `.RData` snapshot (with attached packages
and `data.table` self-reference repair on load) and skips values holding external
pointers/connections (`external-handle`) or exceeding `checkpointAutoBytes` (512 MiB;
`checkpointAutoObjectBytes` 256 MiB per value, `checkpointAutoTimeoutMs` 10 s) or
`checkpointManualBytes` (4 GiB; `checkpointManualObjectBytes` 2 GiB,
`checkpointManualTimeoutMs` 60 s); Python pickles each value to its own `.pkl` file
(`dill` fallback when installed) with top-level module aliases and skips open files,
generators, locks or unpicklable objects (`external-handle` / `unserializable`).
`read()` lists active `checkpoints` without starting a process; the next `start()` or
`run()` restores the saved checkpoint into the new session (`restoredFrom` records
restored and skipped counts) unless `restore: false` asks for a clean start or
`checkpoint({ discard: true })` deletes the saved checkpoint. New Python pickles share a memo so
aliases and nested references survive across retained values. The loader checks the
manifest, byte counts and per-file SHA-256 before exposing restored values. Older
independent pickles lack these digests. Values serialized separately by `dill` do
not share the pickle memo. Failed restoration leaves queued cells `not-run` and
retains the checkpoint for diagnosis.

With `keepSessions` the Python shim on a POSIX remote host keeps a live interpreter
through a transport disconnect or service restart, subject to `idleDetachMs` and
the server's own limits. Service startup reconciles leases in
`.rho/plugins/kernel/remote-leases/`. A cold read reports unverified status without
connecting. A remote cell's `placeId` scopes its relative paths to that place.
An idle SSH or Hoploom session can save a checkpoint even when the original
process will end. The payload remains under `~/.cache/rho/checkpoints/` on that
host, scoped by a digest of the local project root, notebook, language and a new
checkpoint ID. The local record holds the place, transport, destination, configured
folder and manifest. Select the original place to restore. Moving the project
changes that remote lookup. A missing payload blocks queued code. A failed
automatic save leaves an older checkpoint available for explicit recovery only.
A workspace restore deactivates remote checkpoints and leaves their bytes on the
remote host. Use `kernel.checkpoint` with `place` and `discard: true` to remove one.

**Fork in Sessions** seeds a new notebook from one language's idle state or
a saved checkpoint. For example, send
`{"language":"python","notebook":"source","forkTo":"trial","changeId":"branch-1"}`
to `kernel.checkpoint`. Omit `notebook` for the project session. Add
`fromCheckpointId` to copy that exact saved state, even after stopping. The
target must be unused for that language. The first start or cell in `trial` at
the same place loads the independent copy. Review `skipped` for omitted values.
History stays in the source notebook. Both notebooks still use the same project
files. No cell runs during a fork.

An application may supply `remoteExtensions` to ship selected figure describers
in the runner. The server needs the plotting packages. Inline plot records are
returned with the PNG up to `maxFigureBytes`. An oversized record leaves the
picture and an explanation. Server files remain in their own place.

The kernel records the caller and request before queueing a cell for dispatch.
It commits a running receipt before sending code and saves the result and replay
position before acknowledging it to the supervisor or returning completion to
`run()`. Reconnect uses the original cell. A queued cell left by an exit is
`not-run`. If a new supervisor reports that it never received the recorded
dispatch, recovery marks it `unknown` and sends no code. Older supervisors
cannot resolve that gap. These checks cover service exit with intact project
storage and a surviving supervisor.

The queued request, running intent and final result keep separate commit
points. Saves share a write only if they precede the same captured state.
A local retry resolves its session by ID. Evicting a session preserves
the final summary in its remaining receipts.

For external history with only an inline cell array, `readKernelHistory`
reports the cells without a session. Recovery, backup export and paged
indexes require the complete session list. Reading the earlier format
leaves the original file unchanged.

**Upgrading an interrupted Notebook.** Some earlier writers, including the
ones in Rho 0.5.24 and 0.5.25, could return a result before saving even
the request. The change in [98acb03](https://github.com/YuLab-SMU/Rho-plugins/commit/98acb0357dccb32f630a0151ab876320df4afa35)
introduced checkpoint receipts together with durable queueing. Older
indexes with an open session, unfinished cell, pending replacement or
remaining lease allow observation only. A missing index with a pending
replacement or lease also blocks execution. Temporary files can signal
a problem but cannot prove which code ran. The host refuses reattachment,
new cells and retries without connecting to the interpreter.

Keep the original project and client replies. Inspect the files and
compare the results with an independently preserved copy. If the earlier
service is still running normally, let it finish, close its sessions and
make a complete backup before switching. If the old process already
failed, keep the interrupted project read-only. Use a separate, verified
copy with a known stopping point. Do not delete pending files to force
an upgrade or submit missing requests again.

**Large output and older versions.** Closed cells with at least 4 KiB of
retained text stay inline until `outputBatchCells` eligible cells accumulate
or their text reaches 4 MiB. The default is 8 cells on Linux, 16 on macOS
and 32 elsewhere, including Windows. The limit applies to newly sealed
outputs. Existing pages keep their references and can coexist with new
batches. The writer then stores
immutable output pages of at most 4 MiB each before replacing the index.
A record too large for a page stays inline. Cold readers check the byte
length, SHA-256 and cell ID. Missing or damaged pages stop recovery.
Evicted cells are inaccessible. A shared page remains on disk until its
last reference retires. In standalone mode a successful write collects
unreferenced pages, including those staged before an interrupted index
replacement. A host with a record store manages retention separately.

**Standalone commit history.** The [shared file index](../../packages/contracts/src/versioned-json.ts)
stages and syncs the new index and checksummed
history in the same directory. On macOS it writes the history with
`O_SYNC` and waits for the close before syncing the index. If the filesystem
rejects that flag, it explicitly syncs both files, as on Linux and Windows.
The writer can check referenced pages while staging the two private files.
Both writes and all page checks must finish successfully before a rename.
A pending recovery still checks the pages before promotion.
The index replacement selects the generation. Before acknowledging, the writer
publishes the matching history and syncs the directory on POSIX systems.
Windows retains file syncs and renames without a directory sync.
`maxHistoryEvents` keeps the last 16 transitions by default (1–128). Older
summaries fall off independently of cell and request retention. A cold read
can match the index with a pending commit. Only a writer finishes that rename.
A mismatch or a missing index with remaining history, pages, plots, checkpoints
or leases blocks recovery. Restore the matching set and retry the original
identity. No code runs during an observation. An evicted cell's receipt can
identify an acknowledged terminal result on reattachment without replaying it.

While a dispatch intent is being saved the live view still shows a queued
cell. A Python run on a reattached runner requests its own interrupt readiness
notice. An unconfirmed runner cannot be interrupted based on a PID alone.

For a project with a record store, use the host's backup and legacy export
commands. For standalone storage, back up the stopped project, including `state.json`, `history.json`,
any `history.pending.json`, `outputs`, plots and checkpoints. Readers predating 0.5.26 of this plugin
cannot open a paged index. To prepare a separate copy for an older reader,
stop the writer and use `exportInlineKernelState(projectRoot)` from the
current plugin. It validates the pages and returns the full state, including
request identities and replay cursors. Write that JSON atomically to the
copy's `.rho/plugins/kernel/state.json`. Only in that separate, converted
copy, remove the two generation-specific history files and verify retained
results before switching. Keep the original backup. Never mix writers across versions.

A checkpoint request with a `changeId` keeps its caller, request digest and
outcome even when the snapshot is replaced. Retrying an expired save returns
`not_found` with the original checkpoint ID. Repeating a discard leaves later
saves alone. Changed input conflicts. The configurable `maxCheckpointRequests`
bounds this history at 65,536 identities per project by default. At capacity a
new identity returns `limit` and existing retries still work. Upgrades can
recover identities only for snapshots still recorded by the previous version.

The kernel keeps detailed run receipts up to `maxReceipts` (4,096 by default, at
least `maxCells`) and compact identities for up to `maxRetiredRequests` (65,536)
older requests. A retry returns the original cell identity with unavailable output
marked cut. A changed request conflicts. When the identity budget is full, new
runs fail with `limit` until the configured budget is raised.

`kernel.run` normally keeps 256 KiB per cell (`maxOutputBytes`). When output
exceeds the byte budget or `maxOutputSegments` (2,048), the cell keeps both
ends in stream order. `outputRange` gives the UTF-8 byte lengths and the
absolute start of the tail. Each tail segment has an `offset`. The gap is
irrecoverable. Old cut cells may contain just a prefix.

To retain more, set `keepOutput: true` on the original run. The cell store
reserves up to `maxSavedOutputBytes` (1 MiB) within the project's
`maxProjectSavedOutputBytes` (8 MiB). Insufficient room sets `outputRetention`
to `capacity` and uses the ordinary window. Check `cut` even with an extended
reservation. Read the original cell with `kernel.read`. The reservation is
released with the cell. Repeating an identity cannot add a reservation.

Other configurable limits include one session per language, at most 16
cells waiting in each, cells of at most 64 KiB of code, at most 8 plots of at
most 4 MiB per cell, 500 kept cells (the oldest finished ones go first, with their
plots), 200 listed variables, 32 strings looked at as paths per cell (those that look like a
file's path first, so a script's labels do not crowd out the file it writes last), 24 files
named per cell (`lineageLimits`) and a 10 minute wait for a cell. A session that is not
ready within 30 seconds (90 on a server) is ended. At most 16 places are named; a check
ends after 60 seconds, a listing after 30 with at most 500 entries from 1 MiB, a signal
after 15, and a read of Hoploom's registry after 15; files larger than 64 MiB are not copied and a copy ends after 10 minutes; the
newest 500 copies are recorded. Past a limit a cell is refused with the named
limit. Reading a value shows at most 50 columns, pages of 50 rows, elements or parts
(at most 200 when asked), 200 parts beside a page, cells of 120 characters and 16 KiB
of printed text, each marked when cut; a table of more than a million rows is not
sorted, with the reason. A reading is interrupted after 10 seconds (`timeout`) and
the session goes on. A value's picture is at most 1 MiB (`inspectPictureBytes`); a
larger one is left out with both sizes and the rest of the reading stays. The copy
read while a cell runs protects this machine's memory:
a session whose values take more than a quarter of it (`inspectForkShare`, by R's own
count after collecting what is new; 0 makes no copy at all) is not copied for that
cell, and a reading then answers `busy` with both sizes. A copy that has not answered
within 2 seconds of being asked whether it is there is not waited for, and one that
does not come back from a reading 5 seconds after its interrupt is ended, after which
that cell's readings answer `busy`. Memory and time used by the code itself are not
bounded here.

The R session needs R with the `jsonlite` package; the Python session needs Python
3, and matplotlib for figures; on a server they need the same there, with `bash`,
`head -c` and `ps`, and on this machine OpenSSH (or Hoploom, for the servers it
manages). State lives under
`.rho/plugins/kernel/` in the project. The package grants no authority: the
application decides who may run, interrupt or stop.

## Views

The optional browser entry `./ui` draws the sessions for a page that shows them; React is
an optional peer. The descriptor registers seven views, each version `1` and bound to
nothing, since each reads the project's sessions itself: the Notebook (`rho.notebook`,
with its `form`, notebook or console), Sessions, Variables, Plots, Data flow, Servers and one
value (`rho.object`, with its `language` and `name`). `kernelEntries` gives a page each view's
identity and the operations it needs to be readable; running a cell, stopping a session
or naming a place are checked when the person does them.

The page supplies the scoped client and the project's facts (`UiSnapshot`: the project,
the page's cursor and the conversations, so a cell names the Agent that ran it), and
callbacks to open a value, a server's file or a conversation as it places them. Inside a
conversation's record it passes a `SessionScope`: the cells that conversation's Agent and
the person ran since it began, up to the moment shown. Native clients sharing a connection
can supply `cellIds` from their retained tool receipts; these select exact Agent cells
instead of treating the connection principal as one conversation. An empty list claims
no Agent cells. This selection does not reconstruct earlier output states.
`KernelShell` takes the page's code
highlighting and Markdown; without them code stays plain and a server's skill shows as
written. The views add their own styles once, in the page's color and type variables, and
use its base controls (`text-button`, `primary`, `secondary`, `inline-error`).

The Notebook names, under each cell, the values it read with the cell that made the version it
read ("Read co from R 3"), and for each value it made the later cells that read that version
("ratio read in R 6", at most three, the rest counted); a cell named there goes to that cell and
marks it for a moment. Variables names the cell that made each value as it is now and the cells
that read it; on the Notebook's page these go to the cells too.

Variables lists a session's values as Data, Values and Functions, with a summary, type and size,
sorted and found by name. A row unfolds in place through `kernel.inspect`: a data frame's columns
(`$ name type values…`), a list's parts or the value's facts. Sessions shows one card per
language: its version, state, place, program, process, who started it and when, its cells and
queue and what it holds, the running cell, and earlier sessions folded below. It offers
Interrupt, Restart and Stop, and Start when none is live (`kernel.start`, which starts a session
without a cell). When the page passes `linked` (`plot`, `sessions`), the Notebook shows each plot
as a thumbnail numbered as Plots numbers it and its session as a chip, and hands these to the
page instead of drawing its own plot strip and variables pane.

Console draws recorded figures under their prompts. A live plot also opens in Plots.
After the session ends, its recorded marks remain selectable in Console. A PNG alone
has no marks. If R reported missing plotting packages, the picture explains why.
For a live R session, **Install** submits a separate cell to that notebook and place.
It checks the process, installs recognized CRAN dependencies in the personal library
and verifies that R can load them. Expand the installation command to read it.
Installation can require a compiler, system libraries and network access.
Run the plotting command again to draw a new page. The old image stays unchanged.

The Notebook draws a cell as notebooks do. The gutter holds its count beside the first line of
its code (`[3]`, `[*]` while it runs, red when it failed). Who ran it and why stand above the
code only for an Agent's cell or a cell with a purpose. How it ended and when stand under the
code, and what it printed follows. Edit and run and Run again are a small bar over the corner of
the code, shown with the pointer or the focus. The language and the session are said once: a
cell names its language only in a notebook that holds cells of both. The new cell at the foot is
drawn as a cell, with its code coloured as it is typed when the page gives `highlight`; under
the code are the language it runs in and Run. The session's state and where it runs sit there
too, unless the page passes `toolbar`, a function that places those controls in a bar of its own
(a narrow view keeps where it runs with the new cell).

A cell is edited where it stands. Pressing its code, or Edit over its corner, makes it a box to
type in with the caret where it was pressed; Shift+Enter runs it there and Esc leaves it as it
was. The run is a new cell: `kernel.run` takes `replaces`, an ended cell of the same notebook and
language, and the new cell names it. Nothing of the earlier cell is changed. The Notebook shows
the newest run where the first one stood within the same session, with the earlier runs a click
away under it. If that session has ended, the new run stands in its new session after the old
session's end; the old session keeps its cells. The console form stays the transcript, every
run in turn. Run again runs in place too. A page in
front of a service that does not know `replaces` runs the code as a new cell at the end.

The box is the page's editor when the page gives one (`codeBox` among the shell's services: it
makes an editor in an element and takes the language, the text, what to call on a change, on
Shift+Enter and on Escape, and a `complete` function); without one it is a plain text box with
the page's highlighting under it. `kernel.complete` is what `complete` asks: the names a live
session offers after the line up to the cursor, with where the name being typed starts. R answers
with its console's completion (its values and attached packages' names, a value's parts after
`$` or `@`, `pkg::`, a call's arguments, files in quotes) and adds a table's columns inside the
quotes of a subscript and the installed packages inside `library()`. Python answers with its
names, a value's attributes after a dot, a dict's keys or a table's columns inside a
subscript's quotes, keyword arguments of a named function or method, and modules in `import`
and `from … import …`. Argument names exclude positional-only and already supplied parameters;
reading function code avoids evaluating annotations. Module discovery lists the session's import
paths without importing packages; a loaded module also offers its attributes after `from`.
A value named before `$` or a dot is read; a call is never run, and a Python
property is named without being read. It starts no session and waits for no cell: while one
runs or waits it answers `busy`, and the views then offer the values the session listed last.
At most `completeItems` (200) names are given with a count of the rest, a line of at most
`completeLineChars` (4096) is completed, and a session that has not answered after
`completeTimeoutMs` (2 s) is interrupted.

Data flow draws how each result came about as a graph of values, one node per value or file: the
files read at the top, the results at the bottom (the files written and the plots drawn, else the
values nothing reads), the values between in rows. A node is titled with the meaning its `# means:`
comment gives, with its name beneath; a value without one shows its name alone. Functions and
constants are not drawn; each value names those it uses, and so does a value that changes another
through a helper made from it (a row mask). A bar above names the results. Choosing one draws only
what leads to it, and when every result at once would put more than six values in a row, the first
is chosen to begin with. What leads to no result is named below the graph; choosing one draws what
leads to it. Choosing a value shows what it comes from and what comes of it in two colors, and names
how it was made, where, what it comes from, uses, leads to and which results it reaches; a session's
value can be looked at, a file opened, and the cell that made a value shown in the Notebook. In a
view of its own, or narrower than 640 px, the chosen value sits above the graph and stays in view;
wider, it sits beside it. A narrow view titles each node in up to three lines of its meaning, a wide
one in two. A cell that makes at least three values offers how they came about, in the same drawing.
`ScriptFlowView` draws a script's graph for a page that follows the chosen value (`selected`,
`onSelect`) and goes to where a value is made (`onGo`), as a script's editor does. At most 80 values
are drawn at once, those nearest the results first, and the bar names 8 results until asked for the
rest (`lineageViewLimits`).

`NotebookPage` is the Notebook as a page, `NotebookWorkSection` the newest cells for an overview,
`useLiveValues` the sessions' values, and `askCell` and `showOnServer` bring the Notebook to a cell
and Servers to a file. The pure `./code` entry finds the statement a script line belongs to
(`statementAt`, `statements`, `unfinished`), writes the code that loads a project table or runs a
script (`loadCode`, `sourceCode`), follows each cell's `defined`, `used` and `files` to the cell
that made each value it read (`lineage`, `cellRelations`), and makes Data flow's graph from a
session's cells (`sessionGraph`) or a script read as text (`scriptGraph`; `scriptFlow` gives a
script's values, files and their `# means:` comments, and `markersAbove` the comments above one
statement), with a value's path (`graphPath`), its rows (`graphRows`), the lines behind and in front
of it (`graphMarks`) and the value made at a line (`graphNodeAt`). In a session, a cell that makes
its values over several statements is read statement by statement, so each value comes from what its
own statements read, and a plot from what the statement that drew it read. A value made only from
literals and calls that put literals together (`c()`, `paste0()`, `dict()`, not a `read.csv()` of a
URL) is a constant. `scriptFlow` reads a script's values from its text alone, R or Python, in the
same shape: each top-level statement makes the values it assigns outside its functions, reads the
script's values it mentions (not what a function keeps for itself, a field after `$` or `.`, an
argument's name, the columns in `aes()`, `vars()` or a formula, or an import) and reads or writes
the files its strings name as the call they are given to does (`read.csv`, `write.csv`, `ggsave`,
`to_csv`, `open(…, "w")`, or a value holding the path). A statement that changes only what the step
before made, or makes something from nothing after a step that did, joins that step; one that makes
and writes nothing is counted, with the values it reads, and not drawn. Nothing runs, so names built
at run time and paths pasted from parts are not seen. A script over 512 KiB is not read and at most
150 steps are drawn (`scriptFlowLimits`). The views read at most 500 cells, show 14 lines of code
and 12 of output before a click, keep 64 plots read, and list the 24 newest plots in Plots.

A timeline can send `askCell` with a project ID and view ID. The selected
Notebook scrolls to the recorded code. When a cell was run again in place,
the Notebook expands earlier runs to show the requested one.

`PlotPreview` reads a specific cell and plot number from the same cache as Plots.
A timeline can send `askPlot` with a project ID and view ID to address a single
Plots window. If the selected output falls outside its live list, that window
shows the retained image or a read error. **Back to live plots** returns to the
live list. Reading a saved plot leaves an ended session stopped.

```sh
npm run build
npm pack --workspace plugins/kernel --ignore-scripts
```
