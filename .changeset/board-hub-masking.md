---
'kimaki': patch
---

Workspace Boards are masked exactly as the Vocorum hub masks them: only a secret value becomes `[redacted]`, the rest of the line stays, and values that cannot be secrets (`max_tokens=4096`, `is_private=false`) are left readable. The agent is told which blocks or text were masked. A Board is no longer refused for a secret in its body; only a secret in its title is.
