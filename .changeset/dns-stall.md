---
'kimaki': patch
---

The bot keeps reaching Discord while the machine's name resolver stalls: it reuses a name's last known addresses when a lookup is slow or fails (one lookup per name at a time), and a message that never left the machine is sent again, in order, instead of being dropped.
