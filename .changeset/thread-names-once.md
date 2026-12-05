---
'kimaki': patch
---

Threads keep one living name. An agent names a new thread once, as "<Hook> <Role>" in at most 4 words, and never renames it later by itself: when the job has really changed it proposes a name and the user decides. `kimaki send` prompts tell the sender to pass a role name with `--name`.
