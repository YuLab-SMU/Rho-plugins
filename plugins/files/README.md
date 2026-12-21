# Files and artifacts plugin

`@rho-workspace/plugin-files` 0.5.4 is an independently packed npm plugin.

Public entries: `Files`, `fileLimits`, `collectArtifacts`, `verifyArtifacts`.

Scoped byte snapshots, digests, declared resource storage, bounded reads, completion inventory verification and restore.

A file's timestamps and length can stay the same across different contents.
Each check hashes the bytes again. A page comes from the same stream that
produced its digest. This detects damage outside the page, including on
filesystems with coarse timestamps. Each page can require scanning the
source and snapshot up to `maxFileBytes` each (64 MiB by default). A scan
uses at most 64 KiB per chunk. `maxReadBytes` limits the page to 64 KiB by
default. Oversized requests fail with `limit`. A digest mismatch returns
`stale` without returning page bytes.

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
