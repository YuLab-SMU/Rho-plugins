# R execution and exported objects plugin

`@rho-workspace/plugin-r` 0.4.2 is an independently packed npm plugin.

Public entries include `planExecution`, `Objects`, `declarationValidator`, `actions` and `executionLimits`.

Plan a saved script or buffer with frozen code, arguments and declared outputs. Read bounded exported JSON object snapshots.

Agents normally use their native tools. Select this managed entry when execution
continuity or a retained application operation is needed. It executes user-written
R, with `.libPaths` prepended. R can invoke other native programs with its existing
OS authority. The catalog does not restrict scientific methods. Observing a
native action does not give it Core acceptance or deduplication guarantees.

Selected services: Files for object reads and resource resolution. Only the
`r.execute` action requires Requirements. Buffer scripts additionally need a
document snapshot source. Objects remain readable with both providers absent.

The pure `./contract` entry exports script/object schemas and
`createExecutionInputSchema`. Foreign declaration/requirement schemas are supplied
by the consumer composition, with native validation retained by their owners.
`executionLimits.maxScriptBytes` defaults to 1 MiB for disk and buffer snapshots.
Exceeding it rejects planning before dispatch. It is independent of Documents
selection and `maxBufferBytes`. Rho configures it through `r.maxScriptBytes`.

This component has no Host lifecycle, request journal, project recipe or live R interpreter.

The package depends on `@rho-workspace/plugin-contracts` 0.4.0 for generic envelopes and service ports
and ordinary file primitives. That package contains no capability implementation.
Service ports do not install or start other plugins. Rho explicitly selects and
connects providers. `plugin` describes this package and its selected-service
requirements. View descriptors, where present, remain UI-unavailable. Action/view
contract versions remain 0.2.0 independently of the package version.

```sh
# From the Rho-plugins source checkout
npm ci
npm run build
npm pack --workspace plugins/r --ignore-scripts
```

Use the repository's `pack:plugins` command to produce the contracts tarball and
selected plugin tarballs together. Both explicit R examples are separate consumers
and are excluded from every plugin artifact. No UI work is included.

## Optional execution observations

For a fresh managed Rscript invocation, include `observeDependencies` in
the action input. Omission preserves the usual execution plan. The following
selection watches a single public setting. Use an empty array to watch none.

```json
{"observeDependencies":{"publicSettings":["RHO_PUBLIC_DIGITS"]}}
```

The assembled code attaches a temporary R search path entry before the
unchanged script and emits one `RHO_OBSERVATION_V1` line on stdout at the
normal end. The record includes the R version and platform. By default it covers
unqualified calls that reach the entry and newly loaded namespaces still
present at the end. It may change search order and call stacks. Explicit
namespace calls, masked functions, native reads and child internals can
bypass it. Use it on trusted scripts whose behavior you can compare with an
ordinary execution. The process can suppress or imitate its own observation.

- `source` observes simple project R paths. `read.csv` can match a unique
  frozen input argument. File hashes use samples before and after successful
  calls. Matching samples cannot exclude an intervening edit.
- The default `system2` observer records successful synchronous calls to `Rscript` or
  `Rscript.exe` with one simple project R path and an optional initial
  `--vanilla`. The record identifies the script. It omits arguments,
  the executable path and the child's environment.
- `Sys.getenv` observes a single requested name at a time. Choose up to
  eight public names beginning with `RHO_PUBLIC_`. The observer retains
  a name and digest for a selected, present value up to 1024 bytes.
  Small domains are guessable. Keep secrets out of this selection.
  Existing script output remains visible under its usual permissions.

On the tested R 4.5.2 setup, hashing uses `tools::sha256sum`. Unsupported
hashing, ambiguous versions or exhausted budgets can leave partial evidence.
The service can lower `r.maxObservations` from 32, `r.maxObservationFileBytes`
from 1 MiB per sample and `r.maxObservationBytes` from 8 MiB across samples.
The observer withholds excess facts while the analysis continues. Its
additional code counts toward any limit on the assembled script.

### Following a child script

For a trusted analysis that tolerates changes to R startup, select the
additional option on a new request.

```json
{"observeDependencies":{"publicSettings":[],"followRscript":true}}
```

This mode uses R tracing in fresh processes. It samples successful
`source` calls including `base::source`, the parent's `utils::read.csv`
with a frozen argument, and `system2` including `base::system2`. It also
checks for newly loaded namespaces at the start of `unloadNamespace`.
A package version shows that its namespace was present. It does not
identify a function body or prove which function changed a result.

Only a synchronous `Rscript --vanilla path.R` or `Rscript.exe` equivalent
from the project root with a simple local path and no custom environment
or input is eligible for internal observation. The observer expands
`--vanilla` into flags that suppress site startup, saved workspaces and
environment files and selects a temporary observer profile.
Windows also skips Rconsole. A preselected user profile prevents this
substitution. The original script path and trailing arguments remain
unchanged. Startup flags, call stacks, namespace state and timing can
differ. Check results against a normal run. Neither process is isolated
from the code it runs.

The child returns bounded facts through a temporary file at normal exit.
Its output remains available to the calling script. The parent only
accepts facts after a successful call with matching script samples.
The wire kind `file@a.R>b.R` means that `a.R` launched `b.R`, which read
the file. File, child and selected package facts travel up the chain. Child
settings, command arguments and host paths are excluded. A failed or
changed caller cannot supply evidence for its descendants.

The selected mode follows up to three levels and eight child launches
across one run. It reads at most 40 KiB per child receipt and shares the
configured file sampling budget across processes. Set `followRscript` to
false or omit it to disable descent. Calls outside these bounds still run.
Unsupported calls, hidden files, missing exit records and exhausted
budgets can leave partial facts. A missing receipt forfeits its remaining
allowance. No observation failure requests a repeat execution. Other
launchers, native reads and calls that bypass R tracing can remain unseen.

### Comparing code at one package version

To investigate a trusted package installed under the project, select
public library directory names and exported R functions. Use a new
request with `followRscript` enabled. The example observes no settings.

```json
{
  "observeDependencies": {
    "publicSettings": [],
    "followRscript": true,
    "packages": [{
      "name": "projectStats",
      "libraries": ["primary", "backup"],
      "functions": ["estimate", "adjust"]
    }]
  }
}
```

The observer installs namespace load hooks for the selection. It checks
the resolved installation against the named top-level project directories.
Selecting a directory does not alter library search order. Only use public
names here. They are part of the saved request.

- `function` records entry into a selected R closure. Its SHA-256 covers
  the formal arguments and body after source references are removed,
  serialized together with R serialization version 2. It does not cover
  arguments supplied by the caller or data in the enclosing environment.
- `library` stores the selected directory name in the version field.
  Moving an installation can change this alone.
- `native` samples the package's same-named loaded binary in its standard
  `libs` directory at namespace load and on first selected entry. It keeps
  the digest if both samples agree. This cannot identify a native routine,
  establish the bytes resident in memory or distinguish a rebuild with
  different metadata from a change to the calculation.

At most four packages, four libraries and four exports per package can
be selected. The observer handles up to eight selected loads per process.
Function samples and binary reads share the observation byte and event
budgets. If a limit is reached or the location is ambiguous, the run
continues and coverage can be partial. Versions from different child
chains remain separate.

Already loaded namespaces, unselected helpers, captured constants and
arbitrary dynamic libraries can remain unseen. Tracing can force lazy
exports and change function bindings, call stacks and timing. Keep
secrets out of selected code and verify output against an ordinary run.
