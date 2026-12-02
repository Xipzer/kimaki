---
'kimaki': patch
---

On a Vocorum hub that offers live runs, a thread's reasoning text and tool progress reach the hub as they happen (PUT /hub/live/:thread), as deltas, one request in flight per thread, and the run is cleared when it ends. Nothing in the thread changes and Discord is not involved.
