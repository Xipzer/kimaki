---
'kimaki': patch
---

AGENTS.md: the command that verifies a change no longer updates snapshots. A failing snapshot is read first, and `-u` is run on purpose, for one file, when the new output is the intended one.
