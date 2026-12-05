---
'kimaki': patch
---

The bot can tell you when a saved login can no longer renew: set `KIMAKI_LOGIN_ALERT_CHANNEL` to one of its project channels (and `KIMAKI_LOGIN_ALERT_USER` to who should be added) and it posts one thread per dead login, and one line when the login works again. Its keepalive call also asks again after 10 seconds when OpenCode had not loaded the plugin yet, instead of at the next round.
