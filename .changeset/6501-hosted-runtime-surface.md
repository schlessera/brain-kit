---
"@schlessera/brain-backend-claude": patch
---

New hosted Claude sessions leave out runtime features no hosted surface uses (#6501, #6502).

A hosted interactive session created from this release on no longer lists the CLI built-ins `Workflow`, `EnterPlanMode`, `ExitPlanMode`, `EnterWorktree`, `ExitWorktree` and `ReportFindings`, and runs with the runtime's bundled skills and workflows off (`CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1`, `CLAUDE_CODE_DISABLE_WORKFLOWS=1`, in the environment and the flag settings). The brain's own skills stay listed; the runtime's `plugin-authoring` entry, which the switch does not cover, stays too. In the keyless first-request capture a new chat's first request shrinks from 193,155 to 166,554 bytes. Both are retained with the session, so a session created earlier resumes with its tools byte-identical. Non-hosted interactive sessions and autonomous runs are unchanged.
