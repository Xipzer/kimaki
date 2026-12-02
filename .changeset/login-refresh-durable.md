---
'kimaki': patch
---

Saved provider logins no longer die from a lost or late token refresh, and idle logins are renewed in the background on every machine.

- A refresh answer is written to disk before OpenCode sees it. If OpenCode gives up waiting (it allows 30 s), or stops before storing the answer, the next refresh finds it on disk instead of sending a token the provider has already replaced.
- A token is never asked about twice at once, a request with no answer is tried again, and a login the provider has ended is asked about hourly three times and then daily, not on every round.
- Every saved OAuth login is looked at every four minutes, by the plugin's own timer and by the bot (OpenCode only loads a plugin for a folder in use, so the bot's call keeps this running on an idle machine). A token is renewed in its last five minutes; a login with time left is not touched.
- What the last round found is in `<opencode data>/kimaki-anthropic/logins.json`, and each refresh in `refresh.log`, with short hashes only.
