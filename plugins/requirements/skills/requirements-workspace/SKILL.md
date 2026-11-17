---
name: requirements-workspace
description: Teaches Claude Code to check declared dependencies and prepare missing packages explicitly.
---

# Requirements workspace

Check that the packages an R script needs are usable, and prepare them explicitly.
Use capability.list to discover requirements.check and requirements.prepare.

1. requirements.check probes the declared packages with bounded base R and reports what
   is present, absent or unknown. It installs nothing and starts no Host.
2. requirements.prepare returns an explicit native plan: the code, arguments and the
   library path it would use. It is a plan, not permission, and it never installs
   packages silently.
3. Base R needs no declaration. Declare only add-on packages, each with its source, and
   keep the declaration with the original request identity.
4. The project library path is fixed per project; a check that reports a package present
   is still not a promise that the run will succeed.
