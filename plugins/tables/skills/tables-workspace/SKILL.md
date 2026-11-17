---
name: tables-workspace
description: Teaches Claude Code to use declared types, stable keys and exact table versions.
---

# Table workspace

Read and compare typed tables through stable resource identities.
Use capability.list to discover data.page, data.compare and resource.register.

1. Register the bytes first with resource.register and keep the returned {id, version}.
   A version names exact bytes: if the file changed, the version changes and the old
   pages become stale rather than silently mixing.
2. data.page takes offset and limit, an optional sort and an optional filter. It never
   addresses rows by position as identity: identity is the declared entity key, and an
   unkeyed table is readable but has none, so do not fabricate one.
3. data.compare joins two keyed tables and returns a new resource with provenance.
   The join is left, inner or full on declared key columns and namespaces.
4. Nulls stay nulls. A declared null value is not an empty string, and a comparison
   that finds no value on one side reports no value, not "absent from the file".

Reads are bounded observations: they never execute R and never change a resource.
