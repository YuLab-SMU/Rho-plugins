---
name: charts-workspace
description: Teaches Claude Code to bind chart columns and keep point selections tied to stable rows.
---

# Chart workspace

Plot two declared numeric columns from one immutable table version.
Use capability.list to discover data.plot.

1. Bind the exact {id, version} of a registered table. The plot reports the resource it
   read, so a chart never drifts from the bytes behind it.
2. Both coordinates must be declared numeric columns. The table must have an entity key
   and namespace, because each point carries its key.
3. A point budget downsamples with a deterministic stride; the reply says so and reports
   originalPoints, so a sparse chart is never mistaken for sparse data.
4. Plotting reads only. It runs no code and changes no resource; if the file changed, the
   version is stale instead of silently mixing two states.
