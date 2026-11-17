---
name: agent-workspace
description: Teaches Claude Code to fetch explicit context and preserve the original identity of changes.
---

# Agent workspace

Prepare exact context and work through one registered native binding.
Use capability.list to discover context.create, context.read and the binding operations.

1. context.create freezes an exact source snapshot: a document range at one version, a
   table selection at one resource version, or one run (its state, exit, the end of
   its stderr, its script and declared files). It prepares facts; it does not decide
   what they mean.
2. Fetch that context with context.read and use the tool result as your context. Reading
   is not understanding, and neither is task completion.
3. binding.open attaches one native session to one task and role. The attachment names
   the adapter registration and its transport capabilities; nothing else starts a
   native session.
4. Keep original identities. After a lost acknowledgement query the owner instead of
   opening a second binding under a new identity.
