---
'kimaki': patch
---

Replies and tool lines that arrive from OpenCode while the bot is still connecting to Discord are no longer dropped. Before the gateway is ready a thread could not be looked up, which was read as "no project channel"; the bot now waits for Discord (up to 30 s, then retries) before loading the thread.
