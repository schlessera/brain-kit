---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-server": patch
---

Settings › Accounts › Google says when Google is not set up on the host, and when the policy turns it off (#6014). On a host with no `BRAIN_UI_GOOGLE_HOME`, the section shows a "Not set up" card listing the five set-up steps in order (the two `BRAIN_UI_GOOGLE_*` settings, creating the home before the server starts, a restart, `brain google connect <address>` and the policy's `google` block), says once that the token key lives only in the server's environment and that losing it means connecting again, and links the Google hosting guide. It draws no account, Disconnect, endpoint or policy control. `GoogleSettingsSection` takes `setupGuide` for that link.

While a valid policy has no `google` block, or its `enabled` is not true, the account card stays and says Google is off in the policy and how to turn it on on a hosted brain: commit the block, sync the brain, and approve the incoming policy change. Each scope then says only whether it was granted. The policy controls stay in place, held, with that reason above them. `GoogleSettingsSection` takes `enabled` for this state.

The Google owner's status read (`GET /api/google/status`) starts the endpoint check by itself, once per change it sees: a service the policy newly turns on, or the account becoming available after a connect, and, on the first read in a process, each turned-on endpoint not checked there yet. It runs under the reader's authority, never while a check runs, and answers `checking: true` without waiting, so the section shows the result without a press. A check that fails or refuses is not repeated until the next change.
