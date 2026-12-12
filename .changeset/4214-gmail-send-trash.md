---
"@schlessera/brain-common": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
"@schlessera/brain": minor
---

Gmail send and trash run over Google's Gmail MCP write tools (#4214), with the send approval contract, exact message previews, card-only trash, the account-scoped digest replay ledger and draft locks. Google's server has no draft-delete tool, so the v1 catalog has no draft deletion: the draft tool's `action` has no `delete`, `gmail.draft.delete` is not an operation or policy key, and `brain google` has no `draft delete` command.

A send reads the draft, its message and its thread, and binds its card and digest to exactly the `send_message` input it derives: To, Cc, Bcc, the subject, the plain-text body and, for a draft in a conversation, `replyThreadId`, with `includeSignature: false` and never a `draftId` or `replyToMessageId`. The card shows From as the connected account with a line that Gmail's signature is off, and has no Reply-To or send-as row; its payload has `include_signature: false`. A draft with an HTML part, attachments, a body over 32,768 code points, an unreadable header, an address that is not plain, no To or a sender other than the account refuses `draft_not_displayable` before any card, and every recipient is checked against `gmail.send_to` and `max_recipients`. The sent draft stays in Drafts, so the send result has no `draft_deleted`.

The digest ledger refuses a recorded digest (`already_sent/digest_recorded`) or a pending one (`outcome_unknown/digest_pending`) before any card. A send reserves its digest at its final admission and releases it only when the MCP transport proves Google ran nothing (cause `mcp/not_dispatched`); a send whose request may have reached Google keeps it pending with the cause `outcome_unknown/<reason>` (#5521). An approved send is one request. A send whose digest was recorded as sent answers its success even when the ledger then fails to close (#5604). The contract says `digest_failure_recording_failed` means the draft was not sent.

Trash pre-reads each message like a modify, refuses a draft's message (`policy_denied/draft_message`, since whether trashing it deletes the draft is unproven), makes one `trash_message` call per message, always asks, records no inverse, and stops at the first failed call with the `partial` envelope. `brain google gmail send` and `trash` refuse `policy_denied/standalone_irreversible` at the decision, before any credential, ledger or request. The live shapes of both write tools have not been checked against a real account.
