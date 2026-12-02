---
'kimaki': patch
---

A run that waits a long time to retry (a rate limit can wait for days) now says when it will retry, as a time rather than seconds, and carries controls: Retry now, a choice of another model to carry on with, and the login steps when the login is the cause. A press stops the wait and continues through one hidden note; nothing is typed into the thread. Waits under a minute keep the plain retry line. `KIMAKI_RETRY_NOW_AFTER_MS` changes that threshold.
