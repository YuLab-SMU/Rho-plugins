---
name: media-workspace
description: Teaches Claude Code to inspect original media metadata and validate coordinate regions.
---

# Media workspace

Describe and select a region of registered media without touching its bytes.
Use capability.list to discover media.describe and object.read.

1. Register the media first and keep its exact {id, version}. Coordinates are declared
   in original media space: width and height come from the declaration, not from what a
   renderer happens to show.
2. media.describe reports the stored description of that version. Rendering is optional
   and never changes source bytes; a region selection maps back to original coordinates.
3. A region outside the declared bounds is refused rather than clamped, so a zoomed or
   cropped view cannot invent pixels that are not in the file.
4. If the file changed, the version is stale: register the new bytes instead of reusing
   coordinates that belonged to the old ones.
