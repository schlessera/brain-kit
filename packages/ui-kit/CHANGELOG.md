# @schlessera/brain-ui-kit

## 0.46.0

### Minor Changes

- ab7d0ad: New Gmail components: `GmailResultList`, `GmailThread`, `GmailMessage` and `GmailLabels`. They take props and callbacks only and never fetch. `GmailResultList`, `GmailThread` and `GmailMessage` each take a `view`. In the structured view, a row carries no slot for a sender, a subject or anything else a stranger wrote, and the header says once: "Structured view · dates, labels and counts only. Brain didn't read these messages." In the content view, every sender, subject, snippet, address, file name and body is shown as untrusted text, and a link in a body opens only through the full-address interstitial. Labels show as neutral chips with system labels as words, three of them and then "+N", which expands in place. A thread shows its newest message open and folds all but the last two of four or more earlier messages. Quoted history at the end of a body folds behind "Show quoted text". A body the payload cut says how much Brain read, and the rest loads on demand in the same states GitHub's detail section uses.

  New `revealInvisibles` and `invisibleSegments`. They show bidi controls, zero-width characters, tag characters and other hidden code points as `‹U+XXXX›` markers, and leave spelling that needs them, such as emoji sequences and Persian or Indic joiners, as written. `UntrustedText` is unchanged.

  `GitHubDetailSection` is now a wrapper over a shared detail section. Its API, copy and markup are unchanged. `Icon` gains `star`.

- 5b91bd7: Add Google write engine contracts (#4211): strict mail approval cards and distinct once, always and session answers isolated from generic tool grants; atomic decision/inverse storage, card-owned send locks and session-state deletion; metadata-only reversible and irreversible governance receipts and journal labels. Read and mail approvals share one strict `google` permission kind. The host sequences exact per-use cards, live admission rechecks, durable recording before a single dispatch, unknown-outcome handling and automatic startup cleanup recovery; bounded structured write receipts contain no mail text. An exact card stays within `GOOGLE_APPROVAL_CARD_BYTES`, stays bound to the safety it was shown under, and only the brain's owner can answer it. The writes run over Google's Gmail MCP write tools (#4213, #4214). A Gmail write a host cannot run (no Google write state, or no factory for the operation) refuses with `transport_incompatible/writes_unavailable` before a card, decision, inverse, digest, journal effect or request, and records no `google_call` event.

  - **Pre-reads come after every check they cannot change** (#5519). Before each pre-read of the first preparation and of a card's re-preparation, and before each approval answer that completes one, whichever factory sends it, the host refuses on a lost turn, owner or policy; on posture (an autonomous turn, a voice turn that would need a card, a turn with no approval surface); on a policy `deny` that applies at every class the input still allows (a modify adding `SPAM` is irreversible before anything is read); on a send under an empty `send_to` or a `max_recipients` of 0; on ids already above `items_per_call`; and on routing. A modify's message ids, an update's draft id or a reply's source id are never sent to Google first, and a refusal that only becomes true during a preparation stops its remaining reads. The account's write scope is read again before a card's re-preparation, so a scope lost while the card was open refuses before any further read. The checks that need the pre-reads' facts (the targets' hidden labels, a send's recipients, a thread's message count, a draft update's class) run after them, followed by the decision after preparation and the routing read before recording. The internal Google entry point of brain-common exports `decideGoogleCallBeforePreReads` and `lowestGoogleEffect`.
  - **Routing.** A write that reads its target before its card (a modify, a trash, a send, a draft update, a reply or a forward) is refused `recipient_restricted` or `recipient_unproven` in a conversation routed away from Google, whether or not it needs a card, with a message saying it reads its target first and stopped before its next request to Google; a plain draft create still reaches its card. A routing refusal of such a write never says Google was sent nothing, since its pre-reads may already have gone.
  - **Each request is checked where it leaves** (#5563). The read path of the MCP client takes a synchronous admission hook, as a write's final admission does, called immediately before each request that may complete a pre-read (the read, its retry, and an approval answer other than a denial), after the transport's own waits for catalog discovery, the account's concurrency slot and the access token. The host re-runs the check there on the turn's state as it is then, with routing as the turn reads it synchronously, and a refusal sends nothing. An approval answer that completes a pre-read is checked again after the answer is recorded and selected, and after a session grant is stored, so a change during those waits sends no answer and shows no answered item. A read that a write's preparation started but had not yet sent is refused at its request once that preparation has ended (`policy_denied/admission_closed`). The common MCP entry point adds the `McpReadHooks` and `McpIssuedToken` types.
  - **Read-back credential.** A draft's read-back is bound to the credential its write request's token was issued under, which the access token reports to the request's admission. A reconnect after the call began and before the write request neither sends the read-back to the owner's card nor leaves a voice write unconfirmed. A token that names no credential binds nothing, and its read-back goes to the owner.
  - **Refusal wording.** A write refusal that can follow a pre-read says nothing was changed, and a send's says the draft was not sent; a read's refusals say nothing was sent. This covers a policy, safety or posture change, cancellation, a declined card, a lost write scope and the decision's own write refusals.
  - **Cancellation** (#5521, #4657). When the turn ends while a write request still waits for its catalog, its write slot or its token, the call answers `policy_denied/cancelled`: Google received nothing, a single-call write withdraws its inverse, and a modify or trash lists that message unchanged and says no further changes were made. A cancellation once the request may have left is `outcome_unknown/cancelled`. Each admitted write request leaves once, a 401 or 403 included; the contract documents `policy_denied/already_dispatched` and `policy_denied/missing_admission`, and says each request is checked again and a draft is bound to the credential its write request used.
  - **Training and chat records** (#5756). A write asks the training gate before any request reaches Google, its pre-reads included: an interactive turn gets the training warning, a turn that cannot show it refuses `training_unconfirmed`, and the admission is checked again before each request, so a model provider that changes after a pre-read stops the write before it leaves. A write whose request may have reached Google, or whose pre-read returned mail, marks its chat with the account and records the Gmail ids it returned for the note rule, so disconnect lists and deletes the chat. A send whose outcome is unknown keeps its `outcome_unknown` error, which says the mail may have gone, when the turn's model recipient changes before its answer is released; so does a write whose chat could not be marked or recorded, whose `recording_unavailable` error says it may have been made (#5604).
  - **Audit.** A write's `google_call` line carries its `target`, the draft's id for a draft update or send (#5604). An Allow once chosen for Google's confirmation of a write that never left keeps, in the line's `confirmations` entry, the `answeredBy` that chose it (`card` or `undo`) with `withheld: true`, no choice and why (#5599).

- dd40949: New `GoogleApprovalList` and `GoogleAllowanceList`, for revoking standing Gmail permissions (#4212). They take props and callbacks only, and the host formats every time. `GoogleApprovalList` lists remembered approvals for Settings, grouped under each account's address, with a Revoke on each row. `GoogleAllowanceList` lists a restricted chat's allowances, one row per card. Each row shows how many changes are left, turning amber at 10 or fewer, and when the allowance ends. Each has its own Revoke button, which reaches 44px under a coarse pointer. `googleActionWords` gives the words for a standing action. A label action sets the host-escaped label name apart in curly quotes, as plain text, and falls back to the label id, in mono and unquoted, when the name is withheld. The rows are real lists, and each approval account is a group named by its address.

  Both lists draw loading, empty, unavailable, failed and revoke-error states. `state: "failed"` says the list couldn't be loaded and that what it holds may still apply. It shows the kit's red error box, never the loading placeholder or the empty line, and with the optional `onRetry` it offers a Try again button that reaches 44px under a coarse pointer. When Try again held focus as it was pressed, focus goes to the list's heading; a retry fired while focus was elsewhere moves nothing. The error box sits in a polite status region each list keeps for its whole life, so a Try again that fails again is announced once, in the words on screen, and loading is not announced. `unshown` counts rows the host holds but cannot name. While it is above zero, the list never says "None yet" or "Nothing is allowed". An amber notice under the rows gives the count: remembered approvals point to `brain google approvals`, and chat allowances say they still apply. The notice is separate from the revoke-error banner, and both can show at once.

  Each list revokes one row at a time (#5569, #5584). `onRevoke` returns a promise: a click followed by Enter sends one request, and every Revoke holds, still focusable and with its name unchanged, until that promise settles or while the host's `busy` is set. A row whose revoke is in flight reads "Revoking…", and the list says Revoking… in its one status region while a request runs, before a failed read or a failed check when both apply, so neither is lost. Enter and Space on a Revoke ignore a held key's repeats and keys typed into an input method's composition, so holding a key revokes nothing more than one press would (#5560, #5579). When the host drops a revoked row, focus moves to the next row, else the previous one, else the first row of a refreshed list; only an empty list sends focus to the heading.

- 5f97231: Gmail modify and draft save run over Google's Gmail MCP write tools (#4213), with exact approval payloads, inverse storage and draft snapshots. The MCP transport allow-lists `update_message_labels`, `create_draft` and `update_draft` with strict inputs: plain addresses only, no `htmlBody` or `attachments`, `includeSignature: false` on every `create_draft`, never an empty `update_draft` field, and every subject and body held to the tool input's text rules, whoever composed it. A live schema the input cannot meet makes only that tool unavailable. The write tools' live shapes have not been checked against a real account.

  - **Modify** pre-reads each message's labels and makes one call per message it changes, each charging one item to `reversible_per_turn` when dispatched; a message already holding the change makes no call and charges nothing. Each message whose call Google confirms is recorded in the prepared inverse before the next call goes, on the host and in `brain google`'s ledger (#5520); if that record fails, the modify stops before its next call with `unavailable/state_unavailable` and its `partial`. A failed call stops the rest, keeps only the inverses already earned, and its refusal adds `partial` with the changed, unchanged and unknown message ids (`outcome_unknown` when the failed call may have run). A modify or trash that stops after some of its messages changed says no further changes were made and lists the ones that changed, whatever stopped it: a policy, safety, authority or routing change, or a confirmation the host declined (#5563). A refusal before the first change says nothing was changed. A modify that stopped at a call that may have run keeps its inverse `unknown`, with the changed messages' undo and that message in `unknown_message_ids` (#5577). When its narrowed record cannot be stored, it keeps it `unknown` with exactly the messages it changed and its own unknown ones, so a message never sent does not read unknown and the undo of every message Google confirmed stays on record (#5592, #5604).
  - **Draft** create, reply and update show exactly what the host composes and count it in Unicode code points against 32,768. A reply's card also shows, apart (`quoted_original`), the original Google appends a quote of, in a format brain-kit does not predict; the mail card labels it as Google's. The read-back must hold the composed body (a reply's must start with it), and the fingerprint covers the stored draft. When it fails, the refusal is `outcome_unknown` with the `draft_id` Google answered with, kept as an unverified, never-executable inverse target. A draft create or update Google refuses outright, with a 403 or a 401, cannot have happened: its prepared undo record is withdrawn, so it never hides the draft's last confirmed fingerprint (#5604). A timeout, a lost connection, a 5xx or any other failure after the request left keeps the record `unknown`. A write whose confirmation was lost reads its record back as confirmed only when the record keeps this write's own draft id and fingerprint; one whose confirmation committed another result reads `unknown`, the draft's id kept unverified, so its undo is never offered under a fingerprint the write did not leave.
  - **Draft update** escalates unless brain-kit created the draft, it is unchanged since and its undo can restore it. One that fills a field the draft held empty (`undo_would_clear`), or whose draft holds a field `update_draft` would not take back, such as a long reply with Google's quote (`snapshot_not_restorable`), adds `undo_unavailable` to its card and result and records no executable inverse; the card says why it cannot be undone. An update keeps the overwritten draft as its undo snapshot, and refuses before any card or write when it would clear a field (`update_would_clear`) or drop an HTML part (`update_draft_has_html`) or attachments (`update_draft_has_attachments`). A draft create's and a reply's recorded inverse, deleting that draft, cannot run until Google's server has a draft-delete tool; both stay reversible, and the docs say why and exactly which standing admissions let one run without a card (#5525).
  - **Google's confirmation** of a write is answered Allow once only for the call's own approved, unedited card, and denied otherwise (`approval_denied/confirmation_not_shown`). An allowed answer that fails before it is sent (cancelled, or a credential failure) leaves the write not run, with its inverse withdrawn or, in a modify, that message unchanged. A misused admission refuses `policy_denied/check_not_admitted` or `policy_denied/missing_confirmation`, with nothing sent. Its text never reaches the model, and the `google_call` audit has metadata-only `confirmations`, recording Allow once only once it was sent, and unreadable or repeated requests too.
  - **No write is stored as resolved while its outcome is not** (#5520, #5577, #5592). Host start, before writes are ready and before expired inverses are pruned, and the next `brain google` write that takes the ledger's lock, before it records its own inverse, settle every write a stopped process left, a draft save included, as `unknown`: a modify keeps only the messages recorded as changed and lists every other message it was to change in `unknown_message_ids`, even when none was recorded; nothing runs again, and no draft id is invented. A modify whose outcome turns unknown in the running process keeps only its recorded calls the same way. An interrupted write whose record is unreadable is settled `unknown` with its record kept as stored and named once in the host log or on stderr, and the rest go on. Host start logs, and a `brain google` write prints to stderr, one line counting what it settled. Every `unknown` inverse is kept past the undo's seven days until its chat is deleted or the account's Google data is purged; past its expiry no inverse executes. A write that never dispatched leaves no row.
  - **Recording.** A write Google confirmed whose inverse the host could not confirm answers `unavailable/recording_unavailable`, keeps a draft's `draft_id` in the answer and records the change `unknown`. A host write whose confirmation committed before its reply was lost reads its record back and answers the success it is, a draft keeping its fingerprint. When the Google ledger fails to close after an operation whose work committed, that operation answers its own result and the failure is reported, in the host log or on stderr (#5604).
  - **`brain google gmail modify` and `draft create`** run card-less under `google.standalone.reversible: allow`, with their inverse in `BRAIN_GOOGLE_LEDGER`, under the standalone writes' lock; a standalone draft update refuses `standalone_irreversible`. They refuse the server's home (`BRAIN_UI_GOOGLE_HOME` set) with `unavailable/host_home` before any request or ledger entry, so no undo record is kept where no disconnect reaches it (#5128). A standalone write that waited for the lock reads the connection again before anything is sent or recorded: it refuses `unavailable/disconnected` when a disconnect was kept meanwhile, and `unavailable/connection_changed` after a reconnect. Its refusals that follow its pre-reads (`policy_changed`, `recording_unavailable`) say nothing was changed.
  - **A standalone write's answer** keeps its own outcome when its ledger record fails after it stopped: `outcome_unknown` and its reason where the call may have run, its `partial`, and the `draft_id` of a draft create whose read-back failed; where the ledger still holds the row, the change is recorded `unknown` with that id. Its message says Gmail made part of the change only when `changed_message_ids` is not empty. `brain google` reads a write's record back after a settlement failure: a confirmed record with the write's own result answers the write's success, and a stopped write's settled record its own refusal; a settlement that committed answers its success whether or not later closes fail. Only a read-back that finds no record proves the record missing, and the message then says it could not be kept. When the read-back fails too, or a stopped modify's fallback kept its record `unknown`, the message says the undo record's state is unknown and that the ledger may hold it. A change Google confirmed whose ledger or inverse is gone when it settles never answers success: it refuses `unavailable/recording_unavailable`, saying Gmail made the change and its undo record is missing, or that its state is unknown where the ledger still holds the row.

- fc2ef46: Gmail send and trash run over Google's Gmail MCP write tools (#4214), with the send approval contract, exact message previews, card-only trash, the account-scoped digest replay ledger and draft locks. Google's server has no draft-delete tool, so the v1 catalog has no draft deletion: the draft tool's `action` has no `delete`, `gmail.draft.delete` is not an operation or policy key, and `brain google` has no `draft delete` command.

  A send reads the draft, its message and its thread, and binds its card and digest to exactly the `send_message` input it derives: To, Cc, Bcc, the subject, the plain-text body and, for a draft in a conversation, `replyThreadId`, with `includeSignature: false` and never a `draftId` or `replyToMessageId`. The card shows From as the connected account with a line that Gmail's signature is off, and has no Reply-To or send-as row; its payload has `include_signature: false`. A draft with an HTML part, attachments, a body over 32,768 code points, an unreadable header, an address that is not plain, no To or a sender other than the account refuses `draft_not_displayable` before any card, and every recipient is checked against `gmail.send_to` and `max_recipients`. The sent draft stays in Drafts, so the send result has no `draft_deleted`.

  The digest ledger refuses a recorded digest (`already_sent/digest_recorded`) or a pending one (`outcome_unknown/digest_pending`) before any card. A send reserves its digest at its final admission and releases it only when the MCP transport proves Google ran nothing (cause `mcp/not_dispatched`); a send whose request may have reached Google keeps it pending with the cause `outcome_unknown/<reason>` (#5521). An approved send is one request. A send whose digest was recorded as sent answers its success even when the ledger then fails to close (#5604). The contract says `digest_failure_recording_failed` means the draft was not sent.

  Trash pre-reads each message like a modify, refuses a draft's message (`policy_denied/draft_message`, since whether trashing it deletes the draft is unproven), makes one `trash_message` call per message, always asks, records no inverse, and stops at the first failed call with the `partial` envelope. `brain google gmail send` and `trash` refuse `policy_denied/standalone_irreversible` at the decision, before any credential, ledger or request. The live shapes of both write tools have not been checked against a real account.

- c0e7b85: New `GoogleMailApprovalCard`, the approval card for one Gmail write (#4215): send, draft save, trash and modify. It takes props and callbacks only and is built on `ApprovalCard`. A send shows exactly what goes: From, the connected account, with a line that Gmail's signature is off, each recipient with its send-list match, Bcc on its own emphasised row, the subject and the conversation it replies in. The envelope summary counts Bcc. An empty Cc or Bcc row is omitted, and a send has no Reply-To row. The whole body sits in a keyboard-scrollable region with a "↓ n more lines" cue that counts the lines not yet wholly in view, and Allow is never gated on scrolling. The body is drawn exactly as it will be sent: one numbered row per line, every character as written, blank lines, indentation, runs of spaces and tabs kept, long lines wrapped, and hidden characters, a lone carriage return included, shown as markers. It is never read as Markdown and holds no links. Draft save shows the same envelope and body. An update shows its body change, line by line as the full body draws it, when the host passes the previous body (`previousBody`; today's payload has none). Trash and modify list the affected messages, five then "+N more". Modify states each label change in words. Irreversible cards (send, trash, and any modify or draft save the host classed irreversible) show no standing choice and have no `a` key. A reversible card shows the one standing choice its chat allows, with a note. A tainted chat puts its banner above the payload. Addresses, display names, the subject, the In-Reply-To ids and the affected messages' senders and subjects are drawn through `Field`, with hidden characters shown as markers; the sender address in the head shows its markers too. Gmail's message and draft ids, which the host validates, are drawn as plain text. `googleApprovalKeys` gives the single keys a card answers to, for printing and binding alike. `GOOGLE_SEND_RECIPIENT_REFUSAL` is the refusal sentence for a send the host refused. `ApprovalCard` gains optional `top`, `alwaysLabel` and `alwaysNote` props, and `shortcuts.allow` becomes optional. Existing cards render as before. The icon map adds `mail`, `trash` and `hidden-copy`.
- be23913: Add `GoogleJournalCalls`, a presentational list of reversible Google call decisions, with operation words, admission-specific decision words, distinct targets, review prompts for tainted admitted calls, and a truncation note. Empty input renders nothing and the heading level is configurable. Export `googleOperationWords` for the journal's outward receipts as well. These records describe decisions, not external completion; the journal offers Undo only where the host passes `onUndo` (#4217).
- 3a60e66: The turn journal offers Undo for a reversible Gmail write (#4217). For a journal with Google rows, ui-react reads the chat's recorded inverses and joins each to its row by `callId`, on the reversible calls and on the Google outward receipts. An update of a draft Brain did not create is irreversible on its card, yet keeps the draft's earlier text, so its receipt offers Undo beside a sentence saying so. Undo shows only while the host lists it as available; a refusal shows the host's words under its row; the listing is read again after every undo. One undo runs at a time across both lists. ui-kit adds `GoogleUndoControl`, `GoogleUndoScope` (one request hold and one status region for every Undo inside it), `GoogleOutwardReceipt`, `GOOGLE_OUTWARD_UNDO_NOTE` and `GoogleCallUndo.unverified`. ui-sdk's protocol adds the routes' shapes (`GoogleUndoListing`, `GoogleUndoEntry`, `GoogleUndoUnknownChange`, `GoogleUndoResult`, `GoogleUndoReason`), and ui-react's `BrainApi` adds `listGoogleInverses` and `undoGoogleInverse`, which takes an optional `signal`.

  - **One state per chat** (#5599). The turn journals of one chat share their undo state, also across closing and reopening: an undo running from one journal shows running in the others, a read that fails after an undo keeps every row's last outcome and refusal and only holds Undo back, and the listing is read again just after the earliest undo expires and while an undo started elsewhere is still running. A journal says Undo is not available only where the host does not offer it; any other failed read says the undos could not be checked.
  - **No stalled request strands a journal.** A listing that does not answer in time counts as failed. An undo whose answer does not come in time is cancelled in the browser, may have run and is never sent again, and an undo stays held until a listing read after its answer has settled. When Undo leaves a row while it has focus, or a later listing drops a focused Undo, focus moves to what the row now says.
  - **Changes that may have happened** are listed once per chat, beside its read grants, with their count. The chat reads that list only once the client knows the viewer is the Google owner, from the same status read Settings › Google draws its section by: a viewer who is not the owner, or whom the client does not know yet, sends no request for it. That status is read again on every new connection, keeping the last answer until the new one comes, so a viewer who became the owner sees the list and one who no longer is stops reading it. A status read that fails or misses its deadline is tried again on a bounded backoff while a chat is open, and a late answer from a read already over is dropped. The list is read again after a Gmail write's result, once any read in flight has settled: however many results come while one is in flight, one read follows it.
  - **A change set aside** (#5604). The undo listing's unknown change has an optional `setAside: { reason, at }`, also on `GoogleUndoUnknownChange` in `@schlessera/brain-ui-sdk/protocol`. ui-kit's `GoogleUnknownChange` takes it (`GoogleUnknownSetAsideReason`: `write_record_unreadable` or `undo_record_unreadable`; `at` a host-formatted date), and `GoogleUnknownChanges` draws under such a change that Brain could not read its record, or its undo's, when it restarted, and set it aside then. The chat passes the cause to that line in the reader's time; a cause this screen cannot read is left out, and the change is still listed.

- 7cd4954: `GoogleJournalCalls` takes `onUndo` (#4217): a reversible call whose `undo` is live offers Undo, one at a time, held until the host's promise settles and reading Undoing… meanwhile, and a call without a live undo says why in the host's terms (undone, expired, unknown, a draft Gmail cannot delete). A refusal the host passes back is drawn under its row. `GoogleUnknownChanges` lists the Gmail changes that may have happened, with the messages and drafts each may have touched and their count. Without `onUndo` the journal offers no Undo.
- 91c389d: New components for Settings › Google (#4218). They take props and callbacks only; the host reads, writes and formats every time. `GoogleSettingsSection` shows the connected account, every scope its grant holds or the policy needs, the grant's write permission, Google's MCP endpoints and whether they answer, and, after Google revoked access, the restricted state with its cause and its date, even when the account's address can't be read; it then offers only the purge: "Purge and disconnect…" is its one control, with no endpoint check and none of the section's other parts, and the open disconnect flow comes as `disconnect`, drawn in place of the rest. `GooglePolicyControls` proposes edits to the `google` policy block: the three class modes, per-operation overrides, who Brain may send to and the hidden labels. Each control calls `onPropose` with the complete new value of one key and never moves the host's value; a mode is only offered where the policy allows it, and an entry the container's check refuses is refused in place, beside its field. Every callback that asks the host for a change (`onPropose`, `onWithdraw`, `onGiveVoice` and `onConfirm`) returns a promise: one gesture calls it once, and the component's controls that ask for changes then hold, one request at a time, until that promise settles, fulfilled or rejected, whatever the props do meanwhile; a held control says it is unavailable, the component says it is busy, and the control shows its request running. `GoogleTrainingConfirmations` lists the "doesn't train on your data" confirmations with Withdraw, and lets the owner confirm a voice provider on screen, for the policy's account, through the training warning's own words; the question closes, giving nothing, if the account changes while it is open. `GoogleDisconnectFlow` lists every chat that holds Google data with a Keep switch, what Brain removes and what it can't reach, and disconnects only from its confirmation step, with `{ reviewed, keep }`; it then draws the running state and the complete, revocation-failed and partial answers, with the manual step whenever the revocation failed. The prop types (`GoogleAccountView`, `GooglePolicyView`, `GooglePolicyEdit`, `GoogleTrainingConfirmation`, `GoogleDisconnectPreview`, `GoogleDisconnectAnswer` and the rest) are exported with them.
- ef4c73e: Settings › Accounts › Google is wired (#4218). The section reads the connected account, the scopes its grant holds against what the policy needs, whether it allows Gmail writes, Google's Workspace MCP endpoints and the restricted state from a new owner-only `GET /api/google/status`, which never contacts Google. Every policy control (the class modes, per-operation overrides, `send_to` and `hidden_labels`) proposes the complete new value of its key through `POST /api/google/policy` as a complete `governance.md` for the existing policy-change review, as Settings › Apify does; nothing writes policy until the owner approves that review. The edit splices the `google` block by its bytes, so line endings, comments and other blocks elsewhere in `governance.md` stay exactly as they were (#5599). The remembered Gmail approvals are listed here and stay revocable while Google is restricted. `@schlessera/brain-ui-sdk` exports the routes' answer types and `GOOGLE_POLICY_EDIT_SCHEMA`; the common MCP entry exports `GOOGLE_MCP_ENDPOINTS`.

  - **Status.** The status chip and the phone row say "Disconnected" when the owner's disconnect closed Google on the host, whatever its kept record says, and "Unavailable" for every other reason (#5599). A disconnect kept on the host is drawn on the account after a restart: that it began and didn't finish, or ended, when, and which step did not finish.
  - **Check again** lists each endpoint's tool catalog once through `POST /api/google/endpoints/check` (one check per host at a time, under the disconnect fence; nothing is sent while the credential is unavailable), as `brain google status --catalog` lists it, and says whether each endpoint answered, did not answer or refused; the kit's endpoint row has a `refused` state. For an endpoint that answered, `missingTools` names every tool Brain uses that it can no longer call (missing, listed twice, or changed so Brain can't call it), and `incompatibleTools` those Google still lists but changed, so their input does not take what Brain sends (#5599, #5604). The section shows the missing tools under the endpoint in a short sentence and the changed ones on their own line ("Changed a tool Brain uses: …"); live tools Brain does not use are never shown. Check again holds from the first press until its request settles, and a check another screen started is read again on a bounded backoff while the section is open, so Check again comes back once it settles. Its announcement says what the check found: first, how many tools Brain uses an endpoint that answered no longer offers or changed, or how many endpoints lack one; otherwise the one change or how many endpoints changed, counting an endpoint whose state changed, one shown now and not before or before and not now, and one that offers again every tool it lacked, and "nothing changed" only when none did. ui-sdk adds `GoogleEndpointRead.missingTools`; ui-kit adds `GoogleEndpointView.missingTools`; brain-common's internal Workspace MCP client answers `start()` with the allow-listed tools the catalog lacks.
  - **Training confirmations** are listed with Withdraw, beside the remembered approvals while Google is restricted, since a chat that holds Gmail results still sends them to a confirmed model provider; nothing there gives a new confirmation then. Settings is the one place a voice provider's confirmation is given: `POST /api/google/training-confirmations/confirm` records it only while the credential is available and connected to the policy's account, and refuses a model recipient. A confirmation for an account other than the policy's is marked with that account and stays withdrawable. The warning card and the confirmations list name a recipient from one type and one table. A confirmation's address and account, and a voice provider's explainer and question, break a long Google account only between its parts, so none wraps mid-word at 320px.
  - **Disconnect** reviews every marked chat, sends exactly the reviewed and kept ones, and reads the preview again when a chat was marked since. The review and the confirmation count the chats an earlier disconnect did not finish deleting, which confirm continues. The confirmation says nothing is sent to Google only after Google itself refused the grant; when Brain can't read its record of a revocation, the purge says it still tries to revoke the grant. A submitted disconnect can't be edited: while it runs, Back and Cancel hold with Disconnect, and the confirmation keeps showing the preview and the choice that were sent, even when a new preview arrives. The answer lists a disconnect record that could not be kept as a step that didn't finish, names under what didn't finish the Gmail writes it cancelled that may have reached Google, draws a token that couldn't be removed once, not again as a failed file, and words each place a disconnect cannot reach rather than showing its identifier.
  - **Announcements.** Each Settings › Google component announces its running words (Proposing…, Withdrawing…, Confirming…, Disconnecting…) once, through one status region outside its busy controls, and Disconnect keeps its name while it reads Disconnecting….
  - ui-kit adds `GoogleDisconnectPreview.unfinished` and `revocationUnreadable`, `GoogleDisconnectAnswer.intent` and `unrecordedWrites`, `GoogleAccountView.disconnect`, `GoogleDisconnectRecordView`, `GoogleTrainingConfirmationsProps.policyAccount` and `GoogleUnfinishedDeletionView`, and `GoogleSettingsSectionProps.onCheckEndpoints` may return a promise. ui-sdk types `GoogleDisconnectResultRead.unrecordedWrites`.

- 6ae2e62: A replayed chat history marks every tool output it had to cut to fit its 400,000-byte bound: the call in `session_history` carries `outputCut: true`. An output that was JSON is withheld instead of sent cut mid-way, so a card that parses its result (the GitHub and Gmail reads) never receives JSON that no longer parses; a plain-text output keeps its start, ending `…[N chars elided]`. The agent's own history keeps every byte, and `GET /api/sessions/:id` still returns the whole output. `SessionHistoryMessage` tool calls gain the optional `outputCut`. The kit adds `ToolResultCut`, the note a card shows in place of such a result.
- d57f2e9: `GmailMessage` takes a `draft` and draws the owner's unsent draft as one: a "Draft" chip leads the labels in place of Gmail's own `DRAFT` label, the head line names the recipients ("To Telemachus · cc Eumaeus", or "— no recipients yet") and when it was saved, nothing says unread, and the content view's line reads "Content view · draft text · not checked". A draft Gmail returned without its message says "Gmail returned this draft without its message." with the draft's id, and offers nothing to press.

  New `GmailLabelList` shows an account's labels: system labels as words in Gmail's order, UNREAD and STARRED included, then the owner's labels alphabetically, with thread and message counts. A zero unread count is left out on screen but read out, and a count Gmail did not give shows as "—", never 0. After the first twelve of the owner's labels, "Show all N labels" expands the list in place and moves focus to the first row it revealed.

  The rest of a cut Gmail body says when it can't be shown because the message in Gmail no longer starts with what Brain read (`changed`), and who answered a load that failed (`failure`): Gmail, Brain's server, or nobody. A refusal that a retry would get again offers no Try again, and a connection that is gone or revoked is named as such.

- 661bac4: A whole Gmail body enters a note only on the owner's explicit request, and a note may name its mail in one source line (#5126; ruling 7, Nov 30 Q12 and Q15). Each Gmail result keeps, for its chat, a content-free record in a new `ui.db` table (`google_note_prints`): the hashes of the Gmail ids it returned and, for a `content` result, of every run of 40 normalised words of each message body. A result whose record cannot be kept is withheld (`recording_unavailable` / `note_record_unavailable`). A result's record is committed only once nothing can withhold it, and one the disconnect fence takes takes back exactly its own rows. The record is deleted with its chat and purged on disconnect, except a kept chat's (`google_note_prints` is among the disconnect's `purges`). The fixed system brief's Gmail line names the source line (`GOOGLE_NOTE_SOURCE_LINE`).

  - **What is checked.** In a chat that received a content result, every write that would put text into the brain is checked, on both backends: a native write or edit, a brain write tool, a server application, a shell command and a module's tool. Every text a brain write persists is checked, joined as one write: the path, the body, and every frontmatter field (title, type, summary, tags, deadline, next review and any other). On Claude, a permission answer or rewrite hook that replaces a call's input is checked again before the call is allowed, and `MultiEdit` is in the mutating hook's matcher. A chat with no content result writes without the check.
  - **The card.** A write that repeats 40 or more words of a mail in a row raises Brain's note card, a new `google` card (`GoogleNoteBody`, `request: "note_body"`), on an interactive turn while the owner is on screen. Write it once (`{ choice: "WRITE_ONCE" }`) lets that one call run, and the owner's consent binds to the exact input the card showed. Don't write, voice, a turn no owner can see and a shell command refuse with guidance to save facts, a summary, short quotes and the source line instead. The card has `check`, a bounded plain-text `preview` of the write and `omitted`; `GoogleNoteBodyCard` shows the preview in a scrolling, keyboard-reachable region in the transcript, a step's drill-in and the Actions pane. It takes Enter and Space once per press, ignoring a held key's repeats and a key pressed inside a composition, and it is a group named as the card while it asks and by its outcome once it settles, so focus that comes back to it after a refused press is announced as that card (#5604). A note card whose owner's last client leaves before it is shown is withdrawn at delivery.
  - **Refused with no card.** Raw message headers, Gmail's metadata fields (as a field, never in prose that names one), user label ids and a Gmail id from the chat's results outside the source line refuse with no card; an application refused this way answers `code: "google_note_rule"`. A note's source line is refused when its subject or display name holds an address, and when its web link holds a character or escape a read result's `view_url` may not (a quote, an angle bracket, a broken escape).
  - **Matching.** List syntax (numbered, lettered, roman, nested, bracketed and task markers), every HTML character reference (named, decimal and hex, closed or not, doubly encoded, an unclosed numeric reference before a letter such as `&#64i`) and a braced unicode escape (`\u{40}`) normalise away before words are compared. A body is kept under the window version `brain-note-window-v2`, and each copied word is counted once on the card.
  - **Unknown coverage.** A chat marked as holding Google data whose record is missing or damaged has unknown coverage: every write of 40 or more words there asks the owner on the card with `check: "unverified"`, and the cause is recorded and logged once (#5612). A chat's record holds at most 1,000 Gmail ids and 1,000 message bodies. A full record evicts nothing and marks the chat full, and from then on every write of 40 or more words in that chat asks the owner, whose card (`record: "full"`) says the chat has read more mail than its record can hold, beside any other gap the chat has. Each result whose prints found no room holds its own full mark, which its withholding takes back, so a chat whose every overflowing result was withheld is not marked full; at most 32 results hold one, and a later overflow marks the chat full for good.
  - **Gmail web links.** Each message of a Gmail thread, message or draft read carries Gmail's web link as `view_url`, in either view, when Google gives one that is Gmail's own and holds no address in any encoding, so a note's source line can end with it. brain-common exports the validator (`isGmailWebLink`, `GMAIL_WEB_LINK_MAX`) and the address check it shares with a note's source line (`holdsAddress`: every encoding the note rule reads, nested, decoded to a bound); ui-sdk's message schema accepts the optional field.
  - **Module tools.** A tool a module contributes to the brain's MCP server, named `mcp__brain__<module>_<tool>` or listed by the brain's own registry (`brain module list --json`, its `tools`) under whatever prefix a runtime gives it, bare or after an MCP client's `mcp__<server>__`, is checked like a core write: every string in its input, each object key on its own, with the same card and refusals. The registry only adds names, so a module removed after its MCP server started keeps its tool checked. The host reads the registry at most once a turn, only for a call in a chat the rule checks, and a read that has not answered in 5 seconds is ended with its CLI process, releasing its hold on the writer gate: `BrainClient.modules` takes a `runSignal` that ends an admitted run, beside its `signal`, which cancels only before admission.
  - `@schlessera/brain-ui-sdk` exports the card, answer and limit schemas, `GOOGLE_NOTE_RUN_WORDS` and `GOOGLE_NOTE_SOURCE_LINE`, and `BackendBridge` has the optional `googleNoteRule`; `BackendBridge.applyBrain` takes the originating tool call's id as an optional second argument, so a card raised on the application route names that call. `@schlessera/brain-ui-sdk/internal` adds `decodeCharacterReferences`. `@schlessera/brain-ui-kit` adds `GoogleNoteBodyCard`, which ui-react draws in the transcript, the step drill-in and the Actions pane.

- e77f5d7: A Google result reaches a model provider or a voice provider only once the owner has confirmed, for that recipient and that Google account, that it does not train on their data (#5127; ruling 7, Nov 30 Q7: warn and confirm per combination). The first Gmail read of a turn whose provider is not confirmed stops before anything reaches Google and shows Brain's training warning, a new `google` card (`GoogleTrainingWarning`, `request: "training"`) naming the recipient (the backend, the exact origin it sends to and how its account is billed) and the account. Proceed (`{ choice: "PROCEED" }`) records the confirmation, dated, in a new `ui.db` table and the read runs; later reads of the same recipient and account run without a card, and another backend, origin, billing or account warns again. Don't send sends nothing and the tool answers `training_declined`. Voice, a turn without a screen and a turn that cannot name its provider never warn and never grant: the call answers `training_unconfirmed` or `training_recipient_unknown`. A voice session started in a chat that holds Google results carries none of their text unless that voice provider is confirmed, and a conversation task's result in such a chat reaches an unconfirmed voice provider only as a fixed notice. The owner lists and withdraws confirmations at `GET /api/google/training-confirmations` and `POST /api/google/training-confirmations/withdraw`; a withdrawal applies to the next call.

  - **The recipient is what a turn actually sends to** (#5550, #5573). Its origin and billing both come from one report of the turn's host inference relay: the one origin it forwards to, whatever the provider folders, and the class of the credential each request actually carries after configured header precedence, `subscription` for a login and `api` for a key. A stored login that a configured authorization header replaces with a key is `api`, and a login sent only as a header (pi's `ANTHROPIC_AUTH_TOKEN`, a Claude profile's `authTokenEnv`) is `subscription`. `StartTurnRequest` has the internal `inferenceRelayOrigin(origin, billing)` callback, which the Claude and pi backends call once their relay has started. No profile stands in for the recipient, so the owner's billing override never changes it, and a resumed pi session, which runs its saved model whatever its profile, is named by that model.
  - **An unknown recipient.** A turn whose relay reports nothing answers its Google calls `training_recipient_unknown`. A second, different report leaves it with no recipient for good: an open warning is withdrawn, a Proceed on it records nothing, and a call already admitted refuses before its Google request or has its result withheld. A credential that would send a login and a key together has no class: the relay reports `billing` as `null`, the turn runs, and its Google calls refuse `training_recipient_unknown` with a message naming that credential as the cause, the `google_call` line carrying `cause: "credential_unclassified"`. Pi's primary and web-model relays refuse a request whose credential changed class during the turn, such as a login replaced by a stored key or removed to expose an environment key, and pi's web-model search is bound to the turn's relay origin and credential class.
  - **Checked where each request leaves.** The Gmail tools host checks a call's training admission inside the transport before each Google request leaves, after its token loaded, so a recipient change before a request sends that request nothing (the transport has an internal `admitRequest` hook), and again after every await on the way to the model, the audit line included. Each `google_call` audit line carries the call's own opaque `callId`, and a returned result withheld after its line was written records that line's correction: the same `callId` with the outcome `withheld`.
  - **Confirmations are reconciled.** A confirmation whose write or read-back failed, or that was written while the turn's model recipient changed, is reconciled by its id: that attempt's row is removed, so a refusal says nothing was recorded only once the row is known to be gone, and one that cannot be removed is named in the refusal as possibly recorded for the recipient the warning named. A confirmation recorded cleanly while the turn ended or lost the owner's authority stays recorded, and the call's refusal says so and that the next call uses it. A stale confirmation whose removal fails is read back: the refusal says it stays recorded only when the row is still there, that nothing was recorded when it is gone, and that it may remain otherwise.
  - **Delivery.** With no owner's client connected when the warning is first delivered, the call answers `training_unconfirmed`, and a later call asks again. A warning already delivered is an approval like any other across a disconnect of the owner's client: it stays pending, is redelivered on reconnect and expires with the turn. `PermissionRequest` has the internal `withdrawal` controller that withdraws a warning. The card takes Enter and Space once per press, ignoring a held key's repeats and a key pressed inside a composition, and in the Actions pane and the transcript it is a group named as the card while it asks and by its outcome once it settles (#5604).
  - `@schlessera/brain-ui-sdk` exports the payload, recipient, answer and confirmation schemas, `googleTrainingRecipientKey` and the refusal reasons, and `GooglePermissionRequest.input` is `GooglePermissionInput`; `@schlessera/brain-ui-kit` adds `GoogleTrainingWarningCard`, which ui-react draws in the transcript, the step drill-in and the Actions pane.

- 3d6d418: Google's read approval card names the mail a thread or message read is for (#5268), from the chat's own earlier results, whatever Google's message says. When the host returns a successful Gmail search or read to a session, it records the subject, the sender's display name and the date of each thread and message that result returned, from what Google answered, whichever view the model got. The record is display data kept with the chat's state (migration `108_google_read_items.sql`, at most 1000 items per chat), scrubbed when the chat is deleted and never copied by handoff; it never enters a tool result, provider history or an audit line, and nothing is fetched to name an item. A thread or message read's `GoogleReadApproval` payload gains the optional `item` (`GOOGLE_READ_APPROVAL_ITEM_SCHEMA`): `{ known: true, subject, sender, date }`, the subject bounded to 512 and the sender to 256 UTF-16 code units with `subjectTruncated` and `senderTruncated`, or `{ known: false, reason }`: `not_returned` when the chat's saved record has no entry for the id and the chat has no gap, saved or held in memory (a failed call, another session's result and an id another tool named name nothing), or `unavailable` when there is such a gap (a name the host could not record, one the bound dropped or cut, a chat older than the record) or the record cannot be read. A gap is kept per chat with its time and cause (`google_read_item_gaps`) and reported in the host's log; while it cannot be saved, the host holds it in memory and saves it on the chat's next Gmail call or card. A restart before that retry loses the held gap, so a later card may say `not_returned` for mail a result returned; that card names nothing, and never names the wrong mail. `GoogleReadApprovalCard` gains the `item` prop and shows it under Brain's question, before Google's message: the subject, the sender and the date, inert, captioned "From this chat's results", "Not from this chat's results. Brain can't say which thread this is.", or "Brain can't name this thread: its record of this chat's results is incomplete." A search card, and the answered one-line state, are unchanged. The transcript, a subagent's view and the Actions pane pass the payload's item to the card, its date formatted for the reader.
- f1eeaf2: The Gmail message-body display route can show a body Google asks to approve (#5278). When Google asks, the chat's session grant for reading emails answers it, exactly as it would a turn's read: the same live checks, one of the grant's 100 answers, a `google_read_answered` record and a `google_call` audit entry with `answeredBy: "grant"`. The route raises no card. Without such a grant Google gets no answer, and the route refuses 403 `approval_denied` with the reason `no_session_grant` and a message saying how to make one; while any label is hidden it answers 404 `not_found`. When the chat's read grants cannot be read, the route cannot tell whether a grant would answer, so it refuses with the reason `approval`, or `not_found` while any label is hidden, and the card shows a failure rather than asking for a grant that may already exist (#5542). A turn's read that can raise no card is audited `grant_storage_failed` in that case, not `no_card`. When Google asks nothing, the route reads the body directly.

  The rest of a cut Gmail message says when it needs a grant (#5542). `GmailDetailState` has `"needs-grant"`: the detail section says the rest of the message shows once this chat holds a session grant for reading emails, given by "Allow for this session" on a Google read card for an email in the chat, and keeps Try again. ui-react draws the route's 403 `approval_denied` with the reason `no_session_grant` as that state; every other `approval_denied`, and every other failure, keeps its own state.

  Each answered Google read record carries the optional `sourceToolUseId` of the tool call whose read Google asked about (#5343), and the chat draws one call's answered reads as one line, such as "Google asked to read 3 threads: allowed with the search". Only that id groups records: two calls' records never share a line, and a record without it stays a line of its own.

- 507f2a2: **A Google approval the app cannot read gets a card that can only refuse it (#4201, #5471, #5478, #5483, #5548, #5560, #5599).**

  - A Google approval request whose input the client reads as neither a Gmail read nor a Gmail write, for example from a host of a later release, reaches the chat. `BrainUiClient` takes the option `onUnreadableGoogleApproval`: with it, the client keeps only the request's id, tool name, raw input, session, turn and revision (`UnreadableGoogleApproval`), and remembers the turn so the denial echoes it. Without it, the frame is dropped and reported.
  - New `GoogleUnreadableApprovalCard` shows the caller's raw input and only Don't allow, prints the deny key when one is passed, and carries a "restored" chip when the card was restored. The raw input is plain text, and no value becomes a file link: the first 12 fields are shown with a count of the rest, each value is cut at 4,000 characters with a count of the rest, a wide input scrolls sideways inside the card, and a long one scrolls inside it past 256px instead of pushing Don't allow away.
  - The chat, its drill-in, a subagent step and the Actions pane draw that card for such a request, and for a request that names itself a read but cannot be read, which it never presents as Google asking. It prints and binds its deny key `d` where single keys are on. Don't allow sends one plain denial, which the host accepts, and nothing allows it: the chat never sends an approval for a Google card it cannot read. A Google tool's row, once its request is answered or closed, a row restored from history included, shows its raw input the same way.
  - A card whose answer could not be sent for want of its turn says why, stays answerable, and asks the host to send the request again so the next answer goes. A host answers the additive `approval_resend` frame, advertised as `server_hello.capabilities.approvalResend`, by announcing that one pending approval again with its turn, and the app's recovery uses it rather than resuming the whole chat. ui-kit adds `GoogleUnreadableApprovalCardProps.unsent`; ui-sdk adds `BrainUiClientOptions.onUnboundReply`, `APPROVAL_RESEND_CAPABILITY`, `ClientApprovalResend` and `clientApprovalResendSchema`; ui-react adds `ToolCall.approvalUnbound`.

- b52737b: A long or long-idle chat offers to continue in a new conversation before it gets expensive to resume (#5695). Beside the composer, a notice states how many tokens the chat re-reads with every message and the size a new conversation starts from, and its `Continue in a new conversation` opens the handoff review with the source profile selected. It shows once the chat's last request reaches its own first request's size + 100K tokens, and again at each doubling of that excess (+200K, +400K, …). When the provider's cache for such a chat has expired (the lifetime the provider reported, or 5 minutes), it says so on open, before the next message rebuilds it. `Not now` lasts for that chat, across reloads, until the next step. When the saved-state warning is also due, one notice shows and mentions it. Nothing is sent, archived or compacted by itself, and admission is unchanged.

  `result` and the first replacing `session_history` frame add the optional `contextSize` (`ContextSizeObservation`: `promptTokens`, `baselineTokens`, `observedAt`, `cacheLifetimeMs?`, and `ageMs?`, the observation's age on the host's clock as the frame is sent), recorded by the host after each settled turn from the turn's final main-thread request and kept out of the provider-facing conversation. The baseline is the chat's first main-thread request, whichever turn makes it. A chat that predates this release, and every Pi chat, stays unknown and shows no notice. `@schlessera/brain-ui-sdk/protocol` exports the rules and copy (`longChatStep`, `longChatIdle`, `longChatNotice`, `longChatCopy`, `approximateTokens`, `LONG_CHAT_STEP_TOKENS`, `CACHE_LIFETIME_FALLBACK_MS`), `@schlessera/brain-ui-sdk/schemas` adds `contextSizeObservationSchema`, and `BackendActivityEvent` adds `main_request_context`, which the Claude backend reports for each main-thread request. `SessionCatalog` adds optional `recordContextSize`, `readContextSize`, `markContextBaselinePending` and `contextBaselinePending`.

  `@schlessera/brain-ui-kit` adds `LongChatNotice`.

- 83d1af8: A directory inside the brain that the server's user cannot read no longer fails every maintenance launch. The Git attribute walk that runs before each launch skips a directory below the brain root that it cannot list or search (`EACCES` or `EPERM`), so the hourly scratch prune, the `brain --version` probe and other `brain` commands keep running. The skipped directory contributes no Git attributes, and its tracked files are neither masked nor reported as deleted. An unreadable brain root, or any other error, still refuses the launch.

  Each launch that skips a directory logs one `WARN` with every skipped path and its error code. `GET /api/status` and `POST /api/status/worker-host` carry the latest attribute walk's skips as `runtime.workerHost.unreadableSubtrees` (`{ checkedAt, paths, more }`, at most 20 paths plus a count of the rest; typed as `UnreadableSubtreesStatus`). A walk that skips nothing removes it, and a launch that walks nothing (Git inputs collected privately under a separate worker identity, or no Git metadata) leaves it unchanged. `brain-ui-cron` launches write the `WARN` to stderr. `@schlessera/brain-ui-kit` adds `UnreadableFoldersNotice`, and the app's worker host notices show it above the composer while the entry is present.

- b9931da: Skills can now use a third-party API token without its value ever entering the chat, the brain or a command (#5703). The owner stores a named secret, bound to exact `https:` origins and one header placement, on a masked card the new `request_secret` host tool shows, or through the owner-only `GET`, `PUT` and `DELETE /api/secrets[/:name]` routes. The host keeps it sealed (scrypt, then AES-256-GCM) in `BRAIN_UI_SECRETS_HOME` under `BRAIN_UI_SECRETS_KEY`; the home follows the Google home's placement rules and is masked in every worker view. The owner's interactive governed or strict turn's worker reaches it only through the per-turn secret relay named in `BRAIN_SECRET_RELAY_SOCKET`: a request with `x-brain-secret: NAME` and `x-brain-secret-origin: <origin>` goes to that bound origin with the value in the owner's chosen header, after an outward approval card that every secret-bearing request raises. Redirects are not followed, non-public destinations are refused unless `ssrf.allowRanges` allows them, and any echo of the value in the response is scrubbed, raw or encoded. The worker note and the capture tool's brief now say where credentials must not go and what to do when one is pasted. New sessions get the tool; existing sessions keep their roster. Without the home and key, secrets are unavailable with the reason and the server boots as usual.
- bb0fff5: Keep in brain (#5704): a file the agent built in scratch can be kept in the brain from the file viewer, without asking the agent again.

  - **The file viewer.** A scratch file's header says it is temporary ("Temporary — kept for 7 days") beside **Keep in brain…**, and its Share menu carries the same entry. The dialog takes a folder and a name, shows the path they make, asks before replacing an existing file, and shows the host's refusal in its own words. Open shows the kept copy, which stays when scratch is cleared.
  - **The route.** The owner-only internal `POST /api/files/keep` copies one scratch file, binaries included, up to 25 MiB, to a brain path. It refuses a source that is not a regular scratch file, a destination outside the brain, under `.brain/`, `.brain-ui/`, `workspaces/`, `context/hygiene/`, any `.git` folder, the index or cache directories, under a symlinked folder, on any protected path (both built-in tiers, `.env*` and the policy's `protect` entries), and an existing file the owner has not confirmed replacing. The write holds the writer gate exclusively and the brain and git locks, is recorded in a user journal turn, and a Markdown copy is indexed. It is not committed by the route: `brain sync` commits a kept text file, and holds a kept image or PDF for media review like any new media file.
  - **ui-kit.** New `ScratchFileNotice`, `KeepInBrainForm`, `KeepInBrainState`, `keepInBrainPath` and `KEEP_IN_BRAIN_SHARE_OPTION`, with stories for every state.
  - **Agent guidance.** New sessions are told to build a file meant to be kept or handed on at a brain path and say where, to use the deliverables folder the brain's `CLAUDE.md` names (asking once and recording it otherwise), to use scratch only for previews, share-and-forget output and work in progress a later answer needs (as the sandbox note already says), and, where the brain cannot take the file (a read-only brain or a binary file), to build it in scratch and point to Keep in brain. The sandbox note's link rule says the same. Existing sessions keep their original wording.

- c5ac6ae: A handoff carries the source chat's attached files (#5708). The handoff sheet lists the files the source chat's user messages attached, all checked by default with their name, kind and size, and the new chat's first message carries the checked ones. Assistant output and scratch files are never listed.

  `chat_message.handoff` adds the optional `attachmentRefs` (`{ kind: "attachment", fileId }`, at most 10). The host carries a file only when a message of the source chat references it, the requesting account uploaded it, it is still stored and its bytes are unchanged. The new chat then admits it as it would a composer attachment: the message limits apply, and a file with a reader goes only to a profile whose backend offers `read_attachment`. Any failure refuses the handoff with `HANDOFF_REJECTED` before a chat exists; a missing file is named. The destination references each carried file itself, so its turns can read them, and a repeated `handoffId` attaches nothing again. If the reference write fails, the next read of the file or Retry writes it again from the destination's durable records. A destination that routing moves to another backend, because the chosen profile is gone, admits the files again. `server_hello.capabilities.handoffAttachments` advertises the feature, and the sheet lists and sends attachments only to a host that advertises it. A client now keeps an attachment kind or reader it does not know instead of dropping the message's whole file list. Pending approvals, grants and running work still never transfer.

  `@schlessera/brain-ui-kit` adds `HandoffAttachmentList`, the sheet's checkbox list of attached files.

  `read_attachment` now refuses an original whose path the turn's provider masks hide from its model provider (#6383), as every other host read already does. A carried track travels as its path only, without its parsed coordinates.

- 5843379: A Gmail undo shows the Google read requests it answered (#5774). When Google asks to approve a read while an owner's Undo runs, the undo's result names each one, whether the undo ran or was refused: Google's read tool, the message, thread or draft id the read named, Allow once or declined, the host's reason, and whether an Allow once was withheld before it left (`GoogleUndoAnsweredRead`, the optional `reads` of `GoogleUndoResult` in `@schlessera/brain-ui-sdk/protocol`). The used inverse keeps them with its undo record, so the chat's inverse listing returns them on its entry and, for an undo whose outcome is unknown, on its unknown change, and a journal opened later still shows them. They hold ids and host reason tokens only, never Google's dialog text. The turn journal draws them under the undo's row, a reversible call's or an escalated draft update's receipt's, one answered line each in the look of Google's answered reads: allowed with the change, not allowed, or withheld (`GoogleCallUndo.reads` and `GoogleUndoAnsweredRead` in `@schlessera/brain-ui-kit`). `GoogleReadAnsweredLine` takes a declined entry (`GoogleReadAnsweredEntry.declined`) and a request with no choices.
- f600e9e: A repo path or wikilink in a receipt block's value opens in the file viewer, as the same path does in the answer's prose; before, the receipt drew it as plain text. A receipt loads the wikilink map itself, so a wikilink resolves in an answer that is the block alone. A shared or printed answer keeps the plain text. `Receipt` takes an optional `renderValue`, so a host can draw a row's value itself while the kit keeps its cell, glyph and wrapping. Wherever bare paths are linked (prose code, receipts, tool output), a path inside an address such as `https://host/get?file=plans/raft.svg` now stays text, and an empty `[[ ]]` keeps its text instead of disappearing.
- dd476d1: New chat policy overview parts for `ChatPolicyPanel`: `PolicyBand`, `PolicyLimitsTip`, `PolicyFilters`, `PolicyHostRow`, `PolicyPlaceholderRow`, `PolicyHostList` and `PolicySpend`, with `policyBandAction` and `policyBandTitle`. The state band names the state and draws at most one action, worded by the state: "Review", "New chat" or "Refresh", and none while recording, reading, offline or normal. "What's limited?" opens the restriction lines on hover, focus and tap, and Escape closes it without closing the panel. The count filters are a total and a toolbar of `aria-pressed` buttons; a zero count is hidden unless it is the active filter. Host rows carry a glyph with its word, a mono label, a meta line and either a chevron or one action (Undo, Check). The spend summary draws turn, chat and today with warn and stop marks, says "warned at" and "stopped at" in words, draws an unknown figure as "—" and "not reported", never `$0`, and takes an "as of" time and a coverage note. `ChatPolicyPanel` gains optional `band`, `filters`, `list` and `spend`; without them it draws exactly as before. `Meter` gains optional `marks`.
- 0a079cd: New chat policy inner views for `ChatPolicyPanel`: `PolicyInnerView`, `PolicyHostDetail` and `PolicyRuleScreen`. A host's detail draws its source, label and one sentence, facts only when given, the occurrences with a glyph and its word, an optional repeat count and Show, a reason when given, and up to two actions whose labels and disabled state the consumer sets. The rule screen draws the scopes as nested boxes in one radio group whose arrow keys skip a disabled scope, which says why; up to two switches named and described by their text; the "This will" lines; an optional warning and not-confirmed line; and Save. `ChatPolicyPanel` gains optional `view`: an inner view drawn in place of the overview, whose Back restores the overview's scroll position and returns focus to the row it was opened from. Without it the panel draws exactly as before.
- 680c045: Settings › Accounts › Google says when Google is not set up on the host, and when the policy turns it off (#6014). On a host with no `BRAIN_UI_GOOGLE_HOME`, the section shows a "Not set up" card listing the five set-up steps in order (the two `BRAIN_UI_GOOGLE_*` settings, creating the home before the server starts, a restart, `brain google connect <address>` and the policy's `google` block), says once that the token key lives only in the server's environment and that losing it means connecting again, and links the Google hosting guide. It draws no account, Disconnect, endpoint or policy control. `GoogleSettingsSection` takes `setupGuide` for that link.

  While a valid policy has no `google` block, or its `enabled` is not true, the account card stays and says Google is off in the policy and how to turn it on on a hosted brain: commit the block, sync the brain, and approve the incoming policy change. Each scope then says only whether it was granted. The policy controls stay in place, held, with that reason above them. `GoogleSettingsSection` takes `enabled` for this state.

  The Google owner's status read (`GET /api/google/status`) starts the endpoint check by itself, once per change it sees: a service the policy newly turns on, or the account becoming available after a connect, and, on the first read in a process, each turned-on endpoint not checked there yet. It runs under the reader's authority, never while a check runs, and answers `checking: true` without waiting, so the section shows the result without a press. A check that fails or refuses is not repeated until the next change.

- e8d4fa4: Group the chat policy panel's inputs that are not network inputs by source,
  detector and turn (#6025). One row now reads, for example, "Gmail content ·
  23 inputs · turn 4 · 8:40–8:41 AM", where each input used to be a row of its
  own; network inputs keep their host rows. Counts, filters, sort and paging
  cover these rows as they cover hosts, and the band's Review opens the largest
  group to review. A search result's row names the source of its matches in
  words ("Search result · files in a workspace", "… · not proven inside the
  brain"), never only "Local search result". A group's drill-in lists every
  input with the step that read it, as the transcript labels it (the tool and
  its main argument, such as the search pattern and path or the Gmail call),
  "Show in chat" and its own Accept. Where the host's offer lists the
  `source_turn` group kind (#6023) and takes that many inputs, the drill-in also
  draws "Accept N", sent as one decision naming exactly the inputs shown and
  announced once; without the offer each input is accepted on its own. In the kit, `PolicyOccurrence` gains
  `step` (the tool, and its argument drawn verbatim as `UntrustedText` code)
  and `accept` (an Accept beside Show), with stories and baselines for both
  drill-in states.
- 38ddcb9: A Gmail thread read asks for one approval per page, its listing's (#6038). Once the owner allows a thread read's listing, on its card, under a session grant or by Google's Always, the host answers that page's `get_message` reads of the messages the listing returned with Allow once, in the same call and without a card. Each is recorded as the message read it is, with the new `GoogleReadAnswered` kind `{ kind: "thread" }` (and `answeredBy: "thread"` in the `google_call` audit's `approvals`), and drawn as an answered line that says it was allowed with the thread read (`GoogleReadAnsweredBy` kind `thread` in `GoogleReadAnsweredLine`). A read of a message the listing did not return, a read in another call or after the call ended, and every read after a declined, refused or withheld listing fall back to the usual rules (a session grant, otherwise a card); a page read answered by its listing never uses the session grant. `brain google gmail read` asks the terminal once for a thread page the same way, and prints an answered line for each page read.
- 9b4b1ec: The chat's Gmail components draw a page of a thread and a slice of a long body (#6040). `GmailThread` takes `listed`, how many messages the thread lists, and `refused`, the page's messages too large to read (`GmailRefusedMessage`): when the thread lists more messages than the page shows, its head says "3 of 12 messages", and each refused message is its own line under the messages, "— A message from Penelope was too large to read.", with the sender in an untrusted field in the content view and no sender in the structured view; a message refused only for want of room in this read (`GmailRefusedMessage` `cause: "no_room"`) says it "did not fit in this read" instead. A refused message never opens. A page that holds the whole thread with nothing refused draws as before. `GmailMessage`'s `untrusted.bodyOffset` says where a body slice starts: a slice past the body's start names the characters Brain read ("Brain read characters 22,001 to 46,000 of 49,152."), whether the body goes on after it or not, and its rest counts from where it ends.

  A Gmail thread read's card passes `messages_listed` and `message_refusals` to `GmailThread`, with each refused message's sender from the listing in the content view, and the tool row's summary counts every message the thread lists ("thread · 12 messages"). A message the thread only lists is counted, never drawn. A message read's `body_offset` reaches the kit, and a body whose result has a `next_body_offset` is drawn as cut.

- ef5decc: In 0.46.0, use GoogleCalendarApprovalCard for a single Calendar invitation, edit, deletion, RSVP or separately approved journal change. It shows who can see the event and who gets email, including when no email is sent.
- 65fecee: In 0.46.0, hosted chats can list calendars and events, search the primary calendar, read one event and check availability through Google Calendar. Structured results use chat-specific handles and omit third-party text. Content reads mark the chat as having received untrusted input. Google can request approval on any page. Copying 40 or more consecutive words from a Calendar result into a note requires the owner's approval. Settings shows the shared read policy and the grants that cover Calendar access. Calendar writes and responses are reserved for a later change (#4222).
- ef5decc: Hosted Calendar can invite or remove guests, delete events and answer invitations with a separate owner approval for every change. Set the invitation list through Settings and review the proposed policy change. Notifications default to none. Guests may still see the event. Check Calendar before trying again if a reply is uncertain (#4227).
- 65fecee: Add CalendarAgenda, CalendarEvent and FreeBusy for Calendar read results. Keep structured views free of third-party text and show incomplete coverage alongside availability suggestions.
- 04a16ff: Add `GoogleReadAnsweredLine` and `GoogleReadGrantList`, the Google read card's
  quieter siblings: a line for a mail read the host answered without a card (or
  for a run of reads that name one call), opening to Google's dialog rendered
  inert, and the chat's read grants with their times and counts, unconfirmed
  when the host could not be asked. The transcript draws each answered read as
  its own line, once, at the end of its turn, lists the chat's grants beside its
  network grants, reads that list again whenever it may have changed, and ends a
  grant from its line or its row with one call per press.

  - On a narrow answered line, "Google asked to …" is cut before the outcome, and an outcome wider than the whole line, such as a session grant's run with one answer withheld beside End grant, wraps onto a second line, so "withheld" or what answered always shows whole (#5604).
  - The chat checks every row of every grant list answer it receives, from its own client or from an api passed to the root (`BrainUiRootOptions.api`) (#5394, #5400): a string id, 1 to 200 characters long (the range the End route accepts) and unique in the answer; an operation Brain knows; times a date can hold, with the grant time no later than its lapse; whole non-negative counts, with a limit of at least 1 and an answered count at most its limit. An answer with any row that fails, or one that throws as it is read, counts as a failed read: the grants last listed stay on screen as unconfirmed, with no End, until a read succeeds again. A row at a boundary (as many answered as its limit, granted as it lapses, a 200-character id) is listed live.
  - A failed list read reports its cause through the connection store's `reportError` (#5401): `GOOGLE_READ_GRANTS_REFUSED` when the request was answered with an error status, `GOOGLE_READ_GRANTS_UNREADABLE` when its answer could not be read or was not a list Brain can trust, and `GOOGLE_READ_GRANTS_UNREACHABLE`, whose words claim no cause, for no answer or a failure Brain cannot place. Each kind is reported once per chat until a read for that chat succeeds; the report changes nothing the list draws.
  - A failed End reports its cause on every press (#5424): `GOOGLE_READ_GRANT_END_REFUSED` when the request was answered with an error status, which a proxy's error page can be too, `GOOGLE_READ_GRANT_END_UNREADABLE` when its answer could not be decoded, and `GOOGLE_READ_GRANT_END_UNREACHABLE`, whose words claim no cause, for any other failure. Neither refused message says the host sent the error (#5440).
  - An End refused with a 4xx status only clears the grant's ending mark and reads nothing, so a grant the list still holds as live can be ended again. An End whose answer could not be read, never arrived, or was an error status that is not a 4xx, such as a proxy's 502 or 504 or the host's own 503, reads the grant list again once (#5439, #5454). Until that read answers, the list shows as unconfirmed and offers no End; the read then shows the grant ended when the host no longer lists it, or live with its End ready when it does. A failed reread is reported as the list's own failure. This holds for the default client and for an api passed to the root.
  - `GoogleReadGrantList`'s `onEnd` returns a promise (#5584). A click followed by Enter sends one request, and every End holds, still focusable and with its name unchanged, until that promise settles or while a grant is marked `ending`, which reads Ending…. The list says Ending… in its one status region while a request runs, before a failed read or a failed check when both apply, so neither is lost. The chat passes each end's own promise.

- e3e527a: **The host relays Google's approval of a mail read to the owner.** It adds bounded read-card and answered-event contracts, and operation-scoped session grants with owner-only list and end routes. Google's dialog never enters provider history, and a retained brief is kept.

  - **Who answers.** A `WsHost` built without `googleOwner` lets the turn's own principal answer every Google card: deny a card it cannot read, and answer a Google read card. Another principal cannot answer, and an approval of a card that is neither shape is refused (#5479). `createApp` always passes `googleOwner`.
  - **An answer is recorded as it is sent.** A turn's allowing answer to Google's read approval (on its card, under a session grant, for a search's hits or for a Gmail write's own reads) is recorded in the call's `google_call` audit line only as its request leaves (#5612). That request's last check, after the wait for its token, checks again that the turn is current and its owner's, that its policy and chat are unchanged, that a grant is unexpired, and that the connection generation the home's marker names is the one the answer was chosen under. An answer that no longer holds is not sent: the read is refused `approval_denied`, and the audit entry is withheld with the `reason` `stale_authority`.
  - **A Gmail write's own reads** (#5517). The reads of a write's first preparation are answered on the owner's read card or under a session grant. After its card, a re-preparation read that repeats one the first preparation had answered Allow once (the same operation, tool and arguments, under the same credential) is answered Allow once without a card. So is the read-back of the draft the call's own request created or updated, under the credential that request's token was issued under. A read of anything the first preparation did not read, a read from another call, a read under a credential reconnected since and a read after the call ended go to the owner. Each such answer passes the same live checks as a search's own thread reads and is recorded and shown as an answered line: the `google_read_answered` frame's `answeredBy` and the `google_call` audit's `approvals[].answeredBy` have the kind `write`. A host without session read-answer storage asks the owner. The chat draws a write's answered reads as a line that says "allowed with the change", with no grant to end.
  - **An answer that never left reads as withheld** (#5576, #5604). When the host answers without a card (a session grant, a search's own reads, a Gmail write's own reads), it shows the answered item before the request carrying the answer leaves. If that request is then refused at its last check or fails before it (the call was cancelled, or its token failed), the record is marked `withheld: { reason }`, sent again under its id and replayed with the mark, and the chat's answered line says "withheld" in red, with the host's cause in its details. An allowing answer chosen on a read card is held from the moment the host accepts it. If the read is refused before its request is built (the turn, its policy, chat or credential moved while the card waited, a write's own check refused the read, its session grant could not be written, or the host could not check it) or its request never leaves, the answer is marked withheld in the call's audit and on the card. The host sends the card's `tool_resolution` again, still `granted`, with the additive `withheld: { reason }`, the same reason token the audit records, and a later reply's resolution carries it too. The `google_call` audit entry of such an answer records `withheld: true` with `choice` null and the cause as `reason`. A denial is never marked.
  - **The mark survives.** A withheld mark that could not be written to its row is written again at each later replay of its chat and on a timer that backs off from one second to a minute, until it lands; the host log says once that it failed, and once that it landed. A host restart before then replays the item as answered. `session_resume` replays the chat's marked outcomes after its history, and a connection's `client_hello` replays every chat's, to clients that asked for host outcomes; a replayed mark leaves every chat's run state as it was. The audit line that records a card's answer as withheld names the card it marked (its `approvals` entry carries the card's `toolUseId`), and `session_resume` also replays the mark from the resumed chat's audit lines, once per card, so a tab kept open across a host restart, or after the host's last 512 settled outcomes moved past the card, learns that the answer never left. An audit line that cannot be read is skipped and logged once per resume; the resume and the in-memory replay go on.
  - **A late withheld answer corrects its line.** An answer chosen for one of a Gmail call's reads that is withheld after the call's `google_call` line was written (a write's pre-read its factory did not await, refused `admission_closed`) records that line's correction: the same `callId`, tool, operation, view, outcome, code and reason, the optional field `corrects: "approvals"`, and the call's approvals as they ended. Each line keeps its approvals as they stood when it was written.
  - **The disconnect fence.** Once the fence took a read's call, nothing more is sent to the chat. An answer of it that never left is still marked withheld on its row, so a chat the owner keeps replays it withheld; the mark finds no row of a chat the purge emptied, so it recreates none.
  - **Declined reads.** A read the host declined before its answer was selected never shows the owner an "allowed once" line on resume or in the chat's history, even when the host also fails to delete the read's recorded answer and then restarts (#5388). A read declined after its answer was selected is hidden by the running host; if its delete also failed, a restart can show it as answered.
  - **Withdrawn and voided grants.** A grant the host withdrew, after its write or the check that follows it failed, is not listed to the owner as live when the host also fails to end it, and the grant store hands it to no caller (#5433). Grants the host voided because the credential read as unavailable or as another account are neither listed nor used by a later read when their delete fails, even once the credential reads as the same grant again (#5450). The next grant check sends the delete again, and grants written after the void stay usable. After a restart, the old epoch keeps such grants unlisted, and host start, or the first reconcile after a failed host start, deletes a withdrawn one. A failed delete is reported to the host's log with its error class, and once more if the first retry fails too.

- 3541cdb: Add `GoogleReadApprovalCard`, the owner's card for Google's approval of a mail
  read: Brain's question over Google's inert message, every choice Google offers
  in its order with Brain's session choice after Allow once, the rest of the
  request collapsed, and a one-line answered state. The transcript and the
  Actions pane answer it with exactly the chosen value.

  An answered or closed read card in the chat is a group named by its outcome and
  what was read, such as "Google read approval: allowed once, read thread"
  (#5588). The card takes an optional `withheld: { reason }`: an allowing answer
  chosen on it that never reached Google reads "Withheld", in the words an
  answered request's line uses, with the host's reason as its cause (#5604). The
  answered line keeps its outcome whole: on a narrow screen what was read is cut
  first and Google's first line takes only the room left, and an outcome wider
  than the line, such as a long label of Google's, wraps instead of being cut.
  The Actions pane's receipt for a Google read answer says "Withheld", in the
  read card's red, once the host marks the answer as never sent.

- aeeb7af: A Network card in a chat that read untrusted content can now save its host as a standing rule: choose "Always allow this host", read what the rule allows, and confirm. Later chats reach that exact host and port without asking again. The rule only lets chats send to that host; content from it still counts as untrusted. Remove it in Settings → Security (#5687).

### Patch Changes

- 978f80a: Approval cards are harder to answer by mistake. In the chat and on the Actions pane, an answer goes only to the request its card showed: one that lands after the card was answered, while its answer is on its way, or after the request changed in any way (its revision, its tool, its kind or its input) sends nothing, so a double press sends one answer, and neither an Allow nor a refusal reaches a request it was not shown for. The chat's network approvals follow the same rule. The same request raised again is still answered, whatever order its input's fields arrive in. When a refused press's card is redrawn as a different request, focus stays on the card instead of falling to the page.

  Single-key answers, and Enter and Space on an approval card's buttons, ignore a held key's repeats and keys typed into an input method's composition, so holding a key answers only the focused card, once. A pane network card's printed `a` hint names the choice `a` makes.

- 4481917: A network grant's Revoke in the chat header ignores a held Enter or Space and keys typed into an input method's composition, as the approval cards do, so holding a key revokes nothing more than one press would.

  Every card focus can come back to after a refused press, in the chat and on the Actions pane, is a group named as the card, so a screen reader announces it.

  The chat's network approval stack prints its `a` on the choice `a` makes when "Allow once" is not on offer, on this site or on all sites for this chat, and `a` allows nothing on a card that shows no allow of its own.

- f825b91: A question nobody answers within two minutes now ends its turn, and the answer starts the next one (#5691). Before this, an unanswered `ask_user`, `ask_user_list`, `ask_user_rank` or `ask_user_form` held its turn's worker, slot and relay open until the hard turn limit fired, and the late answer arrived after an interrupted tool call and the runtime's `No response requested.`.

  An answer within the grace window (`ASK_GRACE_WINDOW_MS`) returns exactly as before. Past it, the ask returns the fixed `ASK_DEFERRED_PAYLOAD`, the model ends its own turn, and the turn completes normally: no timeout, no host stop. Once a question deferred, any further tool call in that turn is refused before it runs, and a batch of such calls ends the turn, on Claude and pi alike; a sibling call in the same batch still completes. The card shows "Waiting for your answer" instead of an ended question. Its Submit settles the question once, through the existing receipts, and the host sends the answer as the chat's next message, keyed by request id and question position, item or node id, never quoting the question. A reload rebuilds the answered card from that message. The card stays answerable until a later ask, the end of a later turn, a dismissal or a handoff, whose drafted summary says a question stayed behind; then it offers Send as message as before. Voice turns, other host work and subagent asks keep the blocking ask.

  Additive contract: the deferred tool result, `awaiting?: true` on the four re-sent ask request frames, `MessageSource` `"ask_answer"` (host-written only), the optional `AskOptions` on the four `BackendBridge` asks and handlers, and the new `tool-contracts` exports. The four ask tool descriptions and the sandbox note's time-limit line gained one fixed sentence each, which changes every session's tool and instruction prefix once, on upgrade.

- 281b4ac: Under reduced motion, hover and focus colours, copy reveals and disclosure chevrons change at once instead of fading. The kit's `tokens.css` sets Tailwind's default transition length to zero under `prefers-reduced-motion: reduce` and inside `[data-motion="reduce"]`, which stills every `transition-*` utility that sets no length of its own, such as a tool step's row in chat. The app's own link and streaming-line transitions now run only when motion is wanted.
- 8474b69: A Gmail draft read whose headers and labels leave no room for any of its body refuses `too_large` / `result_budget`, as a message read does, and names `view: "structured"` when that read fits: a draft read takes no `body_offset`, so it never answers an empty slice that nothing could continue (#6057). `brain google --help` says each read and search result is held to 40,000 characters as `--json` prints it, its line end included. In the chat, a Gmail message slice that starts past the body's start offers "Show the rest": the body after the slice, shown once the full body still holds the slice where Brain read it. When it does not, the rest says the message in Gmail no longer has what Brain read in the same place (`GmailMessage` passes the slice to the shared detail section). A display body the route cut before the slice ends is never called changed.
- ef5decc: Hosted Calendar can create and edit no-guest events with a fresh owner approval for each change. Connect with `brain google connect --write` to grant the enabled services their own write scopes. Calendar edits recheck the complete event after approval. Eligible journal entries support a separate approval to remove the new event or restore the edited fields. Check Google before trying again if a reply is lost (#4226).
- 1b82ed3: Optimize web app loading and rendering across initial bundle size, HTTP transport, schema construction, markdown rendering, and chat/page render paths:

  - **Lazy schema construction and tree-shaking**: defer Zod schema allocation behind `lazySchema` proxies in `@schlessera/brain-common`, `@schlessera/brain-apify`, and `@schlessera/brain-ui-sdk`, split wire-only Google/GitHub/bridge/block contracts from heavy server catalogs, and replace `ui-kit` barrel imports with direct icon/module paths so unused icons and heavy components tree-shake out of the initial chat shell.
  - **Route, overlay, and renderer code-splitting**: split secondary pages, modals/sheets (`MaskEditor`, `DesktopPalette`, `SearchPanel`, `HandoffSheet`, `ShareIntakeGate`, `DigestCard`), heavy tool renderer packs (`brain-ui`, `apify`, `github`, `gmail`, `calendar`), ask-user exchange cards, `ToolCallEntry`, and `DiagnosticReview` into lazy chunks, cutting the production shell initial JS by ~50% across raw, gzip, and brotli.
  - **Dynamic gzip compression in `@schlessera/brain-ui-server`**: add `compressMiddleware` for compressible HTTP responses between 1 KiB and 4 MiB when the client advertises `gzip`, appending `Vary: Accept-Encoding` while skipping strong `ETag` (`If-Match` concurrency), `Accept-Ranges` byte-rangeable transfers, >4 MiB bodies (streaming unknown-length bodies through with cancellation propagation), SSE, binary, pre-compressed, `no-transform`, `HEAD`, and `206` responses.
  - **Fast rendering paths**: add a safe, fallback-guarded `renderFastMarkdown` fast path before `react-markdown`, memoize chat/transcript rows and selectors, optimize `GraphView` separation with a flat spatial grid, and fix touch `onPointerLeave` in `SpokenTurn` so touch taps do not dismiss hover-revealed details before click dispatch.

- 7c04dcf: Clean up internal package exports, React ref/effect patterns, and workspace manifest metadata without changing any public API surface or runtime contract:

  - Remove unused internal exports and dead declarations across all 22 workspace packages and enroll every package in the unused-exports gate.
  - Resolve all grandfathered `react/refs` and `react/set-state-in-effect` diagnostics in `@schlessera/brain-ui-kit` and `@schlessera/brain-ui-react` (burning the React ratchet baseline to zero and enabling both rules in `.oxlintrc.json`) while keeping public component signatures unchanged.
  - Normalize package manifests (`keywords`, `engines`) and align drifted `@types/bun`, `@modelcontextprotocol/sdk`, `@anthropic-ai/claude-agent-sdk`, `@types/react`, and `micromark-util-decode-string` dependency ranges.

- 854c903: Keep Show and Accept aligned and preserve the scroll position when accepting
  one input in a chat policy group. Keyboard focus advances to the next input
  that still needs review.
- Updated dependencies [7c04dcf]
  - @schlessera/brain-render-template@0.46.0

## 0.45.1

### Patch Changes

- bcb1055: The composer's Send and Stop reach a 44px touch target under a coarse pointer (#5719). Both still paint a 28px disc and carry the kit's `.bk-hit` utility, as other small controls do. A fine pointer and a disabled Send are unchanged.
  - @schlessera/brain-render-template@0.45.1

## 0.45.0

### Minor Changes

- be9f6f4: Choose the default live-conversation service in Settings › Voice (#3616).

  - **Server.** `createApp` accepts `conversationProviders` (several live services) and `defaultConversationProviderId`; `conversationProvider` still means a list of one. Startup fails on both options, duplicate ids or a default that is not registered. `GET`/`PUT /api/settings/voice`, shared with the persona selection, add a top-level `defaultProvider`/`revision` pair for the brain-wide default with its own revision. Writing has its own owner-only guard: the owner's password or passkey session or the ambient human; anyone else gets 403 with an empty body. Unknown ids are 400 `LIVE_PROVIDER_UNKNOWN`, stale revisions 409 `LIVE_SETTINGS_CHANGED`.
  - **Wire.** `server_hello` adds `conversationProfiles` and `liveDefault`, and sends `conversationProfile` only while a service is effective, so a single-provider host is unchanged. A save sends `live_settings` to open connections. `conversation_start` accepts `providerId`, which must equal the disclosed profile's; `conversation_opened` adds `providerSource`.
  - **Selection.** A Start uses a one-time pick, else the saved default if it is still registered, else the host default or the only service when nothing is saved. A saved default that is no longer registered requires an explicit pick and is never replaced by the host default. A save applies from the next explicit Start; a running conversation and its reconnects keep their service. Nothing probes a credential, and saving opens no provider, microphone or history.
  - **App.** Settings › Voice gains the Live service group (kit `LiveServiceSettings`), and the pre-Start disclosure sheet offers the one-time pick when several services are usable or the saved default is unavailable.

- e8ea534: The icon map gains `backspace`, lucide's `Delete` (the backspace-key glyph). The voice stories draw Discard draft with it; the control's accessible name is unchanged.
- edca990: New GitHub components: `GitHubPullRequest`, `GitHubIssue`, `GitHubThread`, `GitHubComment`, `GitHubReview`, `GitHubCommitRow`, `GitHubMergeEvent`, `GitHubResultList`, `GitHubDetailSection`, `GitHubStateChip`, `GitHubRef`, `GitHubIdentity`, `GitHubParticipants` and `GitHubWriteNotice`. They take props and callbacks only and never fetch or build a URL. A direct `GitHub ↗` link renders only in its slot, only for an `https://github.com` URL, and opens in a new tab with no opener and no referrer. An avatar loads only from the page's own origin. Absent checks and unknown review states read "— None reported" and "— Not reported", never as passing.

  New `UntrustedText`, for text written outside Brain. It renders a safe markdown subset: no HTML, no images and no autolinks, with bidi isolated per run. An `https:` link is a button that opens a full-address interstitial naming the link's registrable domain, and only the interstitial's Open action navigates. Other links stay text, with the reason they won't open. The kit now depends on `tldts` for the public-suffix list behind the registrable domain.

  `Icon` gains `pr-open`, `pr-merged`, `pr-closed`, `issue-open`, `issue-closed`, `not-planned`, `draft`, `commit`, `changes-requested` and `review-pending`. `Overlay` gains `describedBy`.

- 43d73cb: The kit gains the markup editor's parts and the shell it shares with the mask editor (#3983). `ImageEditorFrame` is the fullscreen dark image-editor shell (header with title, context line and close control; stage; error line; toolbar slot), and the mask editor now renders inside it with no visible change. `MarkupEditor` composes it with `MarkupCanvas`, `MarkupToolbar` and `MarkupNoteField`: Pen, Arrow, Ellipse, Text note and Pan; red, yellow and cyan; three widths; undo, redo and clear; pinch, wheel, keyboard and Fit zoom from 1× to 8×. Marks are stored in image coordinates and `exportMarkupPng` rasterises them alone on transparency at the source's displayed size. "Send markup" needs a committed mark, dismissing with marks asks first, and an encoded layer over `MARKUP_MAX_BYTES` (52,428,800 bytes) keeps the editor open with its size. `MarkupResultCard` and `MarkupFallback` state the result. `IconName` gains `pen`, `arrow`, `ellipse`, `text`, `undo`, `redo`, `erase`, `zoom-in`, `zoom-out` and `fit`. The `request_image_markup` tool and its route are #3975.
- 969a020: A GitHub comment's approval card now says who would post the comment and whether it goes on an issue or a pull request, when the host can verify each:

  - **Who posts it:** the account the host's GitHub tools credential posts as. The host looks it up for that same credential and never shows one credential's account for another.
  - **Where it goes:** the target's kind, read from GitHub for the card's own repository and number. This lookup asks the turn's data routing first, as a read does.
  - **When the host cannot verify a fact:** the card shows "The host's GitHub account" and `owner/repo #number`, with no kind and no link. It never shows `@ghost` or a guessed kind, and the approval works as before.

  These facts are only shown on the card. The approved content, the check that the approval was not edited, the tool's result and what the model sees are unchanged.

  - **Wire and server SDK:** `tool_approval_request` and `PermissionRequest` gain the optional `display` field (`ApprovalDisplay`).
  - **Kit:** `GitHubComment` in `preview` accepts no `author`, shows its whole draft and keeps the "Brain's draft · not posted" caption. `GitHubRef` accepts `kind: null`.

- e886ec4: Add `CapacityGauge`, `VolumeCard` and `VolumeGroup` for the Storage pane's volumes (#4542). `CapacityGauge` draws one capacity scope as a used → reserved → available track against total, with Low and Very low threshold ticks at the positions its `thresholds` prop gives. It is a `meter` valued in bytes, with "{available} available of {total}" as its value text, and an unknown or inconsistent capacity draws a text mark instead of a bar. `VolumeCard` adds the name, a status chip (OK, Low, Very low, Not measured, each a word, and the last three a glyph), the available figure, Trend and Runway, the stale, scope-changed and unidentified notes, and the stores list on demand. `VolumeGroup` makes the cards one `radiogroup` with a roving tab stop, arrow-key selection and an `auto-fit, minmax(260px, 1fr)` grid. The pure geometry (`capacitySegments`, `tickLayout` and helpers) is exported too.
- e886ec4: New storage history components (#4543).

  - **`HistoryChart`** draws available space over time for one volume as hand-rolled SVG: Low and Very low bands with `△`/`▲` labels, gaps as hatched breaks labelled "no observation · not zero" (never drawn as zero), the current bucket as a hollow provisional point, a `now` rule and value, and one dashed line per qualified scenario window, with no cone between them. With no qualified window the caption says why. A scope change is a solid rule with the earlier volume drawn mute and never joined. Numbered event markers take a generic `{ at, n, tone, label }` and merge into one box only when they would collide. From 600px the scenario labels sit in a right gutter; below that the caption repeats each line's dash with its copy. The SVG is one `role="img"` with a summary name, and `View as table` discloses the equivalent table, which is the screen-reader path.
  - **`EventList`** is the numbered legend matching the chart's markers.
  - **`Sparkline`** is a small gap-preserving line with an end value label, or a mute `?` when nothing was measured.
  - **`projectionReasonText`** returns the approved "no projection ·" copy for each history evidence reason.

  All take data and formatters as props; none fetches or uses a wire type.

- e886ec4: The storage map shows ownership by tint, edge and label instead of hatching (#4544). Brain tiles have a solid edge, App an inner dotted edge, Operator a dashed edge and the "N smaller" aggregate a neutral outline. Every tile draws its edge at any size: a tile too thin for the 2px edge draws the same pattern at 1px, and renders at exactly its computed box. Labelled tiles start with the owner's letter (`A · Packs`) at any width; the legend decodes the letters. A 2px gutter of map background separates neighbouring tiles, and the 62 × 40 label and 44 × 44 target rules are measured on the drawn tile. `StorageMap` gains optional `highlightedId`, `onHighlight` and `muted`; `StorageMapItem` is unchanged.

  New presentational pieces for the breakdown: `StorageMapLegend` (owner chips with an edge sample, plus `? n stores · size unknown · not drawn`), `StorageConsumerList` (a sortable table with `aria-sort`), `StorageConsumerRow` (one button per row, `›` drills and `⋯` inspects, with a dashed `?` row for an unknown size), `StorageFilterRow` (checkbox and inspect as sibling cells, with Git facet, link evidence and an eligibility word), `StorageSelectionBar`, `StorageBreadcrumb` and `StorageSummaryRow` ("What this app added", taking the sparkline as a node). `storageUnknownReason` maps a store's reason to its short copy.

  Settings › Storage's map description now names the new edges.

- e886ec4: New `ToolRow` and `ToolList` for storage maintenance. A row shows what the tool does, its last run as a glyph, word and time (never run, waiting, running, cancelling, done, partly done, refused, cancelled, outcome unknown, or not available on this host), the measured change as `Available +1.8 GB · unattributed`, and a quiet Run, Try again or Cancel button beside the `maintain` effect chip. A missing before or after reads `Change not measured · {reason}`, never `unknown → unknown`. The headroom meter draws available space with a marker at the pack estimate and hatches any shortfall (`▲ Short by …`). Run stays enabled when short, because the server's refusal decides. Without an estimate or a comparable observation, the row shows a `?` in words and draws no bar. Running shows an indeterminate stripe with `Working…`, and no count. The row stacks below 720px of its own width. The list adds the section heading, one footnote pointing to Find large files, and a polite live region. New types: `ToolRowProps`, `ToolListProps`, `ToolRunState`, `ToolChange`, `ToolNotMeasuredReason`, `ToolOutcomeCounts`, `ToolHeadroom` and `ToolHeadroomFigure`.
- 2a0a73d: `StorageConsumerRow` takes `action: "none"` for a row with nothing to open, such as a folder's own metadata: it renders as plain text, with no button and no glyph, in the same columns as an interactive row. `onActivate` is optional for it.
- 2a0a73d: `ToolRow` takes `actionDisabled`, which holds its action button in place, inert, while the caller has another request in flight, so a focused Run or Cancel keeps focus instead of disappearing.
- ee281ee: The kit gains the chat policy disc and panel (D59, #5094). `PolicyDisc` draws a chat's policy state as a disc for the top-left of the transcript: each state has its own glyph, a count badge (capped at `99+`) prints inputs waiting for review, a lock pip marks Strict, recording pulses (static under reduced motion) and an unknown state has a dashed edge. Hover or focus expands "Chat policy" rightward, and the accessible name carries the full state. `ChatPolicyPanel` is the panel it opens: a bottom sheet below 480px, a popover anchored to the disc from 480px, with a header and ordered slots for the consumer's content. `ChatProfileGroup` is the This chat profile group and Limits disclosure, now shared by `ModelPicker` and the panel. `DiscButton` gains optional `amber` tone, `start` anchor, badge, pip, ring, expanded/controls and buttonRef props; existing discs are unchanged.
- ee281ee: `ChatPolicyPanel` takes an optional `returnFocus`, read when the panel closes: return the element to focus, or `null` to leave focus to the consumer, as when a "Show in chat" action moves focus into the transcript. Without it, focus returns to the disc as before.
- 79c3b05: Kit components give a consumer explicit handles for moving focus into them (#5266), instead of the consumer reaching for the kit's own `.bk-*` classes and `[data-bk-*]` attributes. New optional props: `StatusIndicator` `triggerRef` (the trigger button while one is rendered, null while the slot is empty), `Button` `buttonRef`, `StartCard` `startRef` (the Start button) and `VoiceField` `controlsRef` (the element holding `controls`). `TurnErrorCard` marks its actions row with `data-kit-turn-error-actions`, one child element per action in order. ui-react's draft indicator, Start card, live conversation field and chat page use them; focus moves exactly as before.
- e816951: The composer's paperclip now says what its menu offers. The kit `Composer` gains an optional `attachLabel` prop for the attach trigger's accessible name, which defaults to "Attach — photo, camera, files". A pointer sees the same name as a tooltip after 400ms of hover, or at once on keyboard focus. Escape or opening the menu dismisses it, and touch screens never show it. When live conversation is available, the app names it in the trigger ("Attach — live conversation, photo, camera, files") and in the phone attach sheet's subtitle.
- b4b9204: Add a shared hit-area utility, `.bk-hit`, and `Button`'s `reach` prop: under a touch pointer a control's target reaches 44px past its paint, while the paint keeps its kit size. Settings and Storage controls that were drawn taller to reach 44px now use it.
- d824fc8: Collapsed sections now follow their job instead of one unstyled summary. The kit adds two public components. `Tray` is a bounded panel whose 44px header carries its counts, and whose body stays mounted while closed. `ItemCard` is a repeated editable record whose title, error count and separate `⋯` actions menu (Move, Remove) stay visible while it is collapsed. Both share `Disclosure`'s uncontrolled, seeded and controlled modes; `Disclosure` itself is unchanged apart from naming its open body with `aria-controls`. In the app, module list items are item cards that start collapsed. A refused Save opens every item holding an error and focuses the first invalid field, and Add, Remove and a reload move focus predictably. Storage's observation history and critical notifications are always-visible sections. The recordings tray, graph maintenance groups and graph topics are trays. Raw evidence (migration source values, a run's raw trace, background voice tasks) says what it hides and how much, and the optional voice review is an inline notice with its action. The crash screen keeps its native details and now says how many lines they hold.
- f3490fb: The composer's draft status is now a compact indicator beside Attach, replacing the line under the field (#3155). It shows success only once the host acknowledges this exact text with every attached file. Otherwise it shows that the draft is saving, waiting for an upload, offline, unconfirmed, failed or refused. Its tooltip and details carry the facts, with Compare drafts, Open other version, Open Storage, or Check again, which reads the draft once and never saves it. After a reload, a file that was still uploading is named in a dismissible notice instead of coming back as a chip. `BrainUiConnection.drafts` gains `checkSave(draftId)`.

  The kit `Composer` gains an optional `status` slot beside the attach trigger. It is a 44px box that keeps the field's height.

- fb999b8: `Composer` can host the hold-to-talk `MicButton` (#3727). The new optional `micControl` prop places a caller-drawn mic in the mic slot. The field grows from 46px to 54px to fit the 44px target, and on a multi-line draft attach, the mic and Send sit on the last line. While `micControl` is set, `mic`, `onMic` and `micLabel` are ignored. Without it, the composer is unchanged.
- a12515e: Sends are durable outgoing snapshots on a host that keeps them (#3155). On a host that advertises `composerFiles` and `sessionDraftLimits.maxOutgoingSnapshots`, Send writes the message as a snapshot in the same save that clears the composer. A message whose files are still uploading is held and sends once, when they are stored. Held, returned and unconfirmed messages appear as bubbles in the transcript, each with its own status and actions: Cancel, Edit, Delete…, Check, Send again, and Send for a hold restored after a reload, which never sends by itself. A chat holding ten of them refuses another Send and sends nothing. Your text stays in the composer, with a notice and a Show button, and Cancel and the other actions keep working. The notice clears once a slot is free. When another tab or device frees it, the client finds out by re-reading that chat's drafts every 15 s while the notice shows and the tab is visible, and at once on focus, reconnect and hello. `BrainUiConnection.drafts` gains `resendSnapshot` and `sendPaused`.

  `StatusIndicator` gains an optional `announce` prop. `false` renders no live region, so a consumer that announces the change itself isn't spoken twice.

- 8752570: Choose the dictation service in Settings › Voice (#3709). The new Voice pane, between Models and Accounts, lists every dictation service the host registered and saves the brain-wide choice the moment one is picked, with **Clean up as I speak** (on by default) for services that support it. It shows a single service without a choice, says when dictation isn't set up, marks a saved service the host no longer has as unavailable, reverts a failed save with **Try again**, reloads a choice changed on another device, and is read-only for non-owners. Opening or saving Settings never opens the microphone, requests a session or calls a provider.

  The mic is named for the service the next take goes to ("Dictate · Deepgram"). The first take to a service on a device shows where its audio goes, with **Cancel** and **Start dictation**, before any session request or microphone access; the acknowledgement is stored on the device. A take is bound to the service it disclosed: a default saved meanwhile applies to the next take, and a session for any other service is refused. With nowhere to send audio, the sheet says so and offers **Open Settings**, without falling back to another service. The listening sheet reads "To <service>".

  Saved recordings are confirmed for the effective service when it can transcribe them; otherwise the tray offers an unsaved choice among the services that can. The upload names the confirmed service. `RecordingStore.transcribe` accepts that provider id as an optional fifth argument; a retry refused for naming another service keeps the recording and says why. The kit `Composer` adds `micTip` to show the mic's name as its pointer tooltip, and `micUnavailable`, which draws the mic disabled (`aria-disabled`) with the reason as its description and tooltip; the composer uses it when the host registers no dictation service.

- 74008ea: Rendered diagrams in chat and file views now sit in one frame like other content blocks: the title and compact Open diagram and Share diagram icon buttons share a header row, replacing the separate row with a large Open diagram button. The authored 320px layout still fits a 320px column, print shows the same paper drawing without the frame or actions, and shared output is unchanged. The kit's `IconName` gains `enlarge`.
- 015fdae: `IconButton` takes an opt-in `reach`, as `Button` does: a reaching small button keeps its 28px paint under a coarse pointer and its target reaches 44px past it. A chat timeline step's safety mark uses it, so a step with a mark is no longer 16px taller than its neighbours and the mark no longer reserves 44px at the end of the row.
- 185f04c: Stabilize tainted-destination network approval cards, add scoped network approvals (`once`, `origin`, `session`), report truthful approval expiry attribution, and ship dedicated network approval UI components (#4966, #1763, #3595, #4967):

  - **Protocol & SDK (`@schlessera/brain-ui-sdk`)**:
    - Add optional `approvalUpdates`, `networkApprovalScopes`, and `networkGrants` capability flags in `client_hello` / `server_hello`.
    - Add optional `revision`, `origin`, and `network` (`NetworkApprovalOffer`: `transport`, `scheme`, `host`, `port`, `scopes`, `managedReference`, `suspendedGrant`, `classes`) on `tool_approval_request`; optional `revision` and `networkScope` on `tool_approval` / `tool_denial`; optional `expiryCause`, `networkScope`, and `grantedByGrant` on `tool_resolution`; and the `network_grants` server frame (`NetworkApprovalScope`, `NetworkApprovalOffer`, `NetworkGrantView`, `SessionNetworkGrantsResponse`, `ServerNetworkGrants`, `ToolResolutionExpiryCause`).
    - Export `NetworkCardController` on `@schlessera/brain-ui-sdk/server`.
  - **Host & HTTP (`@schlessera/brain-ui-server`)**:
    - Keep `toolName: "Network"` taint cards open across further occurrences of already-shown classes and healthy `recordingPending` writes, update in place with a new `revision` and arming window on new taint classes, reject stale/arming replies, and withdraw orphaned connections with `operation_cancelled`.
    - Distinguish `timeout` and `cancelled` (`host_stopped`, `safety_changed`, `turn_ended`, `operation_cancelled`, `grant_storage_failed`, `cancelled`) from explicit user `denied` on `tool_resolution`, Activity spans, and roadblocks.
    - Enforce `once` (single connection, excluded from `contactedHosts`), `origin`, and `session` grants (suspended on new taint class, never bypassing `network.deny`, voice restrictions, or managed GitHub acquisition `once`-only isolation).
    - Mount `GET /api/sessions/:id/network-grants` and `DELETE /api/sessions/:id/network-grants/:grantId`, and record `network_grant` and `network_grant_revoked` governance events (plus optional `egress_connection.approvalScope`).
  - **UI Kit & React (`@schlessera/brain-ui-kit`, `@schlessera/brain-ui-react`)**:
    - Add presentational `NetworkApprovalCard` and `ApprovalStack` components and Storybook stories in `@schlessera/brain-ui-kit`.
    - Wire in-place revision updates, arming-window protection, sending-before-resolution state, origin grouping, standing grant revocation bar, and truthful expiry receipts in `@schlessera/brain-ui-react`.

- ab48787: `SpokenTurn` gains an optional `details` prop (#3728). A spoken turn with details renders one visually hidden "Details" stop that shows as a pill on keyboard focus or a 300ms hover, and opens the existing transcript details dialog from Enter, Space, Shift+F10, the ContextMenu key, a right-click or a 500ms touch long-press, with focus returning on close. A right-click with text selected inside the turn keeps the native menu, and no evidence glyph renders. `TranscriptQualifiers` gains `trigger?: "glyphs" | "reveal"`; the default `"glyphs"` is unchanged. The new `SpokenTurnDetails` type is exported.
- b5598e2: The kit adds `StatusIndicator`, a compact status control for work the user cannot see, such as a draft saving or a deletion the host has not confirmed. A 20px glyph sits in a native 44px button. Each of its eight states (`active`, `queued`, `success`, `attention`, `unknown`, `failed`, `refused`, `idle`) has its own glyph and colour, and only `active` animates; with reduced motion it stays still. Hovering or focusing it shows a one-sentence summary. Clicking, tapping, Enter or Space opens details with each operation's facts and the actions the app supplies. Opening details never runs an action. With several operations it shows the most serious state and a count. The app supplies every state, so `unknown` is never shown as success. Existing components, including `StatusDot`, are unchanged.
- 344d2dd: New voice surface components (#3692) for the unified dictation and live-conversation experience. One mic and one field, with one colour language: amber for you and your mic, teal for brain and its voice, grey when nothing is heard, and red only for End and failures.

  - `VoiceField`: three shapes. `compact` holds a fixed height while dictating, `tall` is the live panel, and `card` is for Start and notices.
  - `VoiceText` and `VoiceMeter`: the words and the level meter.
  - `VoiceStateLabel`: an icon and one word for each state.
  - `VoiceControlButton`: the raised round controls.
  - `MicButton`: the hold ring, the hint and a "Talk live…" action for keyboard and screen readers.
  - `VoiceNotice`: a short card for prompts and failures.
  - `StartCard`: the disclosure, Service row, persona list, recovery notices and Start button.
  - Spoken-turn marks for the chat: `SpokenTurn`, `SpokenMark`, `UncertainWord`, `UnplayedText`, `CutOffTag`, `VoiceToolChip` and `ConversationEndDivider`.
  - `VOICE_SKINS` and the `--bk-voice-*` tokens.
  - Icon keys: `speaker`, `mic-off` and `interrupt`.

  All of these are presentational only: plain props and callbacks, with no dictation or conversation client code. Nothing in the app uses them yet; the ui-react wiring follows in later releases.

### Patch Changes

- cc10821: Android back now closes an open panel instead of leaving the app. The phone destination drawers (Sessions, Files, Settings), the Settings and Files panes from 900px, and the dictation field each take a close request (Escape, the back gesture) through one shared `CloseWatcher` helper, close once and return focus to their opener. Where `CloseWatcher` is missing, Escape still closes them. A modal opened over a panel still closes first. A dictation take that is finishing, or a panel that cannot be dismissed, ignores the request. Escape in the share menu or the passkey rename field inside a panel now closes only that menu or field.
- e66cf4c: End the loading ghost's handoff when its fade ends, not 600ms after the data arrives, so a late first frame no longer removes the ghost from partial opacity. Where no fade runs (reduced motion, `animation: none`) the handoff still ends after 600ms.
- 4a8c43f: Live conversation opens on the Start card (#3698) instead of the pre-Start disclosure sheet.

  - **Card.** The kit `StartCard` names the service Start would open, lists the full former disclosure behind "What's shared", and holds the Service row and the persona list. Change appears only when two or more services are usable, applies to this conversation only and is never saved; an unavailable saved service needs an explicit Choose. Picking a persona also saves it as the default.
  - **Recovery.** A persona with no voice on the service names the default voice; a saved voice the service no longer offers blocks Start until "Use the default voice this time"; instructions over the service's byte cap block Start; an unusable persona file offers "Use Standard this time". The one-time choices go into the Start's `personaRef` and are not saved.
  - **Client.** `choosePersona(ref | null)` records the persona this entry's Start sends, and `personaChoice` is in the client state. A refused first Start lets the card pick a service or persona again.
  - **Kit.** The Service row's key and Change/Choose link no longer break mid-word at 320px.

- 8fd742d: Interactive `FilterRow` pills now reach a 44px touch target by default. Under `any-pointer: coarse` each pill with an `onClick` carries `.bk-hit`, keeps its 20.5px paint height and paints at least 44px wide, and the strip clips only horizontally so the vertical reach is not cut off. Under a fine pointer, and for decorative pills, nothing changes. `FilterRowProps` is unchanged. A caller that puts a reaching control within 11.75px above or below a reaching row should widen its coarse-pointer row gap.

  The file viewer's Preview/Raw pills no longer draw a 44px box, and the Actions dismissal reasons use the kit pill (29.5px) and reach 44px on touch instead of drawing a 44px pill. Their names, pressed state and keyboard behaviour are unchanged.

- d226c76: A dispatched (untrusted) Escape keydown closes an open panel again. A synthetic keydown raises no platform close request, so it never reached the panel's close watcher, and the panel stayed open. A real Escape and Android back still arrive through the watcher, once.
- 252de7d: Internal: removes the retired draft save line and seven helpers that only tests called (#4679). None was exported from a package entry, and no rendered output changes.
- 252de7d: The kit's stylesheet no longer declares `--bk-orbit-glow`, which no component read (#4699). Custom properties are not part of the integration contract; a host stylesheet that referenced this one should drop it. A test now reports any declared token that nothing reads.
- 252de7d: `StatusIndicator` and `TranscriptQualifiers` share one hover-hint trigger (#4727). `TranscriptQualifiers` now follows the indicator's rearm rule: after its details close with the pointer still over the trigger, the tooltip waits until the pointer leaves and returns instead of reappearing at once. The two tooltip classes keep their names and share one rule body. No prop, export or class name changes.
- 252de7d: Internal: kit components read a tone's colour from `accent` at the use site, or through one internal helper for value tones, instead of a private per-component table (#4728). Rendered colours are unchanged for every tone a component accepts. A tone that is no accent at all still reads as the component's fallback colour; a component whose tone type is a subset of the accents (`QuoteCard`, `ContactCard`, `Toggle`, `EmptyState`, `InlineToast`, `AttachmentRow`, `SuggestionChips`, `Label`, `DataTable`) now draws any other accent it is given in that accent's colour, where it drew its fallback before.
- 252de7d: Internal: `PendingFollowUps` and `SessionStrip` share one hook for their sheet's focus and caret restore and their roving focus across redraws (#4729). Neither strip's props, markup or behaviour changes.
- 252de7d: Every displayed file size follows the kit's one rule (`markupBytesLabel`): bytes below 1,024 as `B`, rounded KB, and MB with one decimal or none when whole (#4735, #4773). Strings that change, old → new:

  - File viewer, file panel and binary preview: KB with one decimal and MB with two (`2.0 KB` → `2 KB`, `1.50 MB` → `1.5 MB`, `3.00 MB` → `3 MB`).
  - Share messages and share limit texts, track and file chips, the share card, track upload errors, sent-attachment rows and their read progress, and the draft indicator's "Not stored" fact: KB with one decimal (`1.5 KB` → `2 KB`, `Text · 1.8 KB` → `Text · 2 KB`, `read stopped at 1.0 KB` → `read stopped at 1 KB`, `crew-roster.xlsx, 4.1 KB` → `crew-roster.xlsx, 4 KB`, `640.0 KB` → `640 KB`), and whole MB without a decimal (`25.0 MB` → `25 MB`).
  - Image share hints, hygiene media sizes and the image mask card: whole MB without a decimal (`3.0 MB` → `3 MB`).
  - Draft save sizes: `1000 bytes` → `1000 B`.
  - The recordings tray, the local recording sheet (`… free for audio`), the local capture screen, the connection gate's locked recordings and the passkey sign-out loss list, which printed megabytes whatever the size: a small total now reads in KB or B (`0.0 MB` → `4 KB`), and whole MB without a decimal (`12.0 MB` → `12 MB`).
  - The kit's `EffectPreview` "Show all … lines" size: KB with one decimal (`1.5 KB` → `2 KB`), and MB for a large input.

  The passkey sign-out dialog now asks again exactly when the size it displays grows, instead of comparing sizes rounded to 0.1 MB. The storage tab, the stats page, the decimal-megabyte limit labels and the Apify limits table keep their own scales.

- 252de7d: Internal: the composer returns focus to the mic, the live notice's OK and the capture notice's Dismiss by data attributes instead of by their accessible names or text (#4828). The kit's own composer mic now carries `data-composer-mic`, as the caller-supplied mic's slot already did, the hold-to-talk mic button carries `data-voice-mic`, and voice notice actions carry `data-voice-action`. Accessible names, labels and focus behaviour are unchanged.
- 39475cd: `StatusIndicator` and `TranscriptQualifiers` show their tooltip on the first hover after details close with the pointer away from the trigger, by Escape or the close button (#4935). Hover still waits for the pointer to leave and return when details close under a resting pointer.
- 39475cd: `Label` and a `DataTable` cell given `dim`, which neither tone type includes, draw their fallback colour again (`neutral` ink and primary ink) instead of dim ink (#4947), as they did before #4728.
- b65bcd1: Fix UI reliability and touch-target regressions, and extend oxlint React rules to `ui-kit`:

  - Guard safety review outcomes and future-rule preparation per scope in `ChatPolicyControl` / `ReviewRow` so a settling review from a prior chat cannot overwrite the active chat's outcomes (#5142).
  - Await `MediaRecorder`'s final `dataavailable`/`stop` before sending Deepgram `Finalize`/`CloseStream`, and settle `drainAndStop()` promptly on mid-drain WebSocket close (#5143).
  - Await `storage.put` for `sent: true` and learned `turnId` before transmitting answers in `answer-delivery`, with cancellation/epoch/disposal guards and proportionate fall-through on storage write failure (#5144).
  - Enable oxlint's React ruleset on `packages/ui-kit/**` and fix all 9 `react/immutability` violations in `packages/ui-kit/src/` (#5156).
  - Move `.bk-ask-group` 44 px touch-target rules from `packages/ui-kit/src/theme.css` to `packages/ui-kit/src/tokens.css` so `ui-react` preserves 44 px grouped ask targets (#5159).

- f1c1db9: React render and effect fixes (#5265):

  - **StatusIndicator** keeps a portal target for its tooltip and details from the trigger's first mount. Before, the target was read off the trigger's ref during render, so details left open while the trigger was hidden and shown again (an `<Activity>` boundary) lost their dialog until something else re-rendered.
  - **A tool step's safety mark** no longer takes its held verdict from a render React discards. Before, a render that never committed (an interrupted transition) could replace the last complete read, and a refresh's first page then showed that discarded step's inputs.
  - **The tracker-seen observer** follows the transcript element without a render of its own. Before, a mounting transcript cost the chat page a second render.
  - **Live ages:** the Activity queue's lease labels tick each minute and the storage history table's ages each second while it is open; before, both stayed at the time of the last unrelated render. The page and app error screens record the time of failure once, not on every redraw.

- d2afb0a: The kit's source keeps its component rules apart from its design tokens (#5266): `src/tokens.css` now holds the token values and the theme switch, and the new `src/components.css` holds every global `.bk-*` rule, the shared `breathe` keyframe, the reduced-motion policy and the interaction states. The published output is unchanged in effect: the `tokens.css` export is the two joined, tokens first, and `styles.css` and `theme.css` resolve to the same rules in the same cascade order. The one rule that moves is the `:root` block of `--bk-z-*` stacking tokens, which now sits with the other tokens ahead of the component rules; those properties are declared nowhere else, so nothing computes differently.
- aaba641: `StatusIndicator` and `TranscriptQualifiers` take their trigger's colour scheme as the trigger attaches, and again as a tooltip or details are asked for, and keep it in state instead of reading it off the trigger's ref during render (#5481). Open status details whose trigger is hidden and shown again, inside a `[data-theme]` scope that differs from the page's, now keep the trigger's scheme instead of falling back to the page's. A trigger in the page's own scheme still mounts in one render, and its tooltip and details still inherit the page's scheme. A theme changed after the trigger mounted, on the trigger's own scope or on the page around a scope that pins one, is honoured by the next tooltip or details.
- b6c330a: The composer has one mic for both voice modes (#3693). Tap it to dictate, as before. Hold it for 0.6 s and the ring fills, then the live-conversation Start sheet opens, with a light haptic where the device supports one. Releasing earlier is a tap, and moving off the mic cancels the hold. Nothing is captured during a hold: no microphone, voice-service connection or history read starts until you pick dictation or press Start. On a keyboard, Enter or Space on the mic dictates and Shift+Enter opens Start; screen readers get a "Talk live…" action. Where live conversation isn't set up, the ring still fills and a notice explains instead.

  The attach menu no longer has a "Live conversation" row, and the paperclip's name is back to "Attach — photo, camera, files". The offline "Record on this device" mic has no hold.

  In `@schlessera/brain-ui-kit`, a `Composer` whose `micControl` comes and goes now updates its field's margin cleanly. Before, removing `micControl` left the textarea without a bottom margin, and React warned about mixing `margin` and `marginBottom`. The field draws the same pixels as before.

- b16352f: `DispositionBar` fills its container and wraps Later and Dismiss as a pair. When the commit, Later and Dismiss do not fit on one line, the commit takes the first row and Later and Dismiss share the second at equal width. Before, Dismiss sat alone on a second row at every phone width. On a wide container all three stay on one row, with the commit taking the remaining width.
- 65bb1e4: Apply mechanical formatting to workspace source files.
- 51d0f6d: A not-posted GitHub draft now shows its whole body (#4197). `GitHubPullRequest` in `preview` cut a draft longer than 20,000 characters and said "Truncated · the rest is on GitHub", though a draft is not on GitHub yet and the host posts up to 65,536 characters. A draft keeps its 8-line clamp, whose expand control names the whole length. Read bodies keep their 20,000-character bound and their "Truncated" note. The W1 issue approval (`GitHubIssue` with `posting: { status: "preview" }`) already showed the whole body, and a unit test and a long-draft story now hold it to that.
- b16352f: `HygieneBlocker`'s "Open configuration ›" and "Start again" now sit together in one start-aligned row at their own width, and `HygieneEnd`'s "Show snoozed" is content-sized and centred. Before, both stretched across the column with their labels centred.
- 9c7eb25: The tall `VoiceField` holds its body under enlarged text (#3773). It is still 136px at 1× text; when doubled text and a body need more room, it grows to fit, upward, with its controls pinned to its bottom edge, so no control paints below the field. The tall label wraps instead of ellipsising its meta. Live draft words (`VoiceText` with `text` or `partial`) keep their newest two whole lines at any text size, and a message (`VoiceText` with `children` alone: the refusal line, a notice) is never clamped in the tall field. To keep a rich draft clamped, pass its plain words as `text` alongside `children`.
- b16352f: `TextButton` now draws its own type: 12.5px Plus Jakarta Sans, or 10.5px JetBrains Mono for the `meta` tone. Its stylesheet read two custom properties that were never declared, `--bk-font-body` and `--bk-font-mono`, so every text action inherited its parent's font instead, usually 16px body text. A new unit test fails whenever the kit reads a `--bk-*` property it does not declare.
- d6a3688: Removed: the `export` keyword from 478 module-level names that no other file imported and no entry point reaches. Names that were also unused in their own file were deleted. No entry point's exports changed.
- 09a79f6: Voice surface review fixes (#3746):

  - **Live cards.** The tall `VoiceField`'s meter now fills the whole card in every mode: the level bars, the thinking/working sweep, the muted line and the reconnecting hatch. A top fade across the label row keeps the state label readable.
  - **Dictation.** While a state label shows (D3–D5), the compact field anchors the label to the top and the words to the bottom, over a fade that blends the meter into the field behind the words.
  - **Text backgrounds.** Text in the field no longer has a solid background of its own. It reads through the fades and a soft halo in the field's colour.
  - **Start card.** "What's shared ›" sits closer under Start, with its 44px target kept.

- Updated dependencies [df1e105]
- Updated dependencies [65bb1e4]
  - @schlessera/brain-render-template@0.45.0

## 0.44.0

### Minor Changes

- d99f399: Add generated diagram paint tokens, accessible type and contrast checks, and optional authored narrow layouts; align shared dark and print cluster paint with the approved design.
- 7c63003: Show compact accessible live transcript qualifiers with original source, playback and restoration evidence; keep host instructions in keyboard-accessible technical details, preserve active reading focus through new arrivals, and link exact requests and results.
- caae12d: Add the complete Storage Settings pane: separate capacity observations, owned-store maps and equivalent lists, large-file inspection, owner maintenance, fresh attachment removal review, durable per-file outcomes and retained Undo. Preserve root/account boundaries, Settings navigation, current-file versions and explicit unknown evidence.
- 0c68c2b: Reveal outgoing Discovery links with original-root hop distances, bounded response-based counts, accessible loading and recovery, reset controls, and reduced-motion-aware placement. Add action description and loading props to the UI kit.
- 8fc9663: BREAKING: retain recognized and generated live dialogue with its chat across reopening; draft Discard no longer erases archived discussion. Add negotiated bounded history paging with original source provenance and operational recovery, without native replay or automatic expiry.

  Preserve explicitly unsaved recognition/reply tails in observed order after real storage failure, and separate contextual correlated capture from bounded task/review caches.

  Separate saved and unsaved recognition groups, bound projection work per session, distinguish pending-write pressure from storage errors, and keep both contextual and reviewed-only archival capture independent of rolling review budgets.

  Integrate canonical reading/focus and stale-session recovery, qualify unsaved rows accessibly, preserve surviving source anchors during paging, and clear volatile evidence across principal replacement.

  Drain task-persistence failures against the exact failed epoch, reject missing-chat reads without inventing legacy history, and qualify unclosed voice history separately from incomplete backend position witnesses.

  Keep ordinary typed chats free of invented legacy-voice warnings, preserve true backend suffix offsets when voice starts mid-turn, and distinguish healthy active epochs from unclosed history after restart.

  Order same-conversation close/open transitions through device takeover and pending-open replacement, preserve owner-local observation drains, and avoid false interruption from other exact healthy live identities without hiding real failures.

  Preserve complete coverage for simultaneous healthy voice entries in one chat, fence and retire pending writer identities, and keep adopted sibling scopes aligned without masking no-close or restart gaps.

  Keep already admitted provisional voice scopes healthy when adoption precedes acknowledgement, without relaxing new-start admission or identity fences.

  Keep arbitrary remote close/storage diagnostic message text out of conversation state and UI; use fixed local reason/cause copy while preserving scoped storage recovery and continuous capture across review-cache rollover.

- 498a601: Let the owner read a private managed-worktree finding's details from its hygiene review card. The review read says per request whether this caller may read them, and `GET /api/hygiene/review/details/:itemId` returns the recorded owner, repository, revision, starting commit and changed paths to the owner principal only; every delegated agent and ambient principal is refused, and the replicated card stays opaque. `HygieneCard` gains a `details` slot, and the full card shows an inline Private details disclosure that fetches on opening and keeps the details in memory only.
- 5f5178c: `HygieneCard` accepts optional caller copy: `stateText` replaces the wording of any state, including the fixed outcome, and `busyLabel` replaces the applying label, as inert text; omitting them keeps every file default. The hygiene review uses them for a managed-worktree finding, so its card describes the removal or the check instead of a file edit: a finding with no repair offers "Check again" and says a worktree verified clean and unused may be reclaimed automatically, a confirmed removal reads "Worktree removed", another cleared finding reads "No longer needs review", and an uncertain reply reads "The outcome wasn't confirmed. Check again."
- 046b6ae: Expose authoritative optional journal configuration coverage and its compact accessible disclosure badge. Keep changes ahead of complete, filterable coverage inventories, separate missing retained versions and ignored paths, and preserve inspection state on same-turn refreshes without changing counts, retention or authority.
- d2b4cf9: Keep Submit visible for custom Other answers, refuse blank text, and submit the
  current draft through the existing answer path. Add optional controlled Other
  text props to the kit card so switching choices preserves the custom draft.

### Patch Changes

- 210b35c: Keep destination pane shadows and opening effects inside the content region, leaving the phone navigation and safe-area strip unshaded in Sessions, Settings and Files.
- cd54454: Route Mermaid fences and source files through the bundled content renderer. Share exports and browser printing use opaque white print tokens, with vector labels in static exports. Preserve existing light and dark screen rendering and legacy sharing entry points.
- 932d2b3: Keep focused query fields, filter and suggestion chips, tightly padded controls and edge rows visible inside rounded or clipped containers in both themes.
- f6f5c71: Hide remaining printed keyboard hints on touch-only surfaces while preserving tap controls and keyboard bindings.
- Updated dependencies [8476426]
  - @schlessera/brain-render-template@0.44.0

## 0.43.1

### Patch Changes

- @schlessera/brain-render-template@0.43.1

## 0.43.0

### Patch Changes

- @schlessera/brain-render-template@0.43.0

## 0.42.1

### Patch Changes

- @schlessera/brain-render-template@0.42.1

## 0.42.0

### Minor Changes

- 857ab01: Enforce per-turn tool-call, wall-time, observed changed-path and write caps through the existing worker lifecycle and shared journal observations. Interactive turns freeze for a finite, once-per-dimension Continue or Stop decision; the free-space floor and true voice remain Stop-only. Retain scoped decisions, interruption/recovery receipts and truthful observation coverage in the existing turn disclosure and expose actual limits in This chat. Independent host deadlines and resource/storage limits remain binding.
- f5433b3: Add validated hosted policy proposals with explicit exact-base approval, retained same-request receipts and read-only policy settings. Voice and autonomous tools and worker policy-write restrictions remain unchanged.
- 52cbd1d: Add authenticated per-chat governed or strict preferences in the model picker's This chat section. Successful saves affect the next interactive turn, preserve the policy lower bound, and bind first-turn choices through the existing draft identity. Show voice facts read-only and unavailable limits as unknown.

### Patch Changes

- @schlessera/brain-render-template@0.42.0

## 0.41.0

### Minor Changes

- 45326b1: Show follow-ups that are still waiting for the agent, and keep them through a reload. A message sent while a session is busy no longer appears in the chat until the agent takes it: it waits as a `pending` pill in the right half of the row above the composer, and its full text opens on hover, keyboard focus or a tap. Three or more show the oldest pill and a `+N pending` summary that opens a read-only `Pending follow-ups` sheet. When the agent takes one, its pill goes and the message appears in the chat once, where it entered the conversation; a dropped one leaves with its reason. The host reports each session's queue in a new `session_queue` frame (`server_hello.capabilities.followUpQueue`, sent only to clients that declare the same flag in `client_hello`) after a reconnect, after `session_resume` and on every change, so a reloaded or second client rebuilds the same stack. The kit adds `PendingFollowUps` and `followUpLabel`, and `ListRow` gains `describedBy` for pills.
- 07f5a26: Record on the device without a server voice session. `startLocalCapture` opens the microphone and records with MediaRecorder (`audio/webm;codecs=opus`, else `audio/mp4`), handing each chunk to a sink with its start and end in milliseconds; `stop(reason)` resolves once the final chunk was handed over and the microphone released. It makes no network request. `detectLocalCaptureSupport` reports whether the page can: a supported container, a Blob write to IndexedDB and a secure context, without touching the microphone.

  A root created with `localCapture: { sink }` offers it in the composer: with the host unreachable, the mic becomes "Record on this device", and a tap records into the sink. A recording stays one when the host comes back, and a dictation never turns into one. A refused microphone and a browser that cannot record on the device each get their own copy, and the latter shows no mic. Without the option nothing changes: online and offline, the mic dictates as before. Shipped builds leave it off until recordings are stored durably.

  The kit `Composer` gains `mic` (off hides the microphone) and `micLabel` (its accessible name when the capture is not dictation).

- ca68cbc: Add the local recording sheet, recording tray and editable transcript review; commit accepted text to the device-local draft before deleting its audio.
- b0815ec: **Breaking (pre-1.0, ruled on #1053):** narrow the public surfaces that were public only because a public declaration reached them, and move the names whose classification was uncertain.

  - `@schlessera/brain-ui-server`: `WsHost` keeps its configuration fields, `registry` and `close()`. Its connection, client-set, catalog, turn, activity, inbox, draft, label and classification members are `@internal`, as are the matching `WsHostOptions` fields. `SessionCatalog` and `createSessionCatalog` move to `@schlessera/brain-ui-server/internal`; a custom session catalog is no longer supported, so build the host with `createApp`.
  - `@schlessera/brain-ui-react`: `useChatStore`, `useFileStore`, `useShareStore`, `useUIStore` and `useVoiceStore` are typed as `ShellStoreHook<View>` over the new `ChatShellState`, `FileShellState`, `ShareShellState`, `UIShellState` and `VoiceShellState`, which hold the fields a shell reads and calls. The selector form and the `getState()`/`subscribe()` statics remain; `setState` is no longer typed. `activeChat`, `anyStreaming` and `hasPendingShare` take the views. `ShareIntakeState` is no longer exported, the full store state types leave the public surface, and `BrainUiRoot.stores` is `@internal`.
  - Moved to `/internal`, with no compatibility promise: `collectStats` and `CollectStatsOptions` (`@schlessera/brain/internal`); `MAX_ROUTE_BYTES` (the new `@schlessera/brain-geo/internal`); `applyExportLinkPolicy` and `protectExportLinkDestinations` (`@schlessera/brain-render-template/internal`); `TOKENS`, `LIGHT_TOKENS`, `canvas` and `TokenName` (`@schlessera/brain-ui-kit/internal`); the SDK's bridge-tool handlers (`handleAskUser`, `handleAskUserForm`, `handleAskUserList`, `handleAskUserRank`, `handleGetCurrentLocation`, `handleQueryActivity`, `handleRequestImageMask`, `handleShowBlock`, with `ImageMaskHandlerOptions` and `LocationHandlerOptions`), `wrapCommand` and `execWrapperSpawnOptions` (`@schlessera/brain-ui-sdk/internal`); `describeRetry`, `canonicalModelId` and `resolveThinkingLevel`, from every SDK entry (`/internal` and `/internal/client`); `createToolRendererRegistry`, `pruneStoredShares`, `ShareTargetError`, `isShareTargetRequest` and `handleShareTargetRequest` (`@schlessera/brain-ui-sdk/internal/client`). `registerShareTarget` and `readShareLaunchParams` stay on `/share-target`.
  - Kept and documented: `repoRelativePathSchema` (module config schemas), `MEASURED_RUNTIME` and `runScrape`.

  The migration list is in `docs/decisions/public-export-boundary.md`.

- 9ef25ef: Loading is ghost text. `Placeholder`'s `loading` variant, `StreamingAnswer`,
  `ActionCard`, `QueueItemRow`, `SearchResultCard` and `FileRow` no longer draw
  breathing skeleton bars: they draw blurred text in the replaced content's type
  role and length, with the kit spectrum sweeping through it, and cross-fade to
  the real content over 600ms when that item's data lands. The frame, icons and
  dot slots are final from the first frame, so the layout does not move.

  New: `Placeholder` takes `ghost` (the blocks it stands in for, each
  `{ length, role, size? }`), `seed`, and `arrived` with the real content as
  children; `lines` stays as the neutral fallback, and `barHeight` is ignored.
  `QueueItemRow` and `SearchResultCard` take `index` to stagger the sweep down a
  list, and `SearchResultCard` takes `snippetLength` to size its snippet ghost.
  `StreamingAnswer` ghosts behind the answer until its first token (`bars` and
  `lines` now describe that ghost, and the answer holds that height while it
  streams); the first chunk fades in over the same 600ms, and later characters
  settle in from 0.2 opacity as they stream. Ghost glyphs are seeded per
  component instance, so re-ranking a list never regenerates them. New `--bk-ghost-*` tokens in both themes; reduced motion shows the
  ghost as plain blurred text, with no sweep or spectrum, and makes the handoff
  instant; print hides it.

- b68dd15: Ship the brain-kit logo. `BrandMark` renders the mark, or with `variant="lockup"` the mark beside the outlined `brain-kit` wordmark, in the theme's ink and amber tokens; below 24px it switches to the small-size master, and it is decorative unless given a `label`. The thirteen master SVGs ship in the package and resolve as `@schlessera/brain-ui-kit/brand/<file>`; the new React-free `@schlessera/brain-ui-kit/brand` entry lists them in `BRAND_MASTERS`.
- b68dd15: Ship a favicon and install-icon set for hosts. `@schlessera/brain-ui-kit/brand/` now also carries `favicon.ico` (16, 32 and 48px), an opaque 180px `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`, a maskable `icon-maskable-512.png` all rendered from the logo's master SVGs, and a 1200x630 `social-card.png` for link previews. The `@schlessera/brain-ui-kit/brand` entry lists them in `BRAND_RASTERS` and exports what a host declares: `WEB_APP_MANIFEST_ICONS` for a web app manifest's `icons`, `WEB_APP_COLORS` for its `theme_color` and `background_color`, and `HTML_ICON_LINKS` for the page head.
- dcdda5d: The app shows the brain-kit logo where the lucide Brain icon stood in for it: the desktop side rail's wordmark tile, the login screen and the empty chat. `EmptyState` gains `brand`, which shows the logo on a plain tile in place of the icon. The Chat tab and command palette keep the lucide Brain navigation glyph.
- 825cd04: Breaking (pre-1.0, ruled on #343 question 1): package entry points now export only the supported API. Names that only brain-kit's own packages used moved to `/internal` entry points, which have no compatibility guarantee and need the same lockstep version: `@schlessera/brain/internal` (path-safety, scratch, generated-region, taxonomy, context and write helpers, in addition to the existing native-handle helpers), and the new `@schlessera/brain-scrape/internal`, `@schlessera/brain-render-template/internal`, `@schlessera/brain-ui-kit/internal`, `@schlessera/brain-ui-server/internal` and `@schlessera/brain-ui-sdk/internal/client`; `@schlessera/brain-ui-sdk/internal` and `@schlessera/brain-backend-pi/internal` gain entries. Other incidental exports were removed: core's database, indexing, ingestion, search, archive, audit, validation, skills-discovery and config-loading functions (use `@schlessera/brain/queries` for content-index reads), the modules' ledger, scoring, routing and database helpers, pi's runtime building blocks, Claude's model-discovery helpers, ui-sdk's per-kind block schemas, tone tables, classification and web-search internals, ui-server's route, cron, staging and keyterm helpers, ui-react's URL helpers and default-root singletons, and the link-policy duplicates on the ui-kit root (use `@schlessera/brain-ui-kit/links`). Every removed or moved name, with its migration path, is listed in `docs/decisions/public-export-boundary.md`. The supported surface includes every type reachable through a public signature; from 1.0, breaking it needs a major version.
- 618064d: Show durable decisions and a read-only Queue in the existing Actions destination (#684).

  - `@schlessera/brain-ui-kit` adds `EffectPreview` (the exact tool, path and full input of a stored effect, with a 12-line reveal gate and a raw-text fallback for a malformed effect) and `DispositionBar` (commit, Later and Dismiss with 44px floors and a `Recording…` state), an optional `ActionCard.footLink`, and an optional `Button.ariaLabel`.
  - `@schlessera/brain-ui-react` subscribes to the durable Actions and Queue views when the host advertises them, and renders open decisions in the `needs you` lens after live approvals, grouped by thread in priority order, with notices after them and snoozed items under `Later`. FYIs are filed under `done › Notes`. Nothing changes on a tap until the server confirms it; refusals reconcile from a fresh snapshot and nothing is resent automatically.
  - The Actions badge now counts live approvals plus open, non-FYI durable decisions. Run notices keep their own count in the list and no longer badge.
  - A pruned run's detail now reads "Trace pruned · this run's rollup is kept."

- 2529d28: `SideRail` gains optional rail acts and an operable All commands button (D52 §1). `acts` draws Search, Add a note and Daily briefing under the destinations as a vertical `Acts` toolbar with its own roving tab stop, printing each act's effect or cost and any unavailable reason at rest; the collapsed rail draws only effect-free acts. `onOpenPalette` replaces the passive ⌘K cap with an `All commands` button (`aria-keyshortcuts="Meta+K"`). The rail's middle now scrolls between a pinned wordmark and footer, and every new target is at least 44×44 under a coarse pointer. Callers that omit both props render as before. New export: `RailAct`.
- f21c430: The kit gains `DiscButton` and `DiscRow`, the overlay disc: a 32px paint in a 44px button with `ink` or `mute` rest ink and an optional label that expands leftward on hover and keyboard focus, instantly under reduced motion. `SuggestionItem` gains optional `cost`, printed as a gold effect chip, and `disabled` with `why`, printed at rest; a disabled chip stays focusable and ignores clicks, taps, Enter and Space. Interactive chips are at least 44px tall under a coarse pointer. Icons gain `latest`. The Chat page's New chat and scroll discs now use `DiscButton`: New chat is ink at rest and opens to its label, and the scroll disc is named `Scroll to latest` with a 44px target.
- 2808074: Add the working-session strip and the shared row above the composer (D52). `ComposerRow` lays out two hard halves with an 8px gutter and disappears when both are empty. `SessionStrip` fills the left half: one or two 44px pills, or the most urgent pill and a summary that opens a focus-trapped `Working` sheet listing every session, and a single 44px summary while the keyboard is up. It prints each tracker state's word, tone and icon and is one roving tab stop. `ListRow` gains `density="pill"`, which draws two lines in a half under 240px and one line otherwise, plus `name`, `tabStop` and `onFocus`. The icon map gains eight session-state keys, and `describeWorkingSession` exports the state vocabulary for other surfaces.
- 0c156cb: Add touch and pen header swipe dismissal to sheet-shaped Overlay surfaces, with bounded feedback, cancellation and reduced-motion support. OverlayCloseReason gains the additive "swipe" reason. Dictation treats swipe as Stop and keeps words for review.
- 7e398dc: Use the shared Overlay for app sheets, dialogs, fullscreen tools and panels. Escape dismisses only the topmost surface, modal focus stays inside and returns on dismissal, and destination panels keep the phone bar and rail operable. Palette and More actions run after closing. Expose the overlay surface ref and destination heading for app navigation adapters.

  CommandPalette no longer carries dialog semantics (`role="dialog"` and `aria-modal`); wrap it in Overlay to supply modal semantics and focus management. This standalone-consumer behavior change ships in a pre-1.0 minor.

  Credential and created-handoff focus destinations use deferred focus getters, preserving their targets when the owner unmounts.

- 62c912c: Change ContactCard keyWidth to a finite-positive minimum for one capped aligned column; wrap complete fact keys and long values without truncation.
- d2436b8: Continue a conversation on another backend (#61). The locked model picker, a session row's overflow and the ⌘K palette open a review sheet that drafts a handoff summary with the source's own model (falling back to a draft from the last six messages), lets you edit it and pick references, and starts a new linked chat on the chosen backend. The source keeps its history, backend and accounting and shows a forward marker; the new chat opens with a handoff card linking back. Additive wire: `chat_message.handoff`, `handoff_prepare`/`handoff_prepare_cancel`/`handoff_status`, `handoff_draft`/`handoff_receipt`, message source `handoff` and `ChatSession.handoffFrom`. A repeated handoff key never creates a second session. `ModelPicker` gains an optional `lockedAction`.
- 1a8ba32: Present human-started hygiene reviews in Actions with finding evidence, typed repairs, exact previews, confirmed dispositions, recovery controls and review receipts. Reuse the durable inbox stream, and explicitly refresh stale findings through the server-owned replacement operation.
- d89e175: Add agent-authored inline graph blocks with bounded topology, deterministic layout, supplied edges, safe local-file links and accessible replay/static lists. GraphView can disable implicit focus connections and wrap bounded labels.
- 97021a4: Use StreamingAnswer for first-content, approval-wait and retry status while
  preserving rich transcript rendering and the composer's single Stop control.
  Show only measured elapsed time and announce only phase changes.

  Approved pre-1.0 breaking migration: StreamingAnswer no longer supplies example
  phase, target, elapsed, answer or cost. Pass those facts explicitly where known.
  The polite live region contains only the phase word. Set the new `pulse` prop
  to false for a static decision-wait dot.

- 416bda6: Compose Markdown fences through CodeBlock with exact source copy and a
  kit-token syntax theme in both themes. CodeBlock accepts highlighted
  children and a host-owned head action; wrapping preserves full commands.

  Pre-1.0 breaking change approved in #1142: CodeBlock no longer defaults to
  bash or a sample command and draws no action-less copy glyph. Consumers
  must pass lang explicitly when wanted, code or children for content, and
  an action for a real control. Native wrap=false scrolling is retained.

- 9e8dc3e: Add native IconButton and TextButton primitives with kit interaction states, accessible names, forwarded refs and data hooks, and 44px touch targets.
- 7e398dc: Add the controlled Overlay primitive with four variants, native modal focus and stacking, destination-panel inertness, and named document layer tokens. BottomSheet supports an optional close control; CommandPalette supplies group semantics inside its owning overlay.

  CommandPalette no longer carries dialog semantics (`role="dialog"` and `aria-modal`); wrap it in Overlay to supply modal semantics and focus management. This standalone-consumer behavior change ships in a pre-1.0 minor.

- 27671c2: Render Activity run subagents through AgentOrbit using recorded identities and
  needs-you/running/ended rings. Denied and cancelled agents use the neutral
  stopped state; no radius represents progress.

  Pre-1.0 migration approved in #1145: callers must pass agents with stable id
  and state. Remove orbit/angle props; the kit computes placement and accepts
  an optional state ring. Pass coreMeta explicitly. Empty/missing data draws
  no sample agents. RunState now includes stopped, also styled neutrally in
  AgentRunCard. Phone hosts pass compact; labelled pills use onOpen(id) and
  onOverflow callbacks, with a truthful count legend.

- 879352b: Render retained Activity run intervals through LaneChart on one recorded time
  axis. Only explicit approval boundaries hatch; only recorded active work has
  an open tail, and missing terminal timing is disclosed without inference.
  Preserve outcome words and complete readable timing in both themes and on phones.

  Expose LaneChart's existing HATCH_GLYPH constant from the public kit barrel so
  hosts can supply the documented waiting legend. Long lane names and legends wrap.

- 9857f6f: Render real chat and subagent tool permissions through ApprovalCard, retaining full targets, actual input/diffs and risk wording, eligibility-gated remembered grants and focus-scoped decisions. Duplicate or closed requests cannot send a second reply. ApprovalCard accepts input details, wrapped runtime headers and an optional remembered-grant action.
- 9857f6f: Render Search and agent search results with the shared search card, preserving all snippet highlights, real scores when available, warnings and root-scoped file navigation. The kit gains optional title, type, selected-state and multi-highlight segment props; existing single-highlight callers remain supported.
- 4c92b91: Render sent validated tracks through AttachmentRow with the same identity and
  known metadata live and after history replay. Preserve image thumbnails/zoom
  and composer retry/remove controls.

  AttachmentRow's approved pre-1.0 breaking migration requires `kind` and `label`.
  Pass optional duration, metadata, extract and provenance explicitly; sample
  facts are no longer defaults. `meta` also accepts a list of wrapping lines.

- b05d556: `show_block` gains a `tracker` block (#1001): issues and pull requests the agent opened, closed, reopened, merged, labeled, commented on or reviewed, as `{ kind: "tracker", events: [{ url, action, qualifier?, title }] }` with 1-20 events.

  - **ui-kit:** `TrackerPillList` draws each event as one tappable line, `action [qualifier] · number · title ↗`, under run headers that name the host and repository. Repository, number and type are derived from a GitHub-shaped `url`; any other address shows only its title, action and host. Long titles truncate instead of wrapping, a refused address draws a withheld line with no anchor, more than six events collapse to five behind `Show all N changes` (a shared image or PDF draws them all, titles in full), and the list always says the changes are as reported by the brain.
  - **ui-sdk:** the schema rejects an event carrying any key besides its four, so a payload cannot state a repository, number or type, and the handler rejects an event whose address the link policy refuses, naming its position and the reason. The `show_block` description tells the model to use `tracker` instead of listing tracker changes in prose; the per-turn brief is unchanged.
  - **ui-react:** the block renderer draws `tracker` blocks.

### Patch Changes

- 07345fa: Connection drops no longer move or reset what is on screen. The composer's hint line stays one line high (text that does not fit ends in an ellipsis), so the offline reason arriving or leaving no longer moves the field. A draft whose save is still on its way keeps the save line's place under the composer. Reconnecting in the middle of a running turn reattaches to it: the host's greeting no longer ends the stream in view, and a history replay keeps the messages already drawn (and their nodes, times and the reader's scroll position), so the answer keeps streaming into the same message. A track upload that fails in transit just before the page sees the connection go now waits and resumes with the connection instead of showing a failure.
- 341bee1: `CommandPalette`: a disabled row's reason no longer squeezes its label to an
  ellipsis. The reason stays on the label's line, right-aligned, while the label,
  its chips and the whole reason fit side by side; otherwise it drops to a line
  of its own under the label and wraps there, with the icon kept beside the
  label. Rows with a short reason look as before.
- bddc92b: Make every `CommandPalette` row a 44px touch target under a coarse pointer. The rows were 34px tall (35.7px with a chip) for every pointer, and the palette is the only pointer route to Graph, Sync and Brain statistics. A mouse keeps the 34px rows; the label stays centred on its own line, and a reason that wraps still grows the row downward.
- 2c3e5bd: The Daily briefing panel now shows the keyless `brain briefing` output from `GET /api/brain/briefing`, the selected root's existing briefing route, with loading, empty, failure and Retry states. The internal `POST /api/brain/whatsup` route is gone, and with it the repo-local script lookup at `private/whatsup.ts` and `scripts/whatsup.ts` and its forced `--gemini` flag: opening the briefing runs no script and no agent turn. Because the briefing cannot spend, the rail, palette, More sheet and welcome chip no longer print `spends` beside it.

  `SuggestionChips` now sets its chip gaps as longhands, so a chip whose reason comes and goes on a rerender no longer makes React report a conflicting `gap`/`rowGap` style.

- a9a3376: Replace the social card with the reviewed product card (#1428); `social-card.png` is now a reviewed raster master and `social-card.svg` is removed. A 2400x1260 `social-card@2x.png` of the same card ships beside it for high-DPI Open Graph use.
- 067d63c: Paper Buttons in the primary and affirm tones keep their near-black label on hover. `--bk-button-hover-fg-primary` and `--bk-button-hover-fg-affirm` now point at `--bk-on-fill` instead of `--bk-color-canvas`, so the hovered label on the amber and teal lift fills is `#231f1a` (8.64:1 and 9.10:1) instead of the paper canvas colour (1.54:1 and 1.46:1). The dark theme resolves to the same `#0c0e12` as before, and fills, borders and caller-owned `style` are unchanged. ui-react's precompiled stylesheet carries the corrected aliases.
- a95f7c2: Keep the last rail destination whole when End scrolls a short rail to it. After a touch pan that stopped without a fling, Chromium could draw End's scroll one pixel short for a frame, and with only one pixel of trailing room that cut half a pixel off the bottom of the focused row. The scrolling part of the rail now leaves two pixels below its last item.
- 6a46e7f: Fit StatTiles into responsive columns without stretching orphan tiles, and align same-row values across labels of different heights. Keep the no-props example metadata in the Odysseus world.
- ee4bcf0: Use the canonical voyage path in Receipt's default example.
- e7f0ff3: Give desktop rail destinations full 44px touch targets, including on mixed-pointer devices, and keep short rails scrollable.
- f752ff9: Restore shared Button hover colours while preserving caller-owned styles.
- 9adc62e: Move the Working and Pending follow-up sheets and the phone ModelPicker onto the kit Overlay's native modal coordination, preserving their contents and caller actions. Keep existing sheet chrome, inherit subtree themes without sheet portals, and enforce the removal of the two legacy overlay exceptions.
- fd01063: Use kit icon and text actions across Files, graph, search, image viewing and voice review. Preserve composite row interaction and keep voice review actions reachable at narrow widths.

  Draw Overlay dismissal with the native mute IconButton, retaining its accessible name and 44px target, including untitled media and dictation close slots.

- c1052e2: Move loading ghost sweeps to one compositor band per frame, with broad, smooth
  edge fades and static glyphs. Preserve the per-item 600ms arrival handoff and
  reduced-motion/print behavior; queue and search rows no longer stagger sweeps.
- 5d48d1d: Use the shared Overlay for local-work warnings, diagnostic reviews and draft comparisons, with consistent dialog geometry at 900px and shared focus and dismissal handling.

  Wait for the shared dialog's entrance transition before asserting visibility in the review stories.

- a713b14: Keep tracker pills inside narrow flex columns with the design fonts, while preserving the action, item number and open glyph and letting the qualifier yield after the title.
- 5b1cd90: Keep complete code and suggestions reachable with native horizontal scrolling when wrapping is disabled.
- ad855ce: Keep long comparison-table values, headings and notes readable inside their own cells by wrapping unbroken text.
- 374bdd6: Place map callouts from their rendered bounds so full names fit and avoid neighboring labels while geographic markers and scale remain truthful.
- 0c156cb: End uninitiated pen gestures when their contact ends outside the header, and confine swipe-control stacking to sheet headers while keeping untitled body controls hittable.
- 7b4f62a: Add a bounded data-only `show_block` supporting-files variant rendered through RelatedFiles in chat, replay and static exports. Keep file opening in the current root, omit invented scores and sample metadata, and make actionable rows at least 44px tall.
- 693cb3e: Align stacked Meter labels with the track and value, and wrap long labels within the available width. Row meters retain their label gutter.
- 3dddcc9: Omit invented activity metadata from first-run, no-results, offline and quiet EmptyState variants. Preserve explicit metadata, empty overrides and the caught-up example default.
- Updated dependencies [b0815ec]
- Updated dependencies [825cd04]
  - @schlessera/brain-render-template@0.41.0

## 0.40.0

### Minor Changes

- 0575b1b: Add `ask_user_list`, a bridge tool that asks the user to place up to 30 items on one shared scale of 2–8 options in a single card, for rating, triage and sorting. The result maps item ids to the chosen option, lists the skipped ids, and carries optional per-item notes. It ships as new `ask_user_list_request` / `ask_user_list_response` protocol frames, a kit `AskUserListCard` (inline chip grid, "set the rest to …" with undo, a Submit that states what it will send and never silently does nothing), and a transcript binding that replays the answered summary after a reload. Both backends expose it, and withhold it from turns that have no one to show a card to. `ask_user` is unchanged.
- 830127c: Keep desktop dictation in a bounded panel above the composer, with focused stop controls and an unchanged phone sheet. Add a dictating composer state that preserves the draft and prevents typing or sending until review.
- 0c0c9df: Add `ask_user_form` for conditional questions answered in one card, with shared scale and ranking controls, configurable depth/node/options limits, visible-answer validation and history replay. Keep the existing ask tools available.
- c1a1595: Render recoverable failed-turn cards with reviewed diagnostics, subscription auth instructions, and a latest-turn Retry that retains original inputs and checks delivery after reconnect.
- 3829fed: Render multi-question ask_user exchanges in one grouped card, with visible validation, preserved free-text answers, and one answered or dismissed record.
- a01c389: Add per-message reasoning effort with saved profile defaults for Claude and Pi.
  Claude defaults to Opus 5.5 at medium; each resumed turn re-reads its default,
  unsupported levels resolve downward, and retries retain the original override.
  Expose supported levels and honest requested/confirmed effort metadata. The
  existing model chip opens a model/effort picker; overrides clear on correlated
  start or queue acceptance and remain with refused drafts. Older hosts retain
  their existing send behavior.
- 35fb78d: Add ask_user_rank: one list ordered by handle drag, taps or keyboard, with explicit kept-order results, optional top-N cutoff, and answered transcript replay.
- 3f0870d: Attach validated GPX, KML and supported GeoJSON originals in chat, preserving incoming names and MIME separately from detected staged names. Keep server-derived file evidence on queued turns and replay. Draw static track blocks with complete metrics, waypoint evidence, explicit unknown and partial values, separate gaps and original references; resolve assets before PNG/PDF export. Generic share intake remains compatible.

### Patch Changes

- a4d5ef0: Restore composer focus after inline approvals and ask-user list, rank, and form submissions.
- 0506c10: Correct the README's UI-root isolation, component coverage and hit-target descriptions.
- 619ee2b: Use the Odysseus world consistently in fixture corpora, package guidance and examples.
- d934fe0: Keep ranking keyboard instructions readable when reordered actions wrap at phone width and preserve 44px touch targets for its footer actions.
- 1eaeba2: `Receipt`: a key wider than its column no longer runs into its value. The key column is sized once per receipt, to the widest key, never narrower than `keyWidth` and never wider than 90px; a key past 90px wraps inside the column and is never cut. Receipts whose keys already fit render as before.
- 4c1a424: Add an opt-in visible-destination policy for PNG/PDF exports and enable it
  server-side for all app render requests. Accepted links keep canonical
  navigation with a validated visible host or mail address; refused links and
  unavailable repo paths stay inert. Raw/full/bare HTML, SVG targets, shadow
  content and embedded documents cannot bypass it. Chrome checks final disclosure,
  and the renderer lazily loads PDF.js to check each finished PDF annotation's own
  complete destination and print legibility,
  and refuses an export that still conceals or crops a destination. CLI defaults,
  classification rules and render isolation stay unchanged. UI-kit link imports
  re-export the same pure classifier from the template's dependency-safe leaf.
- Updated dependencies [4c1a424]
  - @schlessera/brain-render-template@0.40.0

## 0.39.0

### Minor Changes

- cf94a81: `show_block` gains a `link` block (#43): one external page the reader may want to open, as `{ kind: "link", url, title?, description? }`.

  - **ui-kit:** `LinkPreviewCard` gains a link mode, switched on by a new `url` prop, with `description`, `expanded`, `onExpandedChange` and `onCopy`. The card derives the host it shows and the `href` it opens from one parse of `url`, so no caller can supply a host that disagrees with the destination. The host is the first line and is never ellipsised; an internationalised name leads with its ASCII (`xn--`) form and adds a "reads as" line. The title and description render as the brain's words, with an attribution line on every card. Nothing is fetched. The card opens the page only from its `Open ↗` anchor (new tab, no opener, no referrer), and the full address sits behind a disclosure. A refused address draws a "Link withheld" card with no anchor. Without `url` the card is unchanged. The policy is `classifyLink`, exported from `@schlessera/brain-ui-kit` and from the new React-free `@schlessera/brain-ui-kit/links` entry.
  - **ui-sdk:** the `show_block` handler rejects a `link` block whose address `classifyLink` refuses (relative, not `http(s)`, carrying credentials, containing invisible or bidi characters, mixing scripts in one hostname label, or longer than 2,048 characters), naming the reason. ui-sdk now depends on `@schlessera/brain-ui-kit` for that function.
  - **ui-react:** the block renderer draws `link` blocks and copies the exact address to the clipboard from the card's Copy control.

- b1805ee: A markdown link in prose shows where it goes (#551, D49). Every link `BrainMarkdown` draws, apart from repo file and directory links, is classified by `classifyLink` on every surface: answers, share blocks, `ask_user`, the briefing and the file viewer, autolinks included. An accepted link keeps its text and shows the ASCII host beside it, `your bank (account-check.example)`, with `rel="noopener noreferrer nofollow"` and `referrerpolicy="no-referrer"`. A refused link is inert text followed by `[link withheld — <reason>]`. A `mailto:` link stays live with its address shown, and its query parameters (`subject`, `body`, `cc`, `bcc`) are dropped from the href. While an answer streams, a link that has not closed yet is held back, so no raw address or half-typed autolink is ever drawn.

  `@schlessera/brain-ui-kit/links` gains `classifyMailto`, a check beside `classifyLink` for the one scheme prose keeps live. `classifyLink` is unchanged, and the `link` block still refuses `mailto:`.

- b8c355d: `show_block` gains a `map` block: 1 to 30 named places, drawn on real geography with a numbered list under them that always carries every place (#44). The model supplies places and, when a source states them, coordinates. The surface decides everything the drawing needs: one map, a pair of maps for two groups too far apart for one, or only the list, with a line that says why. The payload has no span, zoom, box, tone or numbering field.

  - **ui-sdk**: `MAP_BLOCK_SCHEMA` joins the block union, and the tool's description and brief name it. `planPlaces` (from `/client`) is the pure plan behind the drawing: rows in payload order, the mode, each frame's geometry box, and whether names fit on the map. A place with no coordinates, at `0, 0` or past ±85° is listed with the reason and never pinned.
  - **ui-kit**: new `PlaceMap` and `PlaceList` blocks. `MapView` gains additive props: `pinMode="number"` (numbered badges, lettered clusters such as `A·5`), `onClusters`, `letterFrom`, `coordChip`, `describe` (an accessible name, with the list as its description), `framed`, and `MapPin.n`. `mapViewBounds` exports the box the view draws. Existing `MapView` output is unchanged.
  - **ui-react**: `BlockCard` draws the `map` block. It fetches each frame's geometry through the existing `/geo/coastline` route and cache. When geometry is empty or unavailable, the frame becomes a one-line note and the list still carries every place. A shared answer draws the list and asks for no geometry. `BlockCard` takes an optional `isStatic` prop for renders nothing will update.

### Patch Changes

- c1ac8c9: `BarList` labels wrap instead of being cut off with an ellipsis (#174). A bar list row is the record, so a long document type or agent name is now shown in full: it breaks at spaces and hyphens, and mid-word only when a single word cannot fit. The bar and the figure stay on the label's first line, and continuation lines fill the label column alone. Rows are about 4px taller than before, including single-line ones. No prop changes.

## 0.38.0

### Minor Changes

- 94fd8c9: Each meaning an answer block carried in ink colour alone now also draws a non-colour cue, derived from the tone the payload already carries, so it survives a grayscale print and a reader who cannot tell the hues apart. A judged value in `ComparisonTable`, `StatTiles`, `DataTable`, `Receipt`, `ContactCard` and the `TrendChart` delta draws its tone's glyph from the kit's icon vocabulary (red a triangle, gold a circle, amber a hand, purple a question mark; teal, blue, neutral, ink and dim draw none). `TimelineList` draws an event kind's glyph in place of the dot, `ScheduleList` leads a title with the claim on you, `StepList`'s current step wears a 2px ring, and a company or project `ContactCard` leads its role line with the kind word. No payload field, prop, token or icon key is added. `show_block`'s `bars` description now says a bar's tone is the class of work, not a judgement.
- fe0041f: A shared answer (PNG or PDF) now draws its answer blocks, in a new print theme, where before it contained only the message's markdown. `@schlessera/brain-ui-kit` adds `PRINT_TOKENS`, `printThemeCss()` and a `[data-theme="print"]` block in its stylesheet: a white ground, no washes, and borders that carry the structure. `@schlessera/brain-ui-react` renders each `show_block` block and each classified block to static HTML in the print theme, in the order the answer shows them. A message with no block shares exactly as before.

## 0.37.0

### Minor Changes

- fa09aaa: Land fills for a mainland view: an open coastline is closed against the viewport on the land side.

  `prepareLand` used to keep only the rings that closed on their own, so an island came back filled and a mainland shore came back as a bare stroke that does not say which side is water. It now closes an open shore against the requested bbox using OSM's land-on-the-left winding: a counterclockwise walk from where the shore leaves the box to where the next shore comes in. That gets a peninsula and a bay right without deciding between them, and two shores bounding the same land — an island wider than the view, an isthmus — come out as the one ring they bound rather than as two overlapping claims.

  Two things come with it. `stitch` now joins ways from both ends rather than only forward, which is what makes a shore that Overpass returned out of order one chain instead of two half-chains that close against nothing. And `prepareLand` takes an optional `onLand` witness — the road network from the same response — and drops the closure rather than drawing it when the fill turns out not to contain the roads.

  New from `@schlessera/brain-ui-sdk/server`: `closeAgainstViewport`, `signedArea`, `stitch`, and the `LandOptions` type. `CoastlineResult`'s shape is unchanged; its `land` key now carries mainland rings where it was empty before. The strait fixture in `@schlessera/brain-ui-kit` is regenerated with its three land rings.

### Patch Changes

- 206a2a9: The composer's field grows with the text it displays, wrapped lines included,
  up to its five-row cap, and shrinks back when the draft does. It used to grow
  only on explicit newlines, so a paragraph typed into a phone-width field
  scrolled inside one visible line. Sizing is `field-sizing: content` on a
  controlled value with text in it — no ref, no measuring, no layout effect, so a
  keystroke still costs one render — with the newline count kept on `rows` as the
  floor a browser without `field-sizing` falls back to. `maxRows` now also caps
  soft-wrapped growth, at that many whole lines or the design's 96px ceiling,
  whichever is smaller — the same heights the previous constant cap produced.
- da1c504: Doc comments now cite `docs/decisions/` instead of the removed `.plan/` tree. No
  runtime change.
- 3015302: `QuoteCard`: a quote or note with no break opportunity in it — a URL, most
  often — now wraps inside the card instead of laying out at its full width and
  scrolling the whole transcript sideways on a phone. The quote and note slots
  take the kit's existing `overflow-wrap: anywhere`; the source row was already
  ellipsised. No prop changes and the `quote` block payload is unchanged.

## 0.36.0

### Minor Changes

- 2c9e5d3: MapView: a subtle land fill, and a projection that no longer stretches.

  **Land.** A coastline stroke says where the edge is and not which side of it is
  water, which is the first thing a reader needs. `MapView` gains a `land` prop —
  separate from `paths`, because a route is a line somebody travelled and land is
  the ground it was travelled over — drawn as one `<path>` with `fill-rule:
evenodd` so a lagoon inside an island comes out as a hole. `--bk-map-land` is 6%
  white; 3.5% was tried first and was genuinely invisible.

  Islands only, and that is a measured decision rather than a limitation accepted
  by default. An island's coastline stitches head-to-tail into a closed loop and
  is land beyond argument; a mainland shore has to be closed against the viewport,
  which D25 measured getting three of five locations wrong. Verified before
  building that OSM's land-on-the-left winding holds — 486 of 486 closed rings
  counter-clockwise — so the mainland case is now a contained second step rather
  than a research problem.

  `@schlessera/brain-ui-sdk/server` gains `closedRings` and `prepareLand`. Ring
  simplification splits at the two most distant vertices so the loop cannot be
  opened, and land is built from RAW ways: clipping and simplifying both move
  endpoints, and a way whose endpoint moved no longer meets its neighbour.

  **The projection.** It mapped longitude across the full width and latitude
  across the full height independently, so a degree of each stopped being the same
  distance on screen — an island got wider as the window did and the scale bar was
  only true east-west. The projection is now built for the width the card actually
  is, and the bbox is expanded on its short axis until one pixel is the same
  distance both ways. Expanded, never cropped: a wider card shows more ground at
  the same scale rather than the same ground stretched.

  `spanKm` consequently means the span across the WIDTH. Applied to both axes it
  made a card captioned "18 km" draw forty, because with one scale a minimum on
  the short axis lets the long one show roughly twice it.

- 9e5469c: ui-kit wave 1b: the accessibility gate is enforced, not configured.

  `parameters.a11y.test` is now `'error'`. It was previously `'todo'`, which is
  silent in CI — and that was shown rather than assumed: a bare `<img>` with no
  `alt` added to `Callout`, rendering in six stories, passed the whole suite green
  at `'todo'` (503/503, exit 0) and failed six stories at `'error'`. Until this
  release, nothing in the kit's green CI was an accessibility claim.

  The flip found 33 failures from four axe rules. What changed in the package:

  - **`FileRow`: every operable row is a `treeitem`.** A file was an `option`,
    which no container can make valid — `treeitem` needs a `tree` parent and
    `option` needs a `listbox`, so whichever one a caller renders, half the rows
    are invalid inside it. The design's own role table says `button` / `treeitem`
    and never mentions `option`.
  - **`Toggle` gained `label` and `labelledBy`.** A `role="switch"` shipped with no
    accessible name, and a switch is the one control with no visual words to fall
    back on. Passing a handler without either now warns in development.
  - **Five components that put a handler on a bare `<div>`/`<span>` became real
    controls** — `Surface`, `LinkPreviewCard`, `AttachmentRow`, `Placeholder`'s
    retry and `StreamingAnswer`'s Stop. Role, tab stop, Enter/Space, hover and a
    focus ring at the offset their class specifies, all still gated on the handler:
    no `onClick`, no class, no role, no tab stop.
  - **`prefers-reduced-motion` is implemented.** It was absent entirely, and it is
    one media query, because there is one keyframe: redefining `breathe` under the
    media query reaches all six call sites, which write `animation` on their own
    inline style and so cannot be reached from a stylesheet any other way. The
    single stop is the rest state, so a pulsing dot settles at full opacity rather
    than reading as disabled.
  - **`--bk-focus-ring` is `var(--bk-color-ink)`** rather than a second copy of
    ink's literal, so a theme that moves ink moves the ring with it. Three
    `var(--token, #hex)` fallbacks removed.
  - **Seven `--bk-surface-hover-tint-*` tokens**, for the newly operable `Surface`.

  Contrast was measured rather than trusted. The design's floor claim is exact —
  `#8a8691` is 5.09:1 on surface — and it holds on no other ground the kit
  actually uses: over `raised` plus any of the kit's 81 translucent tints it fails
  all 81, and under an `opacity: .7` row it reaches 3.08. Nothing in the palette
  was changed; every figure is recomputed from the tokens in a test, so a token
  that moves fails a test and names what changed.

- 43d7014: ui-kit wave 4: agent views, screen chrome and the first desktop components.

  Thirteen components, taking the kit to 59. Agent and corpus views —
  `AgentRunCard`, `AgentOrbit`, `LaneChart`, `GraphView`. Screen chrome —
  `ScreenHeader`, `ScreenBody`, `Composer`, `TabBar`, `BottomSheet`,
  `MessageBubble`. Desktop, per D22 — `SideRail` and `CommandPalette`, the first
  components in the kit built for a window rather than a phone.

  Three of those are not straight ports and each is documented where it lives:

  - **`Composer` is now a real `<textarea>`.** The design draws it as a styled
    span and its own known-gaps list asks for the input; ⏎ sends, ⇧⏎ inserts a
    newline, and with no `onChange` the field is genuinely `readOnly` rather than
    a div wearing `role="textbox"`.
  - **`ScreenBody` is the kit's one addition to the design's component set.**
    Every assembled screen retypes the same `flex: 1; min-height: 0; overflow`
    container by hand, and a body missing `min-height: 0` does not scroll, it
    grows.
  - **`AgentRunCard` takes `agent`, not `name`.** The source's `data-props`
    declares `name` while its own `renderVals()` reads `p.agent`; the half that
    renders wins.

  `AgentOrbit`'s polar placement is verified numerically against hand-computed
  pixel values, the way `MapView`'s projection was. `TabBar`'s expanded hit target
  is measured rather than described, including the bar width below which its slots
  begin stealing each other's clicks.

  34 new tokens. Three runtime fallbacks that named a real brand or a real person
  were replaced with the fixture world's content; every other fallback is the
  design's verbatim, so it stays comparable against the source.

- 1d67cf1: The canvas palettes get a paper set (seventh drop, §L6).

  The graph canvas and the diagram theme are the two places an app hands a
  colour to something that does not draw with CSS, and until now both used a
  dark set on paper — legible by accident, never judged. The kit now owns those
  values as tokens, `light-dark(<paper>, <dark>)` like every other one:
  `--bk-canvas-slot-1` to `-8` (the categorical slots), `--bk-canvas-ramp-1` to
  `-5` (the distance ramp, near to far), `--bk-canvas-root` and
  `--bk-canvas-other`, the four maintenance lenses `--bk-canvas-lens-orphan`,
  `-unreachable`, `-broken`, `-stale`, and the six diagram surfaces
  `--bk-diagram-bg`, `-node`, `-cluster`, `-line`, `-cluster-border`, `-text`.
  The dark halves are the sets the app validated against its dark canvas; the
  paper halves are the design's, every mark measured at 3:1 against the paper
  canvas and pinned by `tests/canvas-palette.test.ts`. Slot order is frozen in
  both themes: the order is the CVD mechanism, so a theme may respell a slot
  and never reorder one. The ramp gives up its light end on paper, not its
  steps — five luminance steps below the 3:1 ceiling rather than a reach for
  white.

  For a consumer that has to read a token as a value — a WebGL canvas, a
  diagram library's variables — the package now exports `TOKENS`,
  `LIGHT_TOKENS`, `TokenName` and a `canvas` map of the new references. Read the
  stylesheet's declaration first and fall back to these tables where there is
  no document; a `--bk-*` token computes to the whole `light-dark()` expression,
  which a canvas `fillStyle` silently rejects, so split it on the element's
  `color-scheme` before drawing with it.

- 9d5c255: ui-kit: real coastline on the map, and three MapView bugs it made visible.

  Simplified OpenStreetMap coastline for five Mediterranean locations, plus roads
  for Troy, drawn through `MapView`'s existing `paths` prop — no tiles, no
  network at render time, no key, no new runtime dependency. **2,611 vertices,
  11.6 KB gzipped for all five**; one raster map tile is about 16 KB. The
  generation script is committed and re-runnable and is never run in CI.

  The geometry is ODbL where the rest of the repo is MIT — a rendered map is a
  Produced Work and carries no share-alike, but the JSON is a Derivative Database
  and does. `fixtures/geo/LICENSE` carries the obligation, and a test asserts
  that the npm tarball still contains zero fixture files, so the published
  package stays pure MIT.

  One new prop: `attribution`, rendered in the foot row. It is a prop rather than
  something the component infers because `MapView` cannot know where a caller's
  paths came from — a consumer drawing their own survey has nothing to credit.

  Three fixes the coastline exposed, each invisible while there was nothing to be
  wrong about:

  - **Every overlay was positioned in the wrong unit.** Pins, graticule labels
    and the scale bar sat at the projected SVG pixel on a drawing that scales to
    the card's fluid width — 30% of the box out on a 232px card. They are
    percentages now, and the SVG carries `preserveAspectRatio="none"`, which is
    what the projection already assumed: `px()` and `py()` map longitude and
    latitude across the full width and height independently.
  - **The scale bar claimed a distance the map was not drawn at** on any card
    that was not exactly `width` wide.
  - **A pin's dot was not on its coordinate.** `translate(-50%,-50%)` centred the
    whole label row on the point, putting the dot half a label away — 19% of the
    width — and displacing two pins by different amounts according to their label
    lengths, so the distance between them was wrong too.

- 79dd9cb: The fifth design drop. `CommandPalette` takes a real query input
  (`onQueryChange`, `placeholder`, combobox semantics), `cost` and `why` rows
  (a spend chip; a disabled row with its reason printed rather than omitted),
  and a list that scrolls. `Composer` is kit-owned: `state` (ready · streaming ·
  reconnecting · offline) drives placeholder, hint and the trailing control
  together, with `onStop`, a provider chip in the hint line (`provider`,
  `onProvider`), recall chips above the field (`recall`, `onRecallRemove`), an
  attach button that is a menu trigger, and the offline reason (`blockedWhy`).
  `MapView` takes `accuracyM` (the span becomes `max(spanKm, 6 × accuracy)` and
  the uncertainty is drawn as a ring at true scale, not below 14px), `note`
  (inside the card, under a hairline) and `maxWidth` (default 420). The nav
  defaults are the five destinations — Chat · Actions · Files · Graph ·
  Settings on the rail, Settings folded into More on the bar — and the
  assembled chat screen closes with `SuggestionChips` while the weekly review
  carries the `InlineToast` receipt for the last policy written.
- 84af26d: The design's answers to the open contrast and keyboard questions. The dark
  machine-meta ink and the `neutral` accent move from `#8a8691` to `#9a96a1`, the
  floor stated against the worst tint rather than the bare surface; a superseded
  `QueueItemRow` is no longer faded; the effect chip and subtitle on a solid
  `Button` sit on a white well in opaque near-black. On paper, teal, purple and
  red ink darken once more for stacked tints and every accent's dot value is the
  design's. `Home` and `End` reach the edges of every roving group (`FilterRow`,
  `TabBar`, `SideRail`, `CommandPalette`, `ChoiceOption`, `FileRow`, which also
  gains ↑↓); `MapView` clusters colliding pins into one `+N` label
  (`clusterPx`); `EmptyState`'s heading is focusable and takes `focusTitle`;
  `ListRow` names its toggle by its title; `Toggle` gains `disabled`, and a
  disabled `Button` no longer fires its handler.
- bc3a26d: Add the twenty in-chat block and conversation-lifecycle components — the shapes
  an answer can take inside a chat transcript, and the surface a model will drive
  by tool call.

  `StepList`, `MapView`, `TimelineList`, `ScheduleList`, `QuoteCard`, `CodeBlock`,
  `LinkPreviewCard`, `ContactCard`, `StatTiles`, `TrendChart`, `Disclosure` and
  `FeedbackRow`; `StreamingAnswer`, `SuggestionChips`, `AttachmentRow`,
  `InlineToast`, `ComparisonTable`, `RelatedFiles`, `DigestCard` and `EmptyState`.

  `MapView` projects real coordinates with Web Mercator and computes its scale bar
  from metres-per-pixel at the view's latitude, so the distance it claims is the
  distance it draws; `tests/mapview-projection.test.tsx` pins the arithmetic.
  `Disclosure` is the kit's one stateful component and is uncontrolled after the
  first toggle — `open` seeds it and is then ignored, which is the design's
  behaviour and is asserted rather than assumed.

  112 new design tokens, and one rename: `--bk-diff-bg-inset` is now
  `--bk-inset-well-bg`, since three components share it. `@schlessera/brain-ui-kit/styles.css`
  (or `theme.css`) remains mandatory — every colour resolves through a `--bk-*`
  custom property with no fallback.

- b5a64a1: The light theme, from the second design drop. Every colour token is now
  `light-dark(<paper>, <dark>)` and `color-scheme` selects the half; put
  `data-theme="light" | "dark" | "system"` on `<html>` or any subtree to switch.
  Dark stays the default. The kit follows the drop's other decisions: `neutral`
  is the grey accent everywhere and `ink` / `dim` are named tones for values
  (`StatTiles`, `ComparisonTable`, `Receipt` rows and `ContactCard` facts take
  `ValueTone`; untoned values keep their old rendering); text on a solid fill
  reads a new `on-fill` token, so count badges are near-black rather than white;
  `FeedbackRow` thumbs and `InlineToast`'s undo carry no border and meet the 44px
  hit-target floor. Storybook gains a theme switch and a second Vitest project
  that runs every story on paper.
- c516e43: `ui-kit` gains its first twelve components, ported from the design drop: the
  eleven primitives — `Icon`, `StatusDot`, `Chip`, `Label`, `Meter`, `Button`,
  `Toggle`, `Surface`, `Callout`, `PathRef`, `DiffBlock` — plus `Placeholder`,
  the loading / empty / error state four later components delegate to.

  This gives the package its first runtime dependency, `lucide-react`. `Icon` is
  the one component whose original behaviour was deliberately not ported: the
  source emitted `<i data-lucide>` and let Lucide replace the node outside React,
  on a timer. `Icon` now renders `lucide-react` components, so the glyph follows
  from the prop, and a test asserts all 77 semantic keys resolve to real exports.

  **Consumers MUST import `@schlessera/brain-ui-kit/styles.css`** (or `theme.css`
  into their own Tailwind v4 build). It is required, not recommended: every colour
  these components render resolves through a namespaced custom property with no
  fallback — `var(--bk-amber-ink)` — so without the stylesheet they render with no
  colour at all, as do the `breathe` keyframe, the three font families and the
  interaction states.

  The missing fallback is deliberate. With one, a consumer who forgot the
  stylesheet would render in the dark palette whatever theme they asked for, which
  is a failure that looks deliberate and ships; no colour is a failure that gets
  fixed in minutes. What the custom property buys is that a `[data-theme]` root
  re-points the whole kit with no runtime theme context. No component contains a
  colour literal; `src/tokens.ts` is the single place they are written down.

  Each accent is three tokens — `ink` for text and borders, `fill` for solid
  surfaces, `mark` for small marks — which are one colour in the dark theme and
  three on paper. That structure is what will let the design's published light
  palette land as a block of values rather than as an edit to every component.

  `Button` and `Toggle` ship the design's interaction states: hover that lifts the
  surface without changing the tone, pressed, a 2px ink `:focus-visible` ring,
  disabled, real roles, and keyboard activation. `Toggle` extends its 38x22 visual
  to a 44x44 hit target, with a test that probes the target's edges — the design
  records a real bug from getting that wrong. All of it appears only when a
  handler is passed, so a static control never pretends to be operable.

  Related: the token block is `@theme static`. Tailwind v4 prunes theme variables
  that no utility references, and these components style themselves from tokens
  rather than utility classes, so plain `@theme` shipped a stylesheet with no
  design tokens in it at all.

- 2a58a6f: ui-kit: one tab stop per group, not one per item.

  `FilterRow`, `TabBar`, `SideRail` and `ChoiceOption` each rendered
  `tabIndex={0}` on every item, so the arrow keys the design's role-and-keys table
  specifies were redundant with Tab rather than being the way you move. A screen
  carrying both nav components cost **ten tab presses before any content**; it
  costs two.

  The stop resolves last-focused → selected → **first eligible**, and the third
  clause is the finding rather than a fallback: a group with nothing selected
  whose items are all `tabIndex={-1}` is not harder to reach but unreachable, and
  an `AskUserCard` whose question nobody has answered yet is exactly that case.

  `ChoiceOption` needed a different answer, because it is one option inside its
  caller's `radiogroup` and cannot see its siblings. It takes a new `tabStop` prop
  (and `onFocus`) which `AskUserCard` computes; omitting it leaves the option a
  tab stop, which is the only safe default for a component that cannot see its own
  group.

  Also fixes a real bug: `FilterRow`'s arrow handler fired `items[n]` with an
  index into the DOM walk, which only visits items carrying a role — so a row
  mixing interactive and decorative pills filtered by the wrong one.

- c659605: `ui-kit` gains fourteen more components, ported from the design drop: the rows
  and lists — `ListRow`, `ChoiceOption`, `FileRow`, `QueueItemRow`, `FilterRow` —
  the evidence surfaces — `Receipt`, `TraceSteps`, `DataTable`, `BarList`,
  `SearchResultCard` — and the four decision surfaces, `ActionCard`,
  `AskUserCard`, `ApprovalCard` and `NotificationCard`.

  Seven of them ship the design's interaction states. Hover, pressed and focus are
  CSS rules in `theme.css` with the per-component values travelling as `--hv-*`
  custom properties, and **all of it is gated on a handler**: a row with no
  `onClick` gets no role, no tab stop, no hover and no focus ring, so a static list
  never pretends to be clickable. That is an API contract, not styling. Rows take a
  new `.bk-row` class rather than `.bk-control`, because the design draws a row's
  focus ring INSIDE the row — an outline at +2 on a full-width row is clipped by
  the first ancestor with `overflow: hidden`, which is every `Surface`.

  Keyboard activation comes with the roles: Enter and Space on every
  `role="button"`, ↑↓ inside `ChoiceOption`'s radio group, ←→ across `FilterRow`'s
  tabs with activation following focus. `FilterRow` and `AskUserCard` also render
  the `tablist` and `radiogroup` their children's roles require.

  `ActionCard`, `QueueItemRow`, `SearchResultCard` and `FileRow` delegate their
  loading, empty and error rendering to `Placeholder`, each supplying its own copy
  through overridable `stateMessage` / `stateDetail`.

  `Button` gains an optional `style` prop, merged onto its own root, and
  `ApprovalCard`'s two buttons now split their row evenly instead of overflowing
  the card. `block` means `width: 100%` _and_ `flex: none`, so two default Buttons
  in a flex row each demand the whole row and neither yields. A row of
  content-sized buttons passes `block={false}`; a row that should split evenly
  passes `style={{ flex: "1 1 0", width: "auto" }}`.

  Forty-one new tokens, all in `theme.css` — no `.tsx` in the package contains a
  colour literal. `@schlessera/brain-ui-kit/styles.css` (or `theme.css` into your
  own Tailwind v4 build) remains MANDATORY: every colour resolves through a
  `--bk-*` custom property with no fallback, so without the stylesheet the
  components render with no colour at all.

- 86a79f2: New package: `@schlessera/brain-ui-kit`, the presentational design kit.

  The design tokens and a Storybook (10.6, Vite builder, CSF Next, interaction
  tests in real Chromium). The component port follows in its own waves.

  The kit is 100% prop-driven by construction: no stores, no `fetch`, no ambient
  configuration, no browser globals. `bun run lint` grows a sixth gate,
  `scripts/check-kit-purity.ts`, that enforces it rather than leaving it to review.

- 2a58a6f: ui-kit: the four assembled screens, and four component fixes they surfaced.

  The catalog's §11 screens — morning digest, chat answer, weekly review, run
  detail — rebuilt from the kit alone. The component set held: no screen needed a
  new component, and nothing in a screen declares anything but layout.

  What assembly surfaced were defects in components that each passed their own
  stories, because a component's own stories put it in a container built for it
  and a screen does not:

  - **`ScreenBody` was crushing its children.** A flex column's children default
    to `flex-shrink: 1`, so an over-full screen squeezed every child instead of
    scrolling — and it failed as somebody else's bug: a `FilterRow` compressing to
    14px and clipping the descenders off its own labels, an `ActionCard`
    swallowing the last line of its body, a `margin-top: auto` spacer silently
    ceasing to space. `.bk-screen-body > * { flex-shrink: 0 }`.
  - **A scrolling `ScreenBody` is now a tab stop.** `overflow: auto` makes it a
    scrollable region, and this kit gates every other tab stop on a handler — so a
    read-only screen had no focusable content and stranded everything below the
    fold.
  - **A centred `Button` painted its content outside its own box** when it was
    narrower than its label plus its effect chip; `flex: none` was overriding the
    `minWidth: 0` already there.
  - **`ActionCard`'s children get their own band.** `body` and `foot` both set a
    margin and `children` had none, so a caller's button row sat flush against the
    last line of the body.

- 1d67cf1: The design's seventh drop, on the four components it ruled on.

  - `DiffBlock` gains `tinted`. Monochrome stays the default; tinted is for the one case where the diff is itself the decision. Removed rows sit on a red ground and added rows on teal, at the tint rule on the fill hue (`--bk-diff-tint-red` / `--bk-diff-tint-teal`, light halves derived), and the sign column is a mark: the tone's ink at weight 600, never an alpha. Rows are a fixed 8px sign column beside a wrapping text column, so a long line wraps with a hanging indent and a continuation can never be misread as an unsigned line. Nothing truncates and nothing scrolls sideways.
  - `ChoiceOption` gains `multiple`: the role goes radio to checkbox and the mark goes round to square, because the shape is the affordance. The arrow-key walk is scoped to a `role="group"` as well as a `radiogroup`, and the D20 gate holds (no handler, no role, no tab stop).
  - `AskUserCard` gains `multi` (checkbox options inside a `group` labelled by the question; an answered head reads "Answered · N chosen"), `answers` (every choice as its own row, meta on the first, default "you chose N · …"), and a fourth state, `dismissed`: gold border and head ("Unanswered — the turn ended"), no options, a lapsed row on a gold ground stating the fact (`lapsedNote` overrides it) with an "Ask again" button bound to `onAskAgain` — no handler, no button. New tokens `ask-border-gold`, `ask-lapsed-tint`, `ask-lapsed-border`. Nothing fades in any state.
  - `ApprovalCard` no longer splits its buttons evenly. The design ruled that an even split claims the two answers are equally likely, which the card has no business claiming: Allow takes the remaining width, Deny is content-sized with a 96 x 44 floor, the head aligns to the top, and the target wraps instead of ellipsising — the card is the record. The port's earlier defence of the 50/50 split is recorded in the component's comment as overruled. The `Default` visual baseline moves with it.

  Stories cover each of these (a tinted diff that wraps, a checkbox group and its keyboard walk, the multi and dismissed cards with and without the handler, the button floor and the wrapping target), and catalog §13 in `Question and mask` now stacks the four states, single and multi, beside the tinted diff.

- 192f004: `SideRail` takes `statusTone` (teal, amber or red) for the line under the
  wordmark, and `null` for `spendPct` or `hint` draws no spend meter and no ⌘K
  cap respectively — an app that tracks no spend or has no palette no longer
  prints a value it cannot back. `undefined` keeps the fixture defaults the
  stories render. `CommandPalette` takes `footHint` for the key legend, so an
  app that does not bind ⌘⏎ does not print it.
- d8e3103: The sixth design drop: a question is an exchange, a mask is a receipt.
  `AskUserCard` carries `state` — `pending` (options, one focus stop),
  `answered` (the chosen answer, checked and in the accent, with when; the
  alternatives are gone, not dimmed) and `typed` (the user answered in the
  composer; the card quotes what the agent took, behind a neutral border) — all
  three at full contrast, plus `otherOpen` / `otherPlaceholder` /
  `onOtherSubmit` for a real free-text field in place of the Submit row, and
  `answer` / `answerMeta`. Its heading is now the accent itself rather than the
  accent at 85%. `FileRow` binds ← / → on `treeitem` rows through `onFold`, and
  its name, `TraceSteps`' step text, `SearchResultCard`'s path, `ListRow`'s
  title and the palette's rows carry the full value as a `title` — a row that
  opens the record may ellipsise, a receipt may not: `InlineToast`'s target now
  wraps. `MapView` clamps its viewport to 110–260px so the server's geometry
  envelope is bounded; a screen that passed `height={88}` renders at 110. The
  catalog's §13 mask receipt is composed in `Decisions/Question and mask`.

### Patch Changes

- b9e2390: The map's fetch envelope is 1.5 spans across by 1.0 down (D38 §9), replacing
  the square 2.4-span bleed of which only 23% could ever be drawn. The kit's
  fixture generator and the app's live location card share the rule; all six
  geo fixtures were regenerated and the set stays under its size guard.
- 7e829a8: `ValueTone` and `InkTone` are exported from the package root. Several block
  props were already typed with `ValueTone` (`StatTile.tone`,
  `ComparisonColumn.tone`, `ReceiptRow.tone`, `ContactFact.tone`), so a consumer
  could receive the type but not name it.
- 2a58a6f: ui-kit: fix a graph that rendered as a line and a lane drawn as two runs.

  `GraphView` renders every element inside it absolutely, so its intrinsic width
  is zero and `width: 100%` in a container that sizes itself to its content
  resolved against a container waiting for the same number. Both landed on nothing
  and the graph collapsed to a 2px sliver of its own border. It now carries a
  `minWidth` floor: below it eight labelled nodes pile into an unreadable heap, so
  a narrow graph is the correct failure and an invisible one never is.

  `LaneChart` gave every segment a radius on all four corners, so a lane whose
  segments touch — one piece of work that stopped being able to continue — drew
  the solid cap and the hatched cap rounding away from each other with a notch
  between them, reading as two separate runs. Since the hatch means _waiting on
  the user_ and that distinction is the only argument the chart makes, the seam
  was working against the component. A continuation now drops its left rounding,
  reaches back under its predecessor by one corner radius, and paints behind it.

- e878d87: The Vathy geometry fixture lands: the Ithaca coordinate at 1.8 km, street
  tier, with `vathyMap` and a `VathyHasStreets` story showing the three stroke
  weights of the detail ladder on one card.
- 2a58a6f: ui-kit: visual regression, and the browser tests now run in CI at all.

  Sixteen committed baselines covering the four assembled screens, the components
  whose correctness is geometry rather than text, and two dense cards. They are
  generated and compared only inside `mcr.microsoft.com/playwright:v1.63.0-noble`,
  because browser rendering is not reproducible across environments — a
  host-generated baseline compared in the container did not merely differ, it made
  the matcher retry until the test timed out.

  The larger half is that the 536 Storybook interaction and accessibility tests
  ran nowhere but a developer's machine until now. The accessibility gate that was
  proved with a seeded violation was, from the moment it landed, enforced by
  nobody. Both projects now run in CI through the same script a developer runs
  locally, so the two cannot drift.

  No published behaviour changes; this is test infrastructure, and it ships as a
  patch so the lockstep group has a reason recorded.

- d257ee1: The `get_current_location` result is a map. The card renders the kit's
  `MapView` with the fix as its pin, widens the view when the accuracy is
  coarse, and fetches the shoreline and roads around the fix from the server's
  `/geo/coastline` route, credited to OpenStreetMap when geometry is drawn. With
  no server, an older server or an outage the map keeps its pin, graticule and
  scale bar. The API client gains `geoCoastline(bbox, { width, signal })`, and
  the kit exports the `MapLand` type beside `MapPath` and `MapPin`.
