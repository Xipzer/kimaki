---
'kimaki': patch
---

The models a blocked run offers to resume on come in a useful order: the thread's own recent models first (newest first), then the models listed in `KIMAKI_RESUME_MODELS` (comma-separated `providerID/id`), then the rest in OpenCode's order.
