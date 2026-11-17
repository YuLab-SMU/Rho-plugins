---
name: agent-feedback
description: Reads original feedback, preserves current human edits and links an explicit reply.
---

# Business feedback

Answer feedback that arrived through the selected native hook, without rebasing it.
Use capability.list to discover feedback.read and feedback.status.

1. When the hook supplies an original delivery reference, call feedback.read with that
   task, delivery, context and a stable fetchId. Fetch the whole object: if the reply says
   the size is too small, raise maxBytes rather than accepting a partial message.
2. feedback.status reports delivery, exact-target fetches and explicitly linked replies.
   A hook emission or a tool read is not understanding, model consumption or domain
   correctness.
3. relatedDocumentId is a pointer, not a snapshot: read that document CURRENT version
   before editing, preserve human changes, and use conditional edit and save.
4. Reply with annotation.reply, naming the exact original messageId as replyTo and a
   separate versioned reply draft.
5. Missing acknowledgements keep the outcome unknown. Do not invent a new delivery, a new
   native session, or a new changeId for the same reply.
