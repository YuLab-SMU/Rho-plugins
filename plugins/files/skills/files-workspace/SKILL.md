---
name: files-workspace
description: Teaches Claude Code to register versioned files, read bounded bytes and check declared outputs.
---

# File workspace

Keep resource identity and provenance explicit: bytes, a version, and where they came from.
Use capability.list to discover resource.list, resource.read, resource.register and artifact.check.

1. resource.register declares existing bytes with their kind and format, and requires
   expectedDigest of the current content. The returned {id, version} names those exact
   bytes; when the file changes, both change and old pages become stale on purpose.
Use resource.capture for immutable historical evidence: a project path or an exact Documents buffer version. A capture records observed bytes, not their producer or scientific validity.
2. resource.read is a bounded byte read with offset; resource.list reports retained
   resources with availability. Reads never start a runtime and never execute R.
3. artifact.check verifies the artifacts one run declared, against the completion
   inventory the producer wrote. Without a declared inventory there is nothing to
   check, and a missing inventory is not evidence of a missing artifact.
4. resource.list and artifact.check return registered references for declared run
   artifacts, including owner-state files. Bind those references directly to a view;
   resource.register remains limited to ordinary project files.

Declare a table key and namespace at registration if a later comparison or plot needs
entity identity; an unkeyed table stays readable but has no identity to compare on.
