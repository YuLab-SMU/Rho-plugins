---
name: documents-workspace
description: Teaches Claude Code to use the shared buffer, preserve undo and check for changes before saving.
---

# Document workspace

Edit a document buffer with a stable identity, explicit undo and conditional saves.
Use capability.list to discover the document operations this session may call.

1. document.open takes a project-relative path and returns the buffer with id, version
   and revision. Inside the project, never under .rho or .git: internal state is not
   an editable document.
2. Writes are conditional. document.edit takes expectedVersion and, when changeId is
   given, expectedRevision as well: the two travel together, always. A refused edit
   leaves the buffer and undo untouched; re-read and retry with the current numbers
   rather than replaying the old request under a new identity.
3. Undo has three distinct meanings. document.undoOwn reverses only the caller's own
   latest complete retained input group. document.revert reverses one named active
   change, possibly by another author, through targetChangeId. document.undo is the
   legacy global form and is not the human keyboard shortcut.
4. document.save writes disk only when the expected disk digest still matches. After
   a lost reply the save is pending: read the buffer to see pendingSave, and either
   resume the same request or abandon it with document.abandonSave, which never
   writes disk and keeps the buffer.
5. History is author-scoped. document.history lists retained entries;
   document.change.read returns exact before and after text for one change.

A browser tab may read and edit but never save: saving is an Agent or operator step.
Live editor bindings use {kind:"live-document",documentId}; a pinned binding keeps an
exact version and stays exact.
