---
'kimaki': patch
---

`kimaki panel --changes` (or `changes:true` in the panel tool) keeps a `board:files` block and up to three small `board:diff` blocks of the project's uncommitted changes under `## Changes`, refreshed after edits and at the end of each turn. Off by default; secret-looking files never get a patch.
