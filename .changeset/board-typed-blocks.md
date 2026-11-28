---
'kimaki': patch
---

Workspace Boards can hold typed `board:<kind>` blocks that Vocorum draws as components. Kimaki validates them with Vocorum's shared validator before publishing, writes them in the hub's canonical form, tells the agent which blocks show as text and why, and redacts a secret inside one block instead of refusing the whole Board. Opted-in todo lists now publish as a `board:steps` block.
