---
name: annotations-workspace
description: Teaches Claude Code to preserve versioned anchors and link replies to submitted comments.
---

# Annotation workspace

Ask about a selected object and follow the answer without rebasing what was submitted.
Discover enabled operations with capability.list and skill.list.

1. An annotation anchors to an exact version: a UTF-16 document range or a stable table
   entity key at that resource version. A submitted message and its source snapshot stay
   exactly as submitted; a later edit does not silently move them.
2. annotation.create submits; annotation.read and annotation.list observe; annotation.reply
   answers and must name replyTo explicitly. Threads advance conditionally. Include
   resources: [{id, version}] for outputs that your reply refers to; these are explicit
   author links, not proof of scientific correctness. Preserve the original anchor.
3. To hand chosen feedback to an agent, build it with context.create and read it back
   through the tool with context.read. Prepared, read and explicitly replied are three
   different facts: reading is not understanding and not completion.
Human decisions are separate version-bound facts. Agents read them with annotation.read; only the authenticated person records annotation.decide. A later result never inherits an earlier decision.
4. Keep the original changeId after a lost acknowledgement and query the receipt boundary;
   never resubmit the same feedback under a new identity.
