# Original media plugin

`@rho-workspace/plugin-media` 0.4.0 is an independently packed npm plugin.

The headless entry exports `Media` and `declarationValidator`.

It validates media declarations and describes the selected bytes. Original-coordinate regions require a declared image or PDF with known dimensions.

The pure `./contract` entry exports this owner's JSON schema without importing
its implementation or native/parser dependencies.

The service needs only the resolve port of Files. The optional React view reads
the exact resource version through the client's paged read port. Its default
display budget is 8 MiB. An oversized resource produces a limit message.

The view displays browser images, PDFs and the first page of supported TIFFs.
TIFF decoding accepts standard-orientation 8- or 16-bit grayscale and RGB
strips up to 25 megapixels, with at most 32,767 pixels on each side.
The host chooses Fit or a scale factor. A wheel gesture with Ctrl or Command
requests a new scale at the pointer.

DOCX paragraphs and tables, XLSX raw cell values and PPTX slide text are
read-only. The preview omits layout and graphics. It reads selected XML parts
in memory and stops above 2,000 archive entries or 12 MiB of expanded XML.
The view never evaluates formulas or follows external relationships.

The package depends on `@rho-workspace/plugin-contracts` 0.4.0 for generic envelopes and service ports
and ordinary file primitives. The browser loads the TIFF and ZIP readers on demand.
Service ports do not install or start other plugins. Rho explicitly selects and
connects providers. `plugin` describes this package and its selected-service
requirements. View contract versions are independent of the package version.

```sh
# From the Rho-plugins source checkout
npm ci
npm run build
npm pack --workspace plugins/media --ignore-scripts
```

Use the repository's `pack:plugins` command to produce the contracts tarball and
selected plugin tarballs together. Both explicit R examples are separate consumers
and are excluded from every plugin artifact.
