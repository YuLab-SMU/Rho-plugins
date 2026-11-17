---
name: r-workspace
description: Teaches Claude Code to read exported objects and to start runs it can find again later.
---

# R workspace

Use native tools normally. Choose this managed R entry only when execution continuity
or a retained application operation is needed. It runs user-written R scripts, which
may invoke other native programs under existing permissions. Core is optional.
For a managed run, use capability.list to discover object.read, action.submit and
artifact.check in this session; reads address exported snapshots and execution is one
explicit submit that keeps its original operation identity.

1. Find the script. A disk script must match its declared digest; a buffer script is
   pinned by documentId and version. The bytes sent are the bytes in this request.
   If a body is not certain, protocol.validate { method, body } answers with the edit
   each problem needs before anything is sent.
2. Declare what the run produces, not what it might produce: artifacts carry path,
   kind and format, and their paths stay inside the run output directory.
3. The output directory exists before R starts and is handed to R as its first
   argument (commandArgs(trailingOnly = TRUE)[1]). Write there directly; do not build
   the directory and do not use the working directory for outputs.
4. If you need artifact verification, declare completion: its filename is relative to
   the run directory, beside artifacts/, and the producer writes
   {"schemaVersion":1,"complete":true,"artifacts":[{"path","bytes","sha256"}]}.
   artifact.check reads that inventory; without it there is nothing to verify.
5. Read the outcome. A read of the operation reports the current outcome, so no
   separate observe is required: action.lookup and action.list reconcile a run that
   finished while nobody was watching. When the Host gives no answer the run stays
   active and the outcome is genuinely unknown; do not resubmit under a new identity.
6. A run belongs to whoever submitted it: only that session retries it. That session
   or the person, from a tab paired with this project, may stop it; cancellation.
   requestedBy names who asked, and a run the person stopped is not resubmitted unasked.
   Any session of this project reads a run by operationId (lookup, observe, output,
   artifact.check), so a run the person started from your proposed form is yours to
   follow. To repair a failed run, submit a new operationId with repairOf naming it.

An executed artifact lives under owner state (.rho/plugins/runs/...). It is verified
through artifact.check; it is not a project resource, so resource.register refuses it
and an Agent-run figure cannot be shown in a view. Do not claim it is presented.
