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
normal end. The record includes the R version and platform. It covers
unqualified calls that reach the entry and newly loaded namespaces still
present at the end. It may change search order and call stacks. Explicit
namespace calls, masked functions, native reads and child internals can
bypass it. Use it on trusted scripts whose behavior you can compare with an
ordinary execution. The process can suppress or imitate its own observation.

- `source` observes simple project R paths. `read.csv` can match a unique
  frozen input argument. File hashes use samples before and after successful
  calls. Matching samples cannot exclude an intervening edit.
- `system2` observes successful synchronous calls to `Rscript` or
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
