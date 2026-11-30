---
'kimaki': patch
---

On a Vocorum hub, a message can carry `delivery: "queue"` or `"fork"` beside its text. Kimaki then queues it after the current run, or answers it in a new thread, without a typed suffix. Without the field a message interrupts, as before.
