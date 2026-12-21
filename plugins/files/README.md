# Files and artifacts plugin

`@rho-workspace/plugin-files` 0.5.5 is an independently packed npm plugin.

Public entries: `Files`, `fileLimits`, `PageVerifier`, `collectArtifacts`, `verifyArtifacts`.

Scoped byte snapshots, digests, declared resource storage, bounded reads, completion inventory verification and restore.

Each independent page checks the entire live file and stored snapshot against
the selected SHA-256 version. Equal timestamps and lengths cannot prove
equality. Each file is bounded by `maxFileBytes` (64 MiB). `maxReadBytes`
limits each response to 64 KiB. Oversized requests fail with `limit` and
changed bytes with `stale`.

A shared verifier keeps one checked file up to `maxReadCacheBytes` (16 MiB)
and two 1 MiB comparison buffers for 30 seconds of inactivity. It compares
both fresh streams byte for byte with the checked copy on subsequent pages.
Larger files, concurrent requests and a zero budget use streaming SHA-256.

For a sequential read, pass `snapshotCursor` set to `start` at offset zero,
then use the returned `nextSnapshotCursor` and `nextOffset`. First and last
pages verify both files in full. Between them every touched 64 KiB block of
both files must match the opening digest for that block. Unrelated changes
may first be detected at the final check. Finish the read before treating
it as confirmed. A cursor is single-use and scoped to the caller, project,
resource, version, paths and offset. The verifier holds up to
`maxSnapshotReads` (8) block indexes, each expiring after `snapshotReadMs`
(30,000 ms) of inactivity. Expired or unmatched cursors and a full pool
fall back to independent checks. Each response needs normal authorization.

Catalog observations keep historical verification separate from current
snapshot availability. Presence checks use file type and size. Content
checks cover up to `maxArtifactBytes` (512 MiB) across distinct stored
files. Missing snapshots are marked missing. Unconfirmed content is unknown.
Mutations and cleanup require the complete catalog.

The pure `./contract` entry exports this owner's JSON schema without importing
its implementation or native/parser dependencies.

Selected services: None. Type validators are supplied explicitly by selected providers.

No CSV parsing, chart calculation, media decoding or object preview.

The package depends on `@rho-workspace/plugin-contracts` 0.4.0 for generic envelopes and service ports
and ordinary file primitives; that package contains no capability implementation.
Service ports do not install or start other plugins. Rho explicitly selects and
connects providers. `plugin` describes this package and its selected-service
requirements. View descriptors, where present, remain UI-unavailable; action/view
contract versions remain 0.2.0 independently of the package version.

```sh
# From the Rho-plugins source checkout
npm ci
npm run build
npm pack --workspace plugins/files --ignore-scripts
```

Use the repository's `pack:plugins` command to produce the contracts tarball and
selected plugin tarballs together. Both explicit R examples are separate consumers
and are excluded from every plugin artifact. No UI work is included.

## Selected source folders

Files 0.4.1 exports `ProjectPaths(root, sources)` as an optional, finite file-path
port. The application supplies already authorized `{id, root, name}` folders;
references use `@<id>/<relative-path>`. Resolution rechecks the canonical folder,
containment, symlinks and internal source state. Overlapping aliases normalize to
one reference. The fifth Files constructor argument accepts this port; without it,
the existing single-root behavior remains. `sourceFile` exposes the same resolver
to selected consumers such as saved-script planning. Source bytes stay in place;
immutable snapshots and metadata remain in the owner state under `root`.


## Independent captured versions

`Files.capture(path, {declaration?, expectedDigest?, maxBytes?})` copies a bounded
regular project file into immutable owner storage and returns its resource.
`captureBytes` supplies the same implementation to selected owners, including
Documents buffer snapshots and the compatible Agent capture entry. Identity
includes the declaration, content digest and explicit observation source. A
repeated capture reuses it. Overwrite, deletion or movement of the original does
not change retained bytes. Registration keeps its existing meaning.

The default snapshot ceiling is 8 MiB. Existing resource-count/512 MiB byte budgets
remain; refusal preserves earlier versions. No partial file is stored. Captures
retain original path, time, digest and source, with `producerConfirmed: false`.
They assert observed bytes, not execution inputs/outputs. Typed declarations are
retained; ordinary CSV does not acquire invented row keys. The application owns
capture timing and per-turn concurrency/byte budgets.
