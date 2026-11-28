---
'kimaki': patch
---

`kimaki panel --tests` (or `tests:true` in the panel tool) shows the summary and failing test names of the last test command the agent ran as a `board:tests` block under `## Tests`. Vitest, Jest, Bun, pytest, cargo, `go test -v` and TAP output are recognised; nothing else from the output is published. Off by default.
