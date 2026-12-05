---
'kimaki': patch
---

Workspace items on a Vocorum hub: an agent can put a page it wrote (one self-contained `.html` file) or a document beside its thread with the `kimaki_workspace` tool, or `kimaki workspace put|show|close <id> [file]` from a shell. A file under the same id is its next version, an unchanged file is not sent again, and a file or title that holds what looks like a secret is refused before anything leaves the machine.
