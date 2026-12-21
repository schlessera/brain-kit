# @schlessera/brain-backend-claude

## 0.46.0

### Minor Changes

- b6fd237: Hosted chat turns can search and read the owner's Gmail through six new host tools (#4207): `brain_google_gmail_search` and `brain_google_gmail_read`, and the write tools `brain_google_gmail_modify`, `brain_google_gmail_trash`, `brain_google_gmail_draft` and `brain_google_gmail_send`, which run over Google's Gmail MCP write tools (#4213, #4214). All six are in every interactive session's fixed roster on Claude (`mcp__brain-ui__*`, always loaded) and pi, whether or not the brain's policy enables Google, and in no autonomous roster. The host decides each read under the turn's frozen governance policy's `google` block: the brain's owner account only (an owner login, or the ambient principal where the auth mode makes it the owner; never a proxy's other upstream users), Google enabled with a configured account and `gmail` listed, and data routing as the provider-policy recipient `google`; a call those checks refuse sends Google nothing. Reads come in two views. `structured` returns only host-validated ids, label ids and names, timestamps, counts, size buckets and flags and leaves the session untainted; `content` adds senders, recipients, subjects, snippets and text bodies (32,768 characters per message, 131,072 per thread), marked untrusted, and taints the session with the new governance source `google_result`, shown as "Gmail content", before it returns, withholding the result when that record fails. Every call the host decides records the new governance event `google_call` (tool, operation, view, outcome, refusal code and reason), which is never safety evidence; a Gmail write the host refuses at availability (`transport_incompatible/writes_unavailable`) records none. `google.gmail.hidden_labels` keeps a thread out of every search and makes every read of it answer `not_found`, as a missing one does. Search pages carry a host-minted cursor bound to the conversation and query; Google's page token never reaches the model. Both backends' fixed system brief gains one line naming the tools and telling the model that `curl`, WebFetch and shell commands cannot act as the user on Google, that the structured view keeps a session untainted, that a read may wait for the owner's approval, and to report `unavailable`, `policy_denied` or `approval_denied` and stop (except a `policy_denied` for `items_per_call`, which asks for a smaller call, and a `brain_busy` retry, once); a session retained earlier keeps its brief. A new internal route, `GET /api/sessions/:id/google/gmail/messages/:message/body`, serves the chat's owner the full body of a message a read in that session returned, for display only. The SDK adds the contracts, payload and result schemas, `handleGoogleTool`, `BackendBridge.google` and the `googleTools` brief option.

  Reads use the host token-file credential with the Workspace MCP client. Google's read approval requests are answered on the owner's `google` permission card, by a session grant from that card, or automatically (`ALLOW_ONCE`) for a search's own thread reads; a request none of these answers ends as `approval_denied` / `approval` without sending a choice, and no request text reaches the model. While any label is hidden, a thread, message or draft read whose approval is denied answers `not_found`, as a missing target does; a thread whose labels cannot be established (an incomplete thread or a message without label ids) is a miss; and a search page carries no result estimate.

  While a label is hidden, a hosted search applies the turn's hidden-label policy to failed per-hit thread reads and records bounded omission causes in the owner's audit, without changing what the model gets (#4553). Every `google_call` audit line of a Gmail call, its corrections included, is filed under the chat the call started in, the one its read card was shown in, whatever chat the turn is in when the line is written (#5604).

  `AUTH_MODE=proxy` has no Google owner in this release (#5604): each upstream user is its own account, so no route and no WebSocket message grants one Google authority or reaches Google. The Google tools, Settings' Google routes and disconnect refuse there; a route may answer 400 or 404 before its authority check, and none succeeds. The HTTP contract and the hosting guide say so.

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

- f9cd943: **A chat that holds Google data keeps no model or backend text outside the chat itself (#5537, #5553, #5612).** Whether a chat holds Google data is decided when the text would be kept, from its state then; a mark that cannot be read counts as one, and a handoff destination counts its source's marks before its own commit. A chat with no Google data records as any other, and the client that sent a request is still told its failure.

  - **Activity.** In a chat marked as holding Google data, and from a turn's own first Google tool call on, a subagent's transcript events, its `subagent.description` and `subagent.summary` attributes, and a subagent call's (Claude's `Agent`, pi's `subagent`) `tool_input` and `tool_output` events hold `{ withheld: "google", bytes }`. When the host marks a chat during a turn, that turn's Activity withholds model text from the mark on, even when no Google tool frame names the call that caused it. The chat's mark is read once per turn. A failed subagent call keeps the fixed reason "The subagent returned an error. Activity keeps no model text in a chat that holds Google data.", which is all a run's rollup can take from it. A run whose runtime reported a failure, and a turn whose backend's start rejects, keep the fixed reason "The runtime reported an error. Activity keeps no runtime error text in a chat that holds Google data." on the root span, in the rollup and as the lifecycle's `reason`, and an `auth_failure` event keeps only its `errorClass`; a reason the host gives itself is kept as it is. A handoff's summary run reads its source chat's mark as a turn does and keeps that fixed reason in place of the backend's failure text. The last auth failure `GET /api/status` reports keeps its `errorClass` and no `message`.
  - **Roadblocks.** A roadblock never takes text from a Google tool call's output: a failed Google call is a `tool_error` with the detail `error`. A failed subagent call in such a chat reaches the roadblock classifier only as its fixed reason, so it still counts, as a `tool_error` with the detail `error`.
  - **Host log and receipts.** The host log keeps no failure text: its "turn failed" record of a failed turn, whatever ended it, of a follow-up the backend refused and of a resume whose chat could not be loaded, and its "session resume" record, keep their code and outcome and no message. A failure to route a request to its backend keeps no text in the host log, only the failure's class on the host work receipt and only the fixed reason in Activity, and so does a live conversation's request whose chat message fails before any turn. A turn's history read for its failure replay that fails is logged with the failure's class and no text. A live conversation's work receipt, and the failed result returned to its voice provider, keep for a rejected backend start only the failure's class from the host's fixed list, or no class, and for a turn that ended on only an error frame only that the runtime reported an error.
  - **An unreadable mark** restricts the chat: the turn's Activity keeps no model text, and a Google disconnect's deletion of the chat is refused. It records the governance event `google_mark_unreadable` (`read`, `sessionId`, `errorClass`, `message`), which `GOVERNANCE_EVENT_SCHEMAS` has. The `read` value `host_log` is recorded, once per chat, when the host log cannot read the mark while deciding whether to keep a failure's text outside a turn's recorder, on a session resume or on a follow-up the backend refused once its turn ended.
  - **Handoffs.** A handoff's destination receives its source's Google note record with its link and marks, in the same write, so the note rule knows what its summary may quote. What it receives is read when the handoff starts, so a retried write after the source is deleted still carries it. Copied rows belong to no commit, and one the destination already holds becomes shared. Until a write records a destination's link and what it inherited with it, the destination counts as holding that.

- 7ec3f10: Google results a chat already holds reach a model or voice provider only under the owner's training confirmation for each Google account they came from (#5547). Each Google result marks its chat with its account at the host boundary, a subagent's included, and a handoff copies the source's marks to its destination. Before each model request a turn's relay sends (a new turn, a resume, a retry, a handoff's destination, on either backend), the host checks the turn's recipient against every account the chat's marks name: an interactive turn gets the training warning before anything is sent, and any other turn has the request refused. The refusal is audited as a `google_call` line with `tool: "google_retained_history"` and the new `cause: "retained_google_data"`, and that line names the audit writer's generation, so one written before a disconnect's purge that lands after it is refused (#5604). A turn no relay carries, and a handoff's summary run, are refused for a chat that holds Google results, since no recipient can be named for them. The check runs again at each request's dispatch and rereads every account after any warning it waited on, and the turn's model lent to pi's web search passes it too. Voice reads the marks where its history is projected, at the last step before the provider opens, and before every send, so a typed turn's or a subagent's read, or a handoff's summary, withholds the text from an unconfirmed voice provider. Google disconnect deletes every training confirmation for the disconnected account, so a reconnect warns again.

  - **The refusal waits for its audit line, within a bound** (#5612). A model request refused at its admission or at its dispatch because its chat holds Google results is answered only once the refusal's `google_call` line is recorded or its failure reported. It waits at most 30 seconds, and no longer than the request, its turn or the relay; only that wait is bounded, never the owner's warning card before it. A line still unsettled then leaves the request refused, nothing having been sent, frees its place in the inference relay, and is reported: the host logs it, and the relay's refusal event carries `recording: "unsettled"`. Nothing is awaited between the dispatch check and the send. A turn no relay carries, and the model lent to pi's web search, wait the same way and no longer than their turn or request. A refusal at the dispatch boundary keeps no wait timer once answered, and a record that had already settled is reported settled even when its request ended first. Either backend logs a refusal the relay answered before its audit line settled at WARN, once per refusal reason and turn, the relay of pi's lent web model included, naming only the reason's code and that the audit line may be missing.
  - **The refusal says why.** A Claude model request the host refused because the chat holds Google results fails `host_refused` with "The host refused this model request." followed by one reviewed sentence per refusal reason (`training_unconfirmed`, `training_declined`, `training_recipient_unknown`, `training_record_unavailable`, and the check's own `inference_admission_unavailable`). The `training_unconfirmed` sentence also says what to do when a typed conversation shows no warning: the results may come from an account no confirmation can cover, so continue in a new chat. The model lent to pi's web search is refused with "The host refused the web search's model request." followed by the same sentence, and its egress record, its relay's refusal event and pi's WARN name the check's reason code, such as `training_unconfirmed`. A turn no relay carries tells the client why in the same reviewed sentence, without the reason code.
  - **An unreadable mark keeps its cause.** A read behind a chat's Google history check that fails keeps its cause as the `google_mark_unreadable` governance event, once per chat and read while that pair is among the 4,096 most recent the host process recorded, with the `read` values `model_request` (a model request's check could not read the chat's marks and refused it), `live_history` (a live conversation could not read them) and `live_confirmation` (it could not read its voice provider's confirmation). Both live reads withhold the chat's Google text. The next request reads the marks again, and a record that fails is tried again at the chat's next failure.
  - **The extraction judge** is shown the model's own outgoing request, so a chat whose Google marks (or, on a handoff's first turn, its source's) name an account, or cannot be read, sends it nothing; the call asks instead. The check runs whatever the host's training setup, and again immediately before the request is sent. The judge stays refused in every chat that holds Google results, confirmed or not: the owner's training confirmation names the model provider of the chat's turns, never the judge. When it cannot read those marks, it keeps the cause as `google_mark_unreadable` with the `read` value `extraction_judge`, once per chat while that chat is among the most recent the host recorded.

- e2b51ac: **The relay's own stop of a stream, a refusal a managed `apiKeyHelper` rewords, and a restricted pi turn's refusals are each classified as the host's (#5612).**

  - Each relay refusal answer now also carries its identity as its `request-id` header. On a host whose managed Claude settings name an `apiKeyHelper` that fails, the installed Claude runtime rewords a relay refusal and keeps neither its words nor its identity in the text, but reports that header as the failure's request identifier; a live Claude turn binds the failure by it, so it is `host_refused` with its cause instead of the provider's.
  - A forwarded answer whose stream the relay ends itself (its byte budget, its recording or its admission) is reported as a `failed` event that names a refusal identity and its host cause. The installed Claude runtime reads only a broken connection, retries and reports a lost connection; a live Claude turn whose failure is that lost connection, after a stream the relay stopped, is `host_refused` with the stop's cause. A stream that failed upstream keeps the provider's class.
  - A restricted (autonomous) pi turn's relay keeps the same refusal evidence as a relayed pi turn's, so its refusals bind the turn's failures by identity, and a request it sends retires the identities it carries.
  - Replay keeps the host's recorded live classification: a failure a live turn kept as the provider's while its text is a relay refusal's no longer replays as the host's refusal. A turn with no record still replays the text alone.

- f75a5fe: **A relay refusal names itself, so a Claude or pi turn's failure is bound to the refusal of its own request (#5612).**

  - Each refusal message the host inference relay answers with keeps its fixed text and is now followed by ` (brain-refusal-<32 hex>)`, the refusal's opaque identity, for example `Inference network admission refused (brain-refusal-…)`. A client that matched a whole refusal message must match its fixed text as a prefix. The refusal's event carries the identity; the cause stays host-only. The installed Claude runtime repeats the message in the failure it reports, and keeps it out of the conversation it sends the provider.
  - A live Claude or pi turn's failure that repeats a refusal's identity is that refusal's `host_refused`, with its cause, even after a request answered beside it, a provider error the runtime recovered from, or later refusals for other causes. An identity the relay never answered, one already spent, or one a request the relay sent carried to the provider (its body, query or headers, as sent or once decoded) keeps the provider's classification and its authentication warning, so a provider error that repeats an identity a tool's output carried upstream is not taken for the host's refusal.
  - A failure in the relay's words that names no refusal is still bound by order: a provider error the relay forwarded keeps such a failure the provider's until one is reported, as before, whatever the relay forwards or refuses meanwhile. The relay reports a forwarded answer whose stream fails after its headers (`outcome: "failed"`), and such a failure keeps the provider's classification.
  - Live turns and replay read the relay's words the same way in both backends: any of its refusal messages, with or without the identity, or its refusal body. A replayed refusal shows the reviewed host words, never the identity.
  - pi binds by the same rule, which the relay now provides to both backends: a refusal is spent by the failure it explains, and a failure in the relay's words after a forwarded provider error keeps the provider's class.

- 6b9d026: A turn the host stopped, the owner cancelled or the host relay refused no longer reads to the model or the owner as "the user doesn't want this" or "Failed to authenticate" (#5690).

  - A model request refused because its turn had already ended is recorded `cancelled` with `turn_cancelled` and answered with the 499 `Inference request cancelled` body, never `safety_changed`. A real change of safety, authority, policy or scope during a live turn still records `safety_changed`.
  - A tool whose result is the host relay's refusal (WebFetch's own model call, say) carries `tool_result.hostRefusal`, the host's account, and its tool card shows it. It is set only when the turn's relay recorded a refusal while the call was in progress, never from the result text alone. The text the runtime received is unchanged.
  - After such a turn, or one the host's time limit ended (#6426), the chat's next turn carries one owned new-tail line, `previousTurn: …`, worded by cause: a host stop or refusal names the cause and the interrupted calls and says the owner did not refuse those calls and no credential failed; the owner's cancel says "The owner stopped the previous turn. Do not resume the interrupted calls unless asked." It is delivered once and stripped on replay by ownership; a still-pending earlier stop's note that the turn since may not have delivered rides beside it as a numbered `earlierTurn1: …` line (up to three, oldest first) under its own identity, which the owned store skips once delivered. The store `sessionPromptContext` returns gains `queueNote(key, text, id?)` for it: an acknowledgement clears only the notes its turn carried, and a note whose `id` was already delivered is not queued again.

- f825b91: A question nobody answers within two minutes now ends its turn, and the answer starts the next one (#5691). Before this, an unanswered `ask_user`, `ask_user_list`, `ask_user_rank` or `ask_user_form` held its turn's worker, slot and relay open until the hard turn limit fired, and the late answer arrived after an interrupted tool call and the runtime's `No response requested.`.

  An answer within the grace window (`ASK_GRACE_WINDOW_MS`) returns exactly as before. Past it, the ask returns the fixed `ASK_DEFERRED_PAYLOAD`, the model ends its own turn, and the turn completes normally: no timeout, no host stop. Once a question deferred, any further tool call in that turn is refused before it runs, and a batch of such calls ends the turn, on Claude and pi alike; a sibling call in the same batch still completes. The card shows "Waiting for your answer" instead of an ended question. Its Submit settles the question once, through the existing receipts, and the host sends the answer as the chat's next message, keyed by request id and question position, item or node id, never quoting the question. A reload rebuilds the answered card from that message. The card stays answerable until a later ask, the end of a later turn, a dismissal or a handoff, whose drafted summary says a question stayed behind; then it offers Send as message as before. Voice turns, other host work and subagent asks keep the blocking ask.

  Additive contract: the deferred tool result, `awaiting?: true` on the four re-sent ask request frames, `MessageSource` `"ask_answer"` (host-written only), the optional `AskOptions` on the four `BackendBridge` asks and handlers, and the new `tool-contracts` exports. The four ask tool descriptions and the sandbox note's time-limit line gained one fixed sentence each, which changes every session's tool and instruction prefix once, on upgrade.

- b52737b: A long or long-idle chat offers to continue in a new conversation before it gets expensive to resume (#5695). Beside the composer, a notice states how many tokens the chat re-reads with every message and the size a new conversation starts from, and its `Continue in a new conversation` opens the handoff review with the source profile selected. It shows once the chat's last request reaches its own first request's size + 100K tokens, and again at each doubling of that excess (+200K, +400K, …). When the provider's cache for such a chat has expired (the lifetime the provider reported, or 5 minutes), it says so on open, before the next message rebuilds it. `Not now` lasts for that chat, across reloads, until the next step. When the saved-state warning is also due, one notice shows and mentions it. Nothing is sent, archived or compacted by itself, and admission is unchanged.

  `result` and the first replacing `session_history` frame add the optional `contextSize` (`ContextSizeObservation`: `promptTokens`, `baselineTokens`, `observedAt`, `cacheLifetimeMs?`, and `ageMs?`, the observation's age on the host's clock as the frame is sent), recorded by the host after each settled turn from the turn's final main-thread request and kept out of the provider-facing conversation. The baseline is the chat's first main-thread request, whichever turn makes it. A chat that predates this release, and every Pi chat, stays unknown and shows no notice. `@schlessera/brain-ui-sdk/protocol` exports the rules and copy (`longChatStep`, `longChatIdle`, `longChatNotice`, `longChatCopy`, `approximateTokens`, `LONG_CHAT_STEP_TOKENS`, `CACHE_LIFETIME_FALLBACK_MS`), `@schlessera/brain-ui-sdk/schemas` adds `contextSizeObservationSchema`, and `BackendActivityEvent` adds `main_request_context`, which the Claude backend reports for each main-thread request. `SessionCatalog` adds optional `recordContextSize`, `readContextSize`, `markContextBaselinePending` and `contextBaselinePending`.

  `@schlessera/brain-ui-kit` adds `LongChatNotice`.

- b9931da: Skills can now use a third-party API token without its value ever entering the chat, the brain or a command (#5703). The owner stores a named secret, bound to exact `https:` origins and one header placement, on a masked card the new `request_secret` host tool shows, or through the owner-only `GET`, `PUT` and `DELETE /api/secrets[/:name]` routes. The host keeps it sealed (scrypt, then AES-256-GCM) in `BRAIN_UI_SECRETS_HOME` under `BRAIN_UI_SECRETS_KEY`; the home follows the Google home's placement rules and is masked in every worker view. The owner's interactive governed or strict turn's worker reaches it only through the per-turn secret relay named in `BRAIN_SECRET_RELAY_SOCKET`: a request with `x-brain-secret: NAME` and `x-brain-secret-origin: <origin>` goes to that bound origin with the value in the owner's chosen header, after an outward approval card that every secret-bearing request raises. Redirects are not followed, non-public destinations are refused unless `ssrf.allowRanges` allows them, and any echo of the value in the response is scrubbed, raw or encoded. The worker note and the capture tool's brief now say where credentials must not go and what to do when one is pasted. New sessions get the tool; existing sessions keep their roster. Without the home and key, secrets are unavailable with the reason and the server boots as usual.
- 4c96fe4: A shell call's tool result now names the Network approval cards its connections raised (#5710). When a Claude `Bash` or Pi `bash` call returns, successful or not, the host appends one fixed note naming each card's host and whether it is still pending, withdrawn or answered, so the agent no longer tells the owner that no approvals are pending while cards are on screen. Overlapping shell calls get a count instead of hosts. `BackendBridge` gains the optional internal `shellNetwork` member that carries it.

  A Network card for an outward host (one listed in `outward.hosts`) is now withdrawn as `operation_cancelled` when the connection that asked for it closes, as the tainted-destination card already was (#5688). Before, a worker command that exited left that card on screen until the turn ended.

- 3dff7c9: A safety admission refusal now says why (#5711). Instead of one "Safety or authority changed before admission" text for every cause, a refused tool call gets one fixed text per cause: recording still in progress (retrying is safe), recording unavailable (stop and tell the user), the turn's authority, scope or policy changed, this call's own admission state is invalid (retry as a new call), or evidence or trust changed since the call was checked. Each still says that nothing ran and names no host, path or revision. Which calls are admitted or refused is unchanged.

  `@schlessera/brain-ui-sdk/server` adds `SafetyAdmissionCause`, `SAFETY_ADMISSION_REFUSALS`, `safetyAdmissionRefusalCause`, `readAdmissionSafety`, `reportSafetyRefusal` and `AdmissionSafetySnapshot.callAdmissionValid` (additive). `STALE_SAFETY_ADMISSION` is kept as the authority-changed text; a caller that compared against it to detect any safety refusal uses `safetyAdmissionRefusalCause` instead. A safety state the host cannot read now refuses with the recording-unavailable text rather than the host's own error message. A tool id reused under another tool name refuses as an invalid call. A snapshot without its recorder detail is never told to retry. Pi's native file check that fails after the file was already written says the change stands instead of claiming nothing ran. An owner's denial whose text is exactly a host safety text reaches the agent as "The owner denied this request."

  The Claude and Pi backends report each safety refusal as a `permission_denied` activity event, so the call's Activity span reads as denied, its `approval_decision` event carries `safetyCause`, and its roadblock signature ends `permission_denied safety <cause>`. A card withdrawn for a safety cause carries `safetyCause` on its `approval_expired` Activity event and on its `safety_admission_expired` governance event, so a Network card withdrawal records its cause too. Network card withdrawals report the cause that withdrew them: evidence changed for a new taint class or revision, recording unavailable or authority changed otherwise.

  A keyless two-turn test now drives a follow-up turn's first Edit of a file the previous turn changed with `sed -i` through the real safety writer, collector and Claude permission wiring (#5689). On current main, only the native file-version guard refuses that Edit, which is correct because the file changed after the agent's last Read. No hook answers with a safety admission text, and after a fresh Read the Edit is admitted.

- 89144db: **Breaking in 0.46.0 (#6503):** a new Claude chat lists the external compute, Apify, host GitHub and Gmail with Calendar tools, and their briefs, only for the capabilities the deployment configured when the chat started. Before, every interactive chat listed all four and an unconfigured one refused each call. The UI server counts a capability as configured when `BRAIN_UI_COMPUTE_KEYS` binds a credential, `APIFY_TOKEN`, `BRAIN_UI_GITHUB_TOOLS_TOKEN` or `BRAIN_UI_GOOGLE_HOME` is set. A chat keeps the set it started with: a capability configured later reaches new chats only, and a chat started before 0.46.0 keeps all four. On a deployment with none configured a new chat's first request is about 36 KB smaller. pi is unchanged (#6511).

  `@schlessera/brain-ui-sdk/server` adds the `@experimental` `DeploymentCapability` type, `DEPLOYMENT_CAPABILITIES`, `StartTurnRequest.configuredCapabilities` (omitted: all four), an optional fifth `retainAppend` argument and `capabilities()` on the `sessionPromptContext` store.

- 4d4a992: New Claude sessions list compact `show_block`, `ask_user_form` and `ask_user_list` schemas (#6504). Each accepts exactly what the original accepts; only where the prose sits changes. A new chat's first request carries the three tools in 18,767 bytes instead of 24,320. `show_block`'s per-kind rules now ride on each kind's variant, so the model receives all of them: the runtime cuts a tool description at 2,048 characters, and the original description lost every rule from the middle of `trend` on. The form is chosen when a session is created and retained with it, so a session created before keeps its original tool bytes on resume, as do autonomous runs and the Pi backend.

  Additive: `@schlessera/brain-ui-sdk` exports `COMPACT_SHOW_BLOCK_DESCRIPTION`, `COMPACT_SHOW_BLOCK_INPUT_SCHEMA`, `COMPACT_ASK_USER_FORM_DESCRIPTION`, `COMPACT_ASK_USER_FORM_INPUT_SCHEMA`, `COMPACT_ASK_USER_LIST_DESCRIPTION` and `COMPACT_ASK_USER_LIST_INPUT_SCHEMA`; the original constants are unchanged.

- 108947d: Each interactive Claude turn now records which host facts it resent and why an acknowledgement missed (#6505). The backend reports a new `host_context_resend` activity event once per turn whose prompt was released: each fact key its host-context block carried with the UTF-8 byte size of the fact's text, never the text, and, when the facts were not acknowledged, a `missed` reason (`no_transcript`, `text_differs`, `worker_finish_failed` or `transcript_refused`). The host keeps it on the run's root span and serves it as `hostContext` on `GET /api/activity/runs/:runId` and as per-key and per-reason sums in `window.hostContext` on `GET /api/activity/stats`; it never enters provider content or the `query_activity` tool. `sessionPromptContext().prepare` also returns `resent` (`SessionPromptResent`), and `HostContextMiss` and `ActivityHostContextResend` are new protocol types.
- 295da93: A changed sandbox note is no longer resent whole (#6506). When any input to a Claude worker's sandbox note changes, the next user message's host context carries only the lines that changed: a statement that every other line of the last sandbox fact still applies, the withdrawn lines and the added or changed ones, always against the last acknowledged note. In the keyless capture a one-to-three-line change now resends 160–712 bytes instead of about 9.8 KB. The sandbox note also stops repeating the turn's hard timeout in minutes and names the `timeout` fact instead, so a budget change resends `timeout` alone.

  `prepare` on the experimental `sessionPromptContext` store takes `byLine` in its third argument, naming the keys sent as their changed lines, and `WorkerNoteFacts` gains `hardTimeoutFact`. Pi passes neither and is unchanged.

- ef5decc: Hosted Calendar can create and edit no-guest events with a fresh owner approval for each change. Connect with `brain google connect --write` to grant the enabled services their own write scopes. Calendar edits recheck the complete event after approval. Eligible journal entries support a separate approval to remove the new event or restore the edited fields. Check Google before trying again if a reply is lost (#4226).
- 65fecee: In 0.46.0, hosted chats can list calendars and events, search the primary calendar, read one event and check availability through Google Calendar. Structured results use chat-specific handles and omit third-party text. Content reads mark the chat as having received untrusted input. Google can request approval on any page. Copying 40 or more consecutive words from a Calendar result into a note requires the owner's approval. Settings shows the shared read policy and the grants that cover Calendar access. Calendar writes and responses are reserved for a later change (#4222).
- ef5decc: Hosted Calendar can invite or remove guests, delete events and answer invitations with a separate owner approval for every change. Set the invitation list through Settings and review the proposed policy change. Notifications default to none. Guests may still see the event. Check Calendar before trying again if a reply is uncertain (#4227).

### Patch Changes

- aa49350: Hosted Claude turns now share one fresh single-turn worker-host qualification probe between `ui-server` admission and Claude's default turn-runner check when canonical brain identity, turn identity, mode, worker identity helper configuration, worker limit configuration, and probe options all provably match (#4398). Matching hosted Claude turns drop from three host probes to two while keeping Claude's worker-launch probe unchanged with the worker's own `restricted`, `stateBytes`, `turnTempBytes`, and `profile` allowances, and leaving Pi unchanged. Standalone, mismatched, absent, expired, aborted, or changed-configuration turns qualify afresh, and any launch failure invalidates the handoff and records an immediate real re-probe without blindly retrying the payload.
- 97125c3: **A pi turn the host inference relay refused says so, as a Claude turn does (#5612).**

  - A pi turn whose model request the host inference relay refused, as the turn's relay observed it, now fails `host_refused`, with the status the relay refused with (or the one pi's text names) and the message Claude's refusal uses: "The host refused this model request." followed by the reviewed sentence for a refusal because the chat holds Google results, or the host cause it names. It no longer fails `unknown` with the relay's 403 text. A provider's text that carries the relay's refusal body with no observed refusal keeps the provider's handling; a replayed pi failure, which keeps only the text, still reads it as `host_refused` and names no cause.
  - `@schlessera/brain-ui-sdk/server` adds `hostRefusalMessage(reason)`, `@experimental` backend toolkit until 1.0: the message of a `host_refused` failure both backends share.

- 20504eb: **A relay's stop stays conservative while requests overlap, pi binds the relay's own stop, and replay keeps what the live turn bound (#5612).**

  - Neither installed runtime reports an identity of the attempt with a broken connection, so the relay's stop is still bound to a lost connection by order. The relay now marks its `forwarded` and `failed` events `overlapped` when another forwarded answer streamed beside them, and the shared refusal evidence makes such a failure bind nothing: while two forwarded answers stream at once, a lost connection keeps the provider's class, and each overlapping failure keeps the next failure without an identity ambiguous until one spends it, so an unrelated failure no longer clears the ambiguity a pending failure relies on.
  - A pi turn whose failure is a socket closed mid-answer (the installed pi-ai providers' words, under Bun, for a stream broken after its headers) is `host_refused` with the stop's cause when its relay stopped that stream; a stream that broke upstream keeps the provider's class.
  - Replay shows a failure the live turn bound as the host's refusal as it showed it, from the host's record of that answer: a stop the runtime reported as a lost connection or closed socket, a refusal a failing `apiKeyHelper` reworded, and a refusal whose cause its text does not keep. Claude replay reads that `apiKeyHelper` wording as an `unknown` failure rather than as answer text.
  - A failure record that exists but cannot be read, or records that cannot be read at all, no longer let replay claim the host refused from the text alone: such an answer replays as an `unknown` failure until a read succeeds.

- 1452829: **A delayed failure never meets a later lone stop, and a failure record attaches only to the answer it was written for (#5612).**

  - Once a failure of a forwarded request whose answer streamed beside another's is observed, every later failure in that turn that names no refusal keeps the provider's class. Before, each unrelated report spent one unit of that ambiguity, so a genuine upstream loss reported late could bind a later lone stop as `host_refused`. A refusal named by its identity still binds.
  - The host's record of a live turn's failure is keyed, besides the answer's position and the transcript's normalized words, to the transcript entry that ended the answer (the Claude entry's `uuid`, the pi entry's `id`), so an edit or rebranch that writes the same words at the same position as a new entry keeps no record of the old answer. A record made before this change, or for a transcript that names no entry, keeps the position and words key. The entry's identity is host-only: no frame, route or provider request carries it. A history reader records it with `setNativeMessageIdentity`, a new `@experimental` backend-toolkit export of `@schlessera/brain-ui-sdk/server`.

- 31c0633: A live Claude turn now fails `host_refused` only when the turn's own inference relay observed a refusal, as pi's turns do (#5612). A provider's text that carries the relay's refusal body or one of its fixed messages, with no refusal the relay observed, keeps the provider's handling: an authentication failure is reported, and recorded, as one. A restricted autonomous turn's relay reports its refusals the same way. A replayed failure, which keeps only the text, still reads it as `host_refused`.
- 642774f: A Claude relay refusal explains only the failure of the request it refused (#5612). A live Claude turn's failure is `host_refused` only with a refusal the turn's relay binds to that failure: a refusal observed after the newest forwarded request, spent by the one failure it explains. A later request the relay forwarded, whose provider answered in the relay's words, keeps the provider's classification and its authentication warning; so does a failure reported while a refusal and a provider's error answer were both possible, as with two requests at once.
- 35c7635: A new hosted Claude chat now gets Claude's generated title instead of the start of its first message (#5694). Relayed turns pin `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, which also switched off the runtime's automatic title helper, so the backend now asks for the title explicitly with the runtime's `generate_session_title` request, through the turn's inference relay. The request starts with a new session's first turn, sends at most the first 2,000 characters of the user's prompt, saves the result as the runtime's AI title (a later rename still wins), and never fails the turn: without it the chat keeps its first prompt as title. Resumed, autonomous and direct turns are unchanged, and the relayed turn still opens no other connection.
- ba3b423: The Claude runtime no longer adds budget reminders to the model's conversation (#5696).

  The host no longer hands the Claude runtime a USD budget (`maxBudgetUsd`), so the runtime stops adding a `USD budget: …` reminder after every prompt and tool result. The host's own mid-turn block remains the turn's USD stop, recorded as a `budget_block` event with `stage: "mid_turn"`; brain-kit's host no longer produces `stage: "sdk_backstop"`. Runtime requests that never reach the turn's stream (compaction, side queries, the title helper) are accounted after the fact, as before. The Claude backend still forwards an explicit `StartTurnRequest.maxBudgetUsd`.

  Every Claude session created from this release on, and every autonomous or handoff-preparation run, pins the runtime's `<total_tokens>` countdown off (`CLAUDE_CODE_TOTAL_TOKENS_REMINDER=off`, in the environment and the flag settings). The pin is retained with the session, so a session created earlier keeps the runtime's default and resumes with a byte-identical system prompt.

- 82956dc: The model is now told when a message was sent when that is news (#5713): on a chat's first message, on a new local date, after a gap of an hour or more, and on a delayed delivery, which keeps the original send time and says when it arrived (for example `sent: 2026-07-12 09:14 +03:00 (delivered 15:20 after a retry)`). The host stamps the time it received the message, renders it in the client's time zone or in UTC with `+00:00`, and adds it once to the new message's host context; it never enters the system prompt or an earlier message. A retry of a request stored without a send time carries none. `StartTurnRequest` gains `sendTime`, the session prompt context's `prepare` takes it as an optional third argument, and `sendTimeNews`, `formatSendTime`, `SEND_TIME_FACT`, `SEND_TIME_GAP_MS`, `TurnSendTime` and `SendTimeMark` are exported from `@schlessera/brain-ui-sdk/server`, all `@experimental`.
- 5aeca06: A chat is now told once that turn temp from its previous answer is gone (#5715). The first time a hosted turn ends with entries left in `/tmp` or `$BRAIN_WORKER_SCRATCH`, the next turn's host context carries one short fact naming how many there were and up to three of them; no later turn of that chat repeats it, a server restart included. The places the host and the agent runtime make for themselves do not count, and only names of plain characters are shown. The session prompt context gains `queueOnce` (`@experimental`) for such once-per-chat facts: delivered after the changed facts, latched when the turn carrying it is acknowledged, and never added to the delivered facts.
- b47218f: The Gmail note rule reaches only writes into the brain, a refused native write carries the rule's own words, and the system brief states the rule before the first write (#6028, #6034). A shell command the host can show is read-only (`grep`, `rg`, `cat`, `head`, `tail`, `ls`, `wc` or `find`, or the form the host's RTK rewrite gives one, joined only by pipes and lists, with no redirection, variable, command substitution, line continuation or writing option) may carry a Gmail id or mail text; any other shell command is checked, and its refusal says how far the rule reaches over the shell. Claude's `Write`, `Edit`, `MultiEdit` and `NotebookEdit` are checked unless their target lands outside the brain in a directory the worker provably shares with the host; a worker the backend launches shares none, so its native writes are checked. On Claude's native path, a later stale-admission deny of a call the backend already refused carries the first deny's reason, so a call the note rule refused reads the rule's words, never the stale-admission text; any other deny keeps its own reason. `STALE_SAFETY_ADMISSION` is now exported from `@schlessera/brain-ui-sdk/server`. The Gmail line of the system brief states the guidance every refusal ends with (shared as `GOOGLE_NOTE_GUIDANCE`), that copying 40 words or more needs the owner's note card, which only a file write tool can raise, that a Gmail web link goes only in the source line, that raw headers and Gmail metadata never enter a note, the rule's reach over the shell, and that a refusal that says "Nothing was written." and repeats these rules is final for that input.
- 43481af: A Claude turn that writes its answer and then ends on a `show_block` call shows the answer once (#6030). The Claude runtime asks the model to continue when a turn's closing response has no text, and the model then wrote the answer again. Every turn's runtime now gets `CLAUDE_CODE_TERMINAL_MCP_TOOLS` naming `mcp__brain-ui__show_block`, added to any names the turn's environment already holds, so a block that was drawn in the turn counts as its visible output; a turn whose only `show_block` call was refused, or that drew no block, is still asked to continue. No tool, schema or system prompt changes, and the variable reaches no request; the model is no longer sent the continuation prompt or its repeated answer.
- 1d85e78: The Gmail note rule reads a `tail` that follows its file (`-f`, `-F` or `--follow`, in any spelling GNU `tail` takes) as a command that may write, so it is checked (#6055). On Claude's native path a call's first deny is kept per admission, and only while that admission's PreToolUse hooks run, so a later call under a reused tool-use id answers with its own reason (#6055). A launched worker reports each place below `/tmp` where its launch mounts something of the host's, runtime paths derived from its command included, and Claude's native writes there meet the rule; while no worker runs, or when its launch cannot be read, every name in `/tmp` is checked (#6064). Promotion shows the rule a linked file whole, up to 1 MiB, never a part of it: a larger file is copied only in a chat that holds no Gmail content, and is otherwise recorded as a `promotion_refused` governance event with the reason `google_note_rule` (#6064). `MultiEdit` meets every refusal and observation Claude's other native writers meet (#6064). For backend authors, `TurnTempPromotionGate` takes an optional `maxBytes` and `checkUnread`, and `LaunchedWorker` an optional `tmpMounts`.
- 871a111: The Gmail note rule leaves Claude's `Write`, `Edit`, `MultiEdit` and `NotebookEdit` into a launched worker's own `/tmp` unchecked (#6062): a target named there may carry a Gmail id or mail text when it is outside the brain root, the fixed places the launcher mounts in `/tmp` (the runtime's state directory, whose memory notes outlive the turn, a strict worker's writable areas, its data tree, its managed worktrees and its reference views) and every runtime path the turn's sandbox plan restores, at its own name and at its real path on the host. The backend decides from the name and the plan. A name outside `/tmp`, a relative name, and one that holds `..`, starts `~`, holds NUL or is empty are checked, as is every native write of a turn with no sandbox plan. A target under a directory the host names as shared with the worker is decided by where it lands in the host's view. A file the answer links in turn temp is copied into `.brain/scratch/turns/<turnId>/` only after the note rule, asked about it as a `Write` of its bytes there, lets it; a file the rule refuses or cannot check stays in turn temp and is recorded as a `promotion_refused` governance event with the reason `google_note_rule`, while the turn's other files are copied. For backend authors, `TurnTempPromotionRefusal` includes `google_note_rule`.
- 50c2383: A linked turn-temp file too large to show the Gmail note rule is copied into the brain only as it was before the rule was asked: its bytes are digested first, never shown, and a file whose bytes differ at the copy stays in turn temp, recorded as `google_note_rule` (#6077). On Claude's native path a call's first deny is kept only until each of its PreToolUse hooks has returned or been abandoned by the runtime, which the SDK signals to a still-running hook when it cancels it and when the turn's query ends, so nothing is kept once a turn is over (#6077). The system brief's shell guidance says that a `tail` with `-f`, `-F` or `--follow` is not read-only; it reaches new sessions only (#6077).
- a35c817: Eliminate avoidable per-turn and per-tool hot-path latency in the Claude backend (#6082):

  - Deduplicate outward `git remote get-url` resolutions across parallel `PreToolUse` hooks and `canUseTool` using a per-turn cache validated synchronously against live taint/safety and the exact bytes of `.git/config`, skip `prepareOutwardPlan` where only outward action classification is needed, precompile `MUTATING_TOOL_MATCHER`, and cache `plan.readPaths` mount resolution once per turn.
  - Avoid full-file SHA-256 reads in `finishNativeFile` when a native write is staged or `tool_response` already supplies the written content, retaining exact key resolution and fallback hashing.
  - Memoize static Zod-to-JSON-Schema conversions for the in-process `brain-ui` MCP server and hoist static application schemas so `observeTools` stays byte-identical without rebuilding ~50 schemas per turn.
  - Remove the discarded first `buildAppend` call on interactive turns, avoid cloning usage models on `message_start` in non-autonomous `StreamAdapter`, and decompress/verify each archived transcript file once in `restoreArchivedSession`.
  - Run `brainTools.close()` and `worker.finish()` concurrently in `finishWorker` while preserving `#4325 F26` prompt-context acknowledgement, and eliminate duplicate synchronous reads/hashes of the saved transcript in `worker-state.ts`.

- 97b6841: Restore Claude's final configuration check and Pi's offline subscription status for configured models. Fix loading the Pi package from Node and running its bundled graph and listing tools.
- d04e567: Speed up turn admission and usage accounting, change tracking, Claude prompt acknowledgement and resumed Pi sessions. Document reads share heading work within a single call, and literal grep returns matches and context from the same file read.
- aa136a3: Optimize Claude backend and UI SDK turn lifecycle latency: single-pass worker-state copy-out across `prepareCopyOut` and `persist`, tail-first context acknowledgement scan, raw-buffer task-notification pre-filter, stat/content-verified runtime probe cache, per-turn Bash outward classification cache, shared loopback OTLP title-usage hub, `sessionPromptContext`/`sessionReplay` hot-path short-circuits, delimiter-sliced SSE usage parser, and zero-spawn `rtk` absence check.
- 8951bee: A message sent just before the model asks a question that then defers now runs with its tools (#6498). The runtime hands such a message to the model after the deferral; the deferred-question guard used to refuse every tool the model called in reply. On Claude a deferral arms the guard only once every message sent into the turn was taken in; on pi a message delivered after the deferral stands the refusal down. A tool the model calls after a deferral on its own is still refused.
- 3ab2712: New hosted Claude sessions leave out runtime features no hosted surface uses (#6501, #6502).

  A hosted interactive session created from this release on no longer lists the CLI built-ins `Workflow`, `EnterPlanMode`, `ExitPlanMode`, `EnterWorktree`, `ExitWorktree` and `ReportFindings`, and runs with the runtime's bundled skills and workflows off (`CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1`, `CLAUDE_CODE_DISABLE_WORKFLOWS=1`, in the environment and the flag settings). The brain's own skills stay listed; the runtime's `plugin-authoring` entry, which the switch does not cover, stays too. In the keyless first-request capture a new chat's first request shrinks from 193,155 to 166,554 bytes. Both are retained with the session, so a session created earlier resumes with its tools byte-identical. Non-hosted interactive sessions and autonomous runs are unchanged.

- b1f930a: Calendar explains when to check busy intervals and attendee suggestions in separate calls. In 0.46.0 the SDK adds `isMixedCalendarFreeBusy` and a `CalendarRoster` value for chats opened before this guidance, so resumed chats keep their original tool descriptions.
- a5f73f8: Show Google read approvals in the causing step's subagent view, with the same
  choices and answer frames as the transcript. Carry the optional display-only
  `sourceToolUseId` from both backends through card delivery and redelivery.
- 7c04dcf: Clean up internal package exports, React ref/effect patterns, and workspace manifest metadata without changing any public API surface or runtime contract:

  - Remove unused internal exports and dead declarations across all 22 workspace packages and enroll every package in the unused-exports gate.
  - Resolve all grandfathered `react/refs` and `react/set-state-in-effect` diagnostics in `@schlessera/brain-ui-kit` and `@schlessera/brain-ui-react` (burning the React ratchet baseline to zero and enabling both rules in `.oxlintrc.json`) while keeping public component signatures unchanged.
  - Normalize package manifests (`keywords`, `engines`) and align drifted `@types/bun`, `@modelcontextprotocol/sdk`, `@anthropic-ai/claude-agent-sdk`, `@types/react`, and `micromark-util-decode-string` dependency ranges.

- Updated dependencies [9fd86bc]
- Updated dependencies [233edda]
- Updated dependencies [f883a43]
- Updated dependencies [f87c007]
- Updated dependencies [f87c007]
- Updated dependencies [986b110]
- Updated dependencies [b6fd237]
- Updated dependencies [67b7f27]
- Updated dependencies [bb93268]
- Updated dependencies [5b91bd7]
- Updated dependencies [5f97231]
- Updated dependencies [fc2ef46]
- Updated dependencies [e721cd1]
- Updated dependencies [7cd4954]
- Updated dependencies [3a60e66]
- Updated dependencies [ef4c73e]
- Updated dependencies [aa49350]
- Updated dependencies [5a7208d]
- Updated dependencies [6ae2e62]
- Updated dependencies [a38e345]
- Updated dependencies [6e2db28]
- Updated dependencies [661bac4]
- Updated dependencies [e77f5d7]
- Updated dependencies [3d6d418]
- Updated dependencies [f1eeaf2]
- Updated dependencies [507f2a2]
- Updated dependencies [7c0a91b]
- Updated dependencies [f9cd943]
- Updated dependencies [7ec3f10]
- Updated dependencies [0235153]
- Updated dependencies [97125c3]
- Updated dependencies [e2b51ac]
- Updated dependencies [159631c]
- Updated dependencies [20504eb]
- Updated dependencies [5bc50ed]
- Updated dependencies [3a9d37c]
- Updated dependencies [de3fffb]
- Updated dependencies [1452829]
- Updated dependencies [f75a5fe]
- Updated dependencies [766fa7c]
- Updated dependencies [766fa7c]
- Updated dependencies [d942e90]
- Updated dependencies [22ae0e0]
- Updated dependencies [bda0194]
- Updated dependencies [6b9d026]
- Updated dependencies [f825b91]
- Updated dependencies [b9774d6]
- Updated dependencies [b52737b]
- Updated dependencies [ba3b423]
- Updated dependencies [90e61d2]
- Updated dependencies [83d1af8]
- Updated dependencies [b196541]
- Updated dependencies [b9931da]
- Updated dependencies [bb0fff5]
- Updated dependencies [ffd69ab]
- Updated dependencies [b4b6e98]
- Updated dependencies [5aeca06]
- Updated dependencies [c5ac6ae]
- Updated dependencies [4c96fe4]
- Updated dependencies [3dff7c9]
- Updated dependencies [82956dc]
- Updated dependencies [9575794]
- Updated dependencies [5aeca06]
- Updated dependencies [5843379]
- Updated dependencies [ad722f4]
- Updated dependencies [ddd520b]
- Updated dependencies [742c065]
- Updated dependencies [803eafe]
- Updated dependencies [4d8b0c4]
- Updated dependencies [ea3f4f0]
- Updated dependencies [93767fc]
- Updated dependencies [d2bf23e]
- Updated dependencies [e01a272]
- Updated dependencies [ad03b10]
- Updated dependencies [c718a39]
- Updated dependencies [b47218f]
- Updated dependencies [f0eba57]
- Updated dependencies [38ddcb9]
- Updated dependencies [f242a00]
- Updated dependencies [ec47761]
- Updated dependencies [1d85e78]
- Updated dependencies [8474b69]
- Updated dependencies [8474b69]
- Updated dependencies [6da2946]
- Updated dependencies [871a111]
- Updated dependencies [64a1c3d]
- Updated dependencies [600c760]
- Updated dependencies [50c2383]
- Updated dependencies [efd8888]
- Updated dependencies [7aeb196]
- Updated dependencies [97b6841]
- Updated dependencies [78fa316]
- Updated dependencies [656a969]
- Updated dependencies [e0e8181]
- Updated dependencies [6001a8e]
- Updated dependencies [78ba8e4]
- Updated dependencies [d04e567]
- Updated dependencies [ae788e0]
- Updated dependencies [f16f40f]
- Updated dependencies [5687894]
- Updated dependencies [aa136a3]
- Updated dependencies [829d6c0]
- Updated dependencies [853b843]
- Updated dependencies [2ca1181]
- Updated dependencies [7c04abe]
- Updated dependencies [0cb4ec8]
- Updated dependencies [89144db]
- Updated dependencies [4d4a992]
- Updated dependencies [108947d]
- Updated dependencies [295da93]
- Updated dependencies [65fecee]
- Updated dependencies [bb81b86]
- Updated dependencies [d9f72c8]
- Updated dependencies [9649357]
- Updated dependencies [ef5decc]
- Updated dependencies [b1f930a]
- Updated dependencies [65fecee]
- Updated dependencies [ef5decc]
- Updated dependencies [65fecee]
- Updated dependencies [5327c8b]
- Updated dependencies [92490b5]
- Updated dependencies [ce63667]
- Updated dependencies [e3e527a]
- Updated dependencies [1f042b1]
- Updated dependencies [a5f73f8]
- Updated dependencies [c462d30]
- Updated dependencies [aeeb7af]
- Updated dependencies [1b82ed3]
- Updated dependencies [7c04dcf]
- Updated dependencies [a60387b]
- Updated dependencies [4721bc7]
- Updated dependencies [726e660]
- Updated dependencies [fc6f8a9]
  - @schlessera/brain-ui-sdk@0.46.0
  - @schlessera/brain-common@0.46.0
  - @schlessera/brain@0.46.0
  - @schlessera/brain-host-runtime@0.46.0

## 0.45.1

### Patch Changes

- @schlessera/brain@0.45.1
- @schlessera/brain-ui-sdk@0.45.1
- @schlessera/brain-common@0.45.1
- @schlessera/brain-host-runtime@0.45.1

## 0.45.0

### Minor Changes

- cc326cc: Hosted chat turns can read GitHub issues and pull requests through two new host tools, `brain_github_issue_read` and `brain_github_issue_search` (#3797). They are in every interactive session's fixed roster on Claude (`mcp__brain-ui__*`) and pi, and in no autonomous roster. The host calls the GitHub API with a dedicated token, `BRAIN_UI_GITHUB_TOOLS_TOKEN`, and never falls back to `GITHUB_TOKEN`: without it the tools answer `unavailable`, and no worker or maintenance environment ever receives it. Results are typed payloads (issue, pull request with reviews, checks, size and commits, or a bounded search with its total and a github.com search link), with text GitHub users wrote marked untrusted and every direct link checked by the new `githubDirectUrl` and `githubSearchUrl` validators or left `null`. A read taints the session with the new governance source `github_result`, shown as "GitHub result". The SDK also declares the two write tools, `brain_github_issue_create` and `brain_github_issue_comment`, whose approval cards arrive separately.
- ee55de1: Hosted chat turns can file GitHub issues and comment on them through the two host write tools, `brain_github_issue_create` and `brain_github_issue_comment` (#3798). Both backends now list them in every interactive session's fixed roster, after the read tools, and in no autonomous roster. A write goes only to a repository the governance policy lists under the new key `outward.github.repositories`, as `owner/repo` or `owner/*` (compared without case); any other repository is refused before an approval card is shown, and an absent or empty list allows no writes. A malformed entry makes the policy invalid. Inside the list, the user approves each write on one card showing exactly what will be sent, and it is sent once; a denial, an edited approval or a voice turn sends nothing. Every decision is recorded as an outward action and listed as irreversible in the turn journal. `brain policy check --json` reports the new key under `effective.outward.github.repositories`.
- 141c243: Agents can ask the user to mark up an image (#3975). `request_image_markup` opens a markup editor in the browser, where the user draws arrows, ellipses, freehand strokes and short notes on the image. The host saves the drawing as a transparent PNG layer, sized exactly like the displayed image (after EXIF rotation), under `.brain/scratch/markup/`. The tool returns the layer's path, its size, the mark counts and the note texts, ready for `brain image --ref <image> --markup <layer>`. A mask says where pixels may change; markup says what should change.

  - **The layer can use the CLI's full 52,428,800 bytes (50 MiB).** It is uploaded over its own bounded route (`POST /api/markup/:requestId`), not the 12,000,000-byte WebSocket frame. The browser measures the PNG before sending it, and the server enforces the same limit: exactly 50 MiB is accepted, one byte more is refused, and the editor stays open with the reason.
  - **The host writes the file, never the agent.** It picks the name `<image>.<hash>.markup.png`, adds `-2`, `-3` for repeat submissions instead of overwriting, and refuses to write through links. Before writing, it rechecks under the lock:
    - the image's hash and size;
    - the directory chain;
    - protected paths;
    - turn authority, membership and cancellation.
  - **The editor needs a screen.** Voice and no-grant turns refuse the tool, as does a host without a browser that can show the editor; nothing is written. Closing the editor returns "The user closed the markup editor".
  - **Both chat backends register it** in their stable tool roster, after `request_image_mask`. `request_image_mask`, its 8 MiB cap and the general frame limit are unchanged.
  - **The transcript shows a receipt:** the layer over the image placeholder, the marks, the notes, the size and both paths. A refusal is stated in the result's own words.

  The images module's PNG, JPEG and WebP header reader now lives in `@schlessera/brain-common/internal/image-header`, so the server and the CLI read sizes with the same code. The module still exports it under its existing names.

- 5270e30: A new conversation can choose the provider's fast output mode with `chat_message.outputSpeed: "fast"`. The host stores the speed with the session and runs every turn at it, resumes included, so a session's request shape and cache never change. A fast run is recorded as real spend at the fast rate, on a subscription too, priced from the pinned runtime's fast-rate table and never from standard rates; live budgets use the same rates, so every dollar cap holds. A fast turn that the runtime dropped to standard speed mid-turn ends with `fast_output_unavailable` instead of a plain success. A backend, profile, account or upstream that cannot serve fast output refuses the turn with `fast_output_unavailable` before any model request, instead of running it at standard speed. The Claude backend serves it through a first-party upstream only. The pi backend refuses it. The SDK adds `OutputSpeed`, `StartTurnRequest.outputSpeed`, `BackendCapabilities.fastOutput` and `FastOutputUnavailableError`.

  A direct fast turn is admitted only when the runtime's policy tier holds exactly the first-party pin the turn set; a pin that only project or user settings supply, or a policy tier an admin tier replaced, is refused by name.

- 14b735a: The backend-authoring toolkit rule is enforced (#5256): what both shipped backends imported from `@schlessera/brain-ui-sdk/internal` is now public and `@experimental`. `@schlessera/brain-ui-sdk/server` adds `describeClient`, `promptPrefixFingerprint`, `sessionPromptContext`, `sessionPromptContextLocation`, `SessionPromptFacts`, `sessionReplay`, `sessionReplayLocation`, `projectConversationGuidance`, `toolAdmissionSafety`, `safetyAdmissionRefusal`, `AdmissionSafety`, `AdmissionSafetySnapshot` and `AGENT_INFERENCE_CREDENTIAL_ENV`. `@schlessera/brain-host-runtime` adds the worker-execution helpers `compileWorkerCommandPolicy`, `denyWorkerCommand`, `requestPolicyPermission`, `workerCommandPolicyNote`, `CompiledWorkerCommandPolicy`, `WorkerCommandPolicy`, `WorkerCommandRule`, `workerExecHelpers`, `workerProviderCredentials`, `workspaceWriteRefusal` and `RTK_WORKER_ENV`. They leave the SDK's `/internal` entry (no compatibility promise), with its copies of names already public on `/server`. `@schlessera/brain/module` adds `parseFrontmatter`, `FrontmatterParseOptions` and `ParsedFrontmatter`; the jobs, finance and travel modules use it, and jobs and finance no longer depend on `@schlessera/brain-common`. Behaviour is unchanged.
- add6266: **Breaking (#5256, maintainer Re-ruling 7 and the option A ruling on #5256):** the Linux worker sandbox and launcher, the maintenance worker, the egress proxy, the provider and inference relays and the root-owned native Btrfs storage service move out of `@schlessera/brain-ui-sdk` into the new lockstep package `@schlessera/brain-host-runtime`. Their behaviour is unchanged.

  - **`handleRequestImageMask` and `ImageMaskHandlerOptions`** leave `@schlessera/brain-ui-sdk/server`; import them from `@schlessera/brain-host-runtime`.
  - **The `brain-native-store` bin** now ships in `@schlessera/brain-host-runtime`; a host install that runs the storage service must install that package instead of `@schlessera/brain-ui-sdk`.
  - The runtime's first-party names move from `@schlessera/brain-ui-sdk/internal` to `@schlessera/brain-host-runtime/internal` (no compatibility promise). The type declarations the SDK's own `@internal` and `@experimental` fields name stay in the SDK and are re-exported by the host runtime.
  - The hosted server and both backends depend on the new package; the `brain` CLI and core do not.

- 35217d2: Support user-approved Apify Store Actors with once, persistent Actor approval and denial, scoped revocation, and module-facing availability checks. Share observed and estimated Apify costs across Actors and overall budgets, including platform/transfer estimates for catalog-only requests, retain provisional terminal billing liability, and scan arbitrary Actor inputs and dataset output for credential extraction.

  Breaking before 1.0: existing exact-build `actor_grants` no longer admit runs and are not migrated into broader Actor approvals. Approve each Actor again using the new Actor-specific choice. Qualification-profile input/site/output restrictions and the legacy result item/byte truncation settings no longer gate approved Actors. The maintainer ruling is recorded on #3580.

- 7cba33a: Apify's governed operations reach every front door (#3162): `brain apify <discover|inspect|prepare|run|status|results|abort> --json`, the core MCP server's `brain_apify_*` tools, and the same-named bridge tools in both chat backends all call one implementation and return one envelope. Apify stays off until the governance policy enables it. A standalone CLI or MCP process needs `APIFY_TOKEN` and the shared ledger named by the new `BRAIN_APIFY_LEDGER`, and admits a run only by an exact standing grant. Voice and autonomous turns cannot use the tools. Two additive refusal codes, `provider_unavailable` and `invalid_input`, and a new `apify_result` taint source.
- c40d04d: A bounded multi-document read (#3642). The MCP tool `brain_read_many`, pi's tool of the same name and `brain read-many --json` read up to 20 documents or sections in one call and keep the whole JSON answer within `max_total_chars` (default 24,000; 2,000 to 40,000) and each item within `max_item_chars` (default 8,000), counted as characters of the serialized JSON with metadata and escaping. Items keep request order and are `full` (exactly what `brain_read` returns), `outline` (frontmatter when it fits, headings with estimated tokens), `partial` (a page with `next.offset`/`next.column` to continue; the pages join back to the exact text), `duplicate` (of an earlier request for the same file and section) or `error` (a code such as `refused`, `not_found`, `section_not_found`, `source_changed` or `budget_exhausted`, and a message that never contains a host path). Each item carries its file's `sha256`; passing it back as `expected_sha256` reports a file that changed instead of mixing versions. Every request is contained and refused exactly as a single `brain_read` is, a call stops between files when cancelled, and invalid input is refused rather than clamped. Both chat backends auto-allow it as they do `brain_read`, the Claude voice posture includes it, and it takes no lock. `brain_read` and the hosted `brain_read_base` are unchanged.
- 5270e30: Register hosted Claude brain reads from static package definitions before runtime startup, and forward calls to one sandboxed MCP process per turn. New first-party relayed sessions can discover deferred tools while keeping five common reads inline. Existing sessions retain their original tool roster and search setting.

  Bridge only a project `brain` entry that is exactly `bun node_modules/.bin/brain mcp`, enabled by the project's settings and served by the host's own `@schlessera/brain` version, and run the forwarding worker read-only on every profile. Resolve module inventories in a sandbox on each new session, overlapping only independent preparation before query dispatch. Keep the inventory duration as an internal startup span; resumed sessions retain their roster without another check.

  Apply the runtime exec-wrapper and shell-startup environment policy to brain subprocesses, keep restricted version probes credential-free, and share one turn-temp allowance between the runtime and forwarding process with cleanup on rejected exit observers.

  The static read definitions ship as `@schlessera/brain/internal/read-definitions`, which loads under Node without `bun:sqlite`, so `@schlessera/brain-backend-claude` still imports under Node.

  The inventory check now has its own 8-second bound before a new chat's first request, falling back to stdio, and releases its turn-temp handle when the helper exits, so under a separate worker UID the verdict arrives at exit instead of after a 30-second wait. The forwarder treats the worker's exit as the end of its transport, so a crashed sandboxed `brain mcp` fails its calls at once.

  A session that retained tool search resumes only through its relay to the first-party origin and is refused by name otherwise. Past its bound the inventory check returns the stdio fallback at once while the worker's cleanup continues detached, and a rejected worker exit closes the forwarder transport too.

  Every bridge worker is signalled at most once, through the launcher's new asynchronous `killAsync` (a separate-UID signal no longer blocks the host), and releases its turn-temp handle when it exits. The inventory verdict never waits for worker cleanup, and closing the forwarder never waits for a launch that has not returned and waits for a started worker's cleanup only within the exit wait, so a turn's terminal frame is never held by bridge cleanup.

  Turn scope receives a guarded handle whose kill is that same single signal, and a bridge worker's turn-temp allowance is released once its exit is confirmed and storage closed, without waiting for its pipes, so the forwarder can reserve what the inventory check held.

  A brain without its index, or whose only module tools belong to dormant modules, is judged as the brain's own MCP server would serve it: no index keeps stdio, and dormant tools do not count. Every bridge worker frees its turn-temp allowance through one release as soon as its exit is confirmed and storage closed; the inventory verdict waits for that release, and a forwarder start refused by a full budget is retried on the next read. An asynchronous separate-UID request that loses control now stops its supervisor without blocking the host.

  An index in WAL mode qualifies only with its sidecars present; a bridge worker's reservation is freed only once both its exit and its storage close are confirmed; and a failed separate-UID supervision is terminated and closed off the host's event loop.

- 00e9dea: Include bounded MCP server status and configuration source from Claude initialization in lifecycle records.
- 00e9dea: Record Claude CLI startup durations reported by the turn's first result.
- f036133: A question whose turn ends before it is answered no longer loses what the user had entered, and a turn that hits the host's time limit now says so (#3356). The ended card keeps its draft and says the turn ended or timed out. Its Submit sends nothing to the ended request; it keeps the answer on the card as Not delivered. Send as message is the only way to send it, as one ordinary new chat message carrying the question and the answer, and it is offered once. The host's turn limit is unchanged: it is still a hard elapsed-time limit, and the time a question waits for the user counts against it. When it ends a turn, the cancelled `result` now carries `outcomeDetail: "host_timeout"` (`HOST_TIMEOUT_OUTCOME_DETAIL`) and the `status: cancelled` carries `detail: "Turn timed out"`, and the conversation shows a "Turn timed out" status. The Claude runtime's own stop notices, "No response requested." and "API Error: Request was aborted.", no longer replay as the agent's reply. They arrive as the new `SessionHistoryMessage.runtimeNotice` and are drawn as a short turn status. The same words written by the model or the user stay their text.
- 571858f: Report host inference relay refusals as `host_refused` in live turns and replay, without subscription re-login instructions or authentication failure status. Include unambiguous host admission causes in the live failure message.
- 4e65995: Let hosted chat turns run external compute jobs through the host (#3108). Both backends gain six host-executed tools, `brain_compute_health` through `brain_compute_collect` (`mcp__brain-ui__brain_compute_*` on Claude), in every interactive session's fixed roster, with exactly the inputs and envelopes of `brain compute`'s MCP tools; Claude sessions disallow the in-worker `mcp__brain__brain_compute_*` tools. The host binds the caller from the authenticated turn, applies the turn's frozen data-to-provider rules and provider masks before anything is uploaded, asks for every run on a `command` card that is never remembered (voice, no-grant and client-less turns are refused without one), records each decision as an `outward_action` `compute_run`, and reserves the job's estimate against the turn, conversation and day budgets together with its concurrency slot; unknown accounting refuses, and an instance without a ceiling runs with its cost unknown. Only built-in providers run on the host, with credentials the operator binds in `BRAIN_UI_COMPUTE_KEYS`; values never reach a worker, a record or a result. Job state lives in `BRAIN_UI_COMPUTE_STATE_DIR` (default `<DB_PATH>.compute`), masked from workers. A job outlives a turn that ends normally and is cancelled with one that is cancelled, times out, hits its budget or loses its authority. Each job is its own Activity run with the new `compute` origin, sent to clients that declare `capabilities.activityCompute`; an uncertain job stays open, flagged stuck. A collected job's output taints the conversation (`compute_output`). `/api/status` gains `runtime.compute`.
- c156dc2: Add bounded immutable GitHub reference-file reads on both backends. Keep acquisition, returned-range digests and exact tool-result observations in host storage, with live authority and sealed-root checks across waits. Repository reads remain untrusted input.
- da1f3ab: Record every tool/proxy safety signal before delivery with durable bounded evidence, coverage epochs, SessionKey binding, restart failure recovery and pruning/deletion safety. This is a breaking-before-1.0 G6 semantic change: legacy, imported, unsupported and incomplete histories restrict admission even without an old taint row. Only proven new histories with complete detector acknowledgements and zero unresolved signals can be normal. Runtime trust and owner review/clearing remain unavailable.

  Fence final Pi extension results, preserve canonical identity through host adoption, and include pending scope reservations and quiescent local failure recovery.

  Recheck shared recorder health and cancellation after provider-budget admission waits. Inherit handoff source evidence only on the first unresumed turn, preserving its snapshot through queued continuations.

  Reserve resumed Claude input synchronously while awaiting collector readiness before worker or SDK startup, and release that reservation when readiness fails.

  Refuse all externally configured Pi extensions before provider dispatch and recheck the live extension set before continuation. This includes web, MCP and subagent packages: their message injection and late result paths are unqualified. Managed workers retain curated tools without an extension exemption; nested extension execution is unavailable. Disable Pi cache warming, whose installed refresh dispatch bypasses the Agent stream hook, including after settings reloads. Await the existing host failure notice on refusal and native initialization failure; acknowledge detector coverage only after successful initialization. Rejection alone does not prove durable retention. Enforce merged pending limits during binding, and let explicitly recovered sessions run restricted turns without erasing historical failures. Both provider-history guards and complete selected hosted proof remain qualification requirements.

- a3395c4: Persist backend startup steps in the optional openSubPhases field through the first inference relay request, keeping host and worker clocks separate and naming missing Claude SDK evidence. Preserve compatibility with older SDKs' closed subPhases enum. Include the steps and explicit fixture coverage in native observation timing receipts.

  query_activity no longer includes the host lifecycle record, which was never part of its documented result and leaked host timing to the model. The owner-facing Activity API and stream retain the envelope. Bound missing-evidence metadata and isolate timing-observer exceptions from worker execution and cleanup.

  Contain asynchronous diagnostic failures and malformed SDK metadata without interrupting observed work. Validate native startup containment while allowing either callback order within the same millisecond.

  Distinguish unavailable MCP server lists from observed empty lists. Qualify the Claude worker fixture against its observed turn end, since Activity may start during prompt assembly, and require worker durations to retain a single host receipt point.

- 33eff27: Prime live conversations with shared brain-purpose and capture guidance, selected user interaction rules, and bounded identity/current-focus context disclosed before Start. Both live engines receive exact queued/running task feedback and explicit instructions to acknowledge accepted background work while continuing the conversation. Capture and effects still use the ordinary host policy; retained dialogue is not a saved note.
- 29203c4: Breaking before 1.0: revalidate effective safety at dispatch after waits, restore later policy allowances only after complete individual review, and attribute new journal changes to current evidence while preserving historical facts.

  Fence parallel Claude hook waits and direct host approvals, and retain claimed-card ownership through grant persistence with explicit terminal receipts.

  Fence host publication after application/policy locks and related effect waits, while preserving principal epochs, completed per-use approvals and frozen ordinary policy.

  Wait for initial session identity binding before capturing an approval card's safety snapshot; recheck recorder health and authority after that bounded wait.

  Let inference and provider relay admission join their own turn proxy's submitted terminal records before reading fresh safety state. Keep that wait cancellable and continue refusing independent pending input, recorder loss and revoked authority.

  Keep pending approvals stable across unrelated sessions by scoping host admission revisions to canonical safety evidence. Continue withdrawing on same-cursor history adoption, exposure appends, provisional pending input and shared recorder loss; preserve brain-wide history/review cursors and existing capacity limits.

- e2c22ad: Backends can remove one explicitly retired chat's local native history (#3229). `BackendCapabilities.historyRemoval` and the optional `AgentBackend.removeSessionHistory()` are new; the Claude and Pi backends implement them. A removal first fences the session permanently, so it is no longer listed, read, resumed, archived or restored, even after a restart. It then waits for the session's running turns and readers, and removes the live, archived, staged and conflict copies, subordinate and branch files, display and prompt metadata and file observations. Links, hard links, redirected storage and replaced files are left untouched and reported as `partial`, never as removed. Nothing exposes deletion to users yet: the endpoint and interface are separate work, and provider-held copies and backups are outside local removal.
- a3395c4: Restrict workspace access in default governed and strict turns to read-only inspection. These turns no longer scan writable workspace aliases, read checkout ignore policy, retain workspace change rows or charge workspace bytes. Existing retained history remains readable.

  Add an authenticated per-session (and draft) code-changes preference API. Enabling it takes effect at the next admission and preserves the previous writable mounts and alias scan. Ordinary workspace files keep per-file journaling; covered Git checkouts retain one endpoint receipt per checkout, with ignored files and intermediate versions no longer retained. The worker learns its mode through append-only turn context; read-only guidance names the session switch and managed worktree alternatives for edits, installs and builds.

  Keep governed note writes live when the optional workspace is absent, retaining and charging newly created content until the next default admission seals it. Skip mounted checkout metadata traversal in inspection turns, preserve handoff prompts through actual preparation, and return actionable install refusals without denying checkout reads.

  Preserve ordinary note history when Btrfs reports an update through an inspected hard-link alias. Keep unbound interactive backends read-only, qualify workspace existence before protected-parent preparation, and omit inspected checkouts from strict/private-index data copies. Preserve ordinary ignore rules for absent areas, honour policy in status, keep inspection commits independent of brain size, cancel writer inventories with admission, and preserve read-only package verification.

  Keep overlapping turns’ retained versions separate, and charge retained checkpoints independently of journal exclusions. Restore strict Pi repo-relative checkout reads through a sealed source overlay with provider masks. Preserve explicit owner symlink protections and guard privileged application routes even without governed admission. Keep both backends’ handoff prompts stable using the resolved sandbox, append workspace remedies only after filesystem permission failures, and make status protection inspection read-only.

  Reapply secret symlink-target masks to strict checkout read aliases, qualify the actual checkpoint source and preserve scratch-cleanup ordering for writable scans. Keep steering classification and ordinary journal scope per turn, including retained predecessors across excluded directory renames. Align private metadata transport and fixed-reader request bounds for escaped long paths. Distinguish markup source reads from destination writes, explain failed mask writes, give read-only failures a fixed conditional workspace remedy without attributing their path, and recognize Pi bash exit codes. Preserve historically refused handoff notes and report unresolved status type qualification without guessing or writing live paths.

  Repeat provider folder masks on all staged writable area aliases, preserving secret-mask dominance and unmasked writes. Use the same conditional remedy for read-only bash/file/host failures, including mkdir and Git diagnostics and writes outside the checkout; no command or path parser denies execution.

  Keep native control replies, intent files and stage rows at their existing 64 KiB limit independently of the larger escaped-path request bound. Large worktree growth replies again omit unflagged details while preserving their flags.

- 713e956: **Agents can now read the PDFs and text files a conversation was sent (#3154).** A new `read_attachment` tool (`mcp__brain-ui__read_attachment` on Claude, `read_attachment` on pi) is in every interactive session's tools, with or without attachments. It reads one original a message of this conversation sent: PDF text by page, at most 20 pages per call, or a text file of any extension by byte range, at most 65,536 bytes per call and 262,144 per turn. A `next` cursor continues a cut-short result, in this turn or a later one. Each result says what it read: `read`, `partial`, `no_text` (a scanned page; no OCR is run), `encrypted` (no password is supplied), `malformed`, `failed`, `unavailable`, `changed` or `refused`. PDFs are parsed by pdf.js in a short-lived child process with a 30-second, 20-CPU-second and 1 GiB limit, two at a time per host. Contents are never injected when a file is sent: the first message carries references only, and new messages' `<brain-attachments>` block names the tool.

  `@schlessera/brain-ui-server` now depends on `pdfjs-dist` (Apache-2.0, `^6.3.289`, the range `@schlessera/brain-ui-react` and `@schlessera/brain-render-puppeteer` already use), and adds migration 078 (`attachment_reads`). The SDK adds the tool contract, `AttachmentReadResult`, `handleReadAttachment`, `formatAttachmentRead` and `BackendBridge.readAttachment`.

### Patch Changes

- c26fb22: `edit_file` now writes `new_string` exactly as given. Before, `$$`, `$&`, `` $` `` and `$'` in it were expanded as replacement patterns, so LaTeX display math, a price like `$$5` or a shell snippet changed on its way to disk. This applies to the pi backend's direct edit and to the hosted application route. The Claude backend now also records the version of a native `Edit` from the same literal bytes the runtime wrote, so a later write to that file is no longer refused as stale.
- ed4eb5a: Fix (#3788): a hosted Claude turn no longer sees the in-worker core server's `mcp__brain__brain_apify_*` tools. A worker holds neither the Apify token nor the ledger, so those copies could only refuse with `ledger_unset`, under the same names and descriptions as the working `mcp__brain-ui__brain_apify_*` tools. Every Claude session now disallows them, whatever the configuration, as it already does the in-worker compute tools. The host's Apify tools and standalone `brain mcp` are unchanged.
- 1140799: #3799: both backends' fixed system brief (the append a new interactive session retains) now names the host GitHub tools by the backend's visible names. It says the worker holds no GitHub credential, so `gh`, `curl` and WebFetch cannot act as the user on GitHub. When the tools answer `unavailable` or `policy_denied`, the model is to tell the user what they said and stop rather than fall back. A session retained earlier keeps its append byte for byte. A raw shell connection to GitHub's API still waits on its `Network` approval card. The `BRAIN_UI_GITHUB_TOOLS_TOKEN` reference now covers the write tools and the fine-grained permissions they need. The hosting guide gains a section on setting up the GitHub tools.
- 3aadc8d: Keep reconciling refused worker cleanup and unreadable compute jobs without a restart, retaining their reservations until confirmation. Retry superseded checkpoint cleanup without stopping active turns unless the retained-checkpoint bound blocks a safe observation. Record cleanup causes and recovery in Activity, and expose durable checkpoint cleanup diagnostics in authenticated status.
- eef14f5: A launch refused because host private state is reachable in its namespace (#4301) keeps its cause end to end. The server registers its private-state layout for launch qualification (`createHostBoundary`, so the server and cron alike), and every site that wraps or flattens a launch error keeps the typed refusal: the admission's maintenance probe answers that one admission with the governed unavailability reason `private_state_exposed` and stores nothing, so governed and strict turns are refused alike and the next admission probes again; `brainGitSteps` and the private index build rethrow it instead of answering 127 or a build failure; Claude and Pi turns reach the client as `PRIVATE_STATE_EXPOSED` with `failure.errorClass: "private_state_exposed"`.

  An exposure never refuses boot. A host with a declared minimum CLI version used to refuse boot when the CLI's version could not be asked; when that is because of an exposure, the version check is deferred and repeated before every later preparation and execution through the boundary, and enforced then. Authenticated status gains optional `governed.stateBoundary` (`mode: "walk"` on every host for now, with the last refusal and owner-only names) and `runtime.privateStateLastExposure`, retained across restart and written off the launch path; `runtime.operationalStateLastFailure` is unchanged. A masked launch for a brain with no registered layout skips qualification but writes a WARN line naming its launch site and brain, and is counted in the new optional `runtime.unqualifiedLaunches`.

- c7717da: Attribute structured Claude `Grep` content rows only to filenames proven against the worker's stable checkpoint view and runtime-reported working directory (#4347, #4943, #4608).

  - Thread runtime hook `cwd` through `inputSafety.begin` and `inputSafety.result`; missing or conflicting working directories cannot certify relative candidates.
  - Resolve candidate paths through a single host view resolver backed only by immutable strict/restricted checkpoints (never a governed live brain), honoring the private index over `.brain-index`, hidden `.git`, empty `.brain-cache`, provider folder and visible masks, `.env*` masks, `readPaths`, `maskPaths`, and symlinks without pre-normalizing `..`.
  - Retain unknown coverage on filename-less single-file `Grep` rows with an apparent candidate unless the searched path is proven to be a directory or verified line-by-line against an immutable note.
  - Retain synthetic marked joined-filename signals and conservative unknown coverage on multi-line structured `Grep` content while preserving ordinary directory matches and product mark-path restrictions.

- 8688349: Retain fetches proved refused before execution as audited attempts and exclude them from unresolved inputs. Safety history clients can opt into their explicit non-delivery state.
- 3778181: Additive contract: add optional `@internal` `BackendBridge.inputSafety.trackHook(toolUseId)` for explicit admission-hook synchronization at turn teardown, and record end-of-collection partial-write `not_delivered` settlement semantics (#4514, #4940). Settle partial-write web fetch refusals (where the occurrence commits and the obligation insert fails) atomically inside `endSafetyCollection` with `ended = 1`, guarded by a synchronous per-ID event latch and savepoint capacity isolation. Contradictory results, losses reported while `begin()` is queued, lost reference reads awaiting observation commit, reused IDs, and unsettled hooks retain restriction and unresolved counts.
- d1316ea: Concurrent connections and tool admissions wait up to two seconds for pending safety evidence. Dispatch uses the settled recipient policy and recording state.
- 801259f: Account for eligible pending sibling safety evidence across the bounded host approval wait (#4636):

  - `createCausalAdmissionSafety.pendingRecording` now observes eligible in-scope sibling taint reservations throughout the active wait rather than only at yield boundaries, and verifies settlement proof under a consistent read snapshot so a second sibling reserved during an active wait and settled last does not cause a false refusal when final policy permits dispatch.
  - Claude `canUseTool` now awaits `pendingRecording` before checking a cached outward approval card, and Claude `canUseTool`, `fenced` PreToolUse hooks, and Pi `decidePiToolPermission` refresh their admission baseline to the settled post-wait snapshot when recording was already pending before the first wait.
  - Independent non-awaited revisions, authority/policy/trust/scope changes, pending evidence at the unchanged deadline, and tainted recipients rejected by final policy continue to refuse.

- cd31540: Re-validate standing-rule outward admissions at the Claude backend's final dispatch and hook fence boundaries. If an out-of-lock `.git/config` change or settled restriction during dispatch preparation, pending safety recording, or a parallel hook wait causes a formerly rule-admitted `git push` to require per-use approval, the stale admission is rejected with `STALE_SAFETY_ADMISSION` instead of dispatching, while preserving explicit-card authority and the O2 settled-recording ruling.
- e802981: Internal: compatibility re-exports left by earlier file splits are removed (#4686). No package entry point exported them and behaviour is unchanged; the SDK's cleanup-reconciler and worker-state ledger tests move to the SDK package.
- e802981: Internal: the autonomous-envelope builders no longer take an `observe` argument nobody passed, and the Claude tool-availability check no longer takes the tool input and working directory it never read (#4687). No entry point exports these functions and behaviour is unchanged.
- a07a36a: The Claude backend's per-turn `capabilities` host fact now reports `apify`, `attachments`, `github` and `turnTemp`, the keys pi already reports, after the existing keys (#4719). The model on a Claude session is now told when the GitHub, Apify or attachment handlers become unavailable or available again. An existing session receives one `capabilities:` line in the host-context block of its next new user message; no earlier message, tool or system prompt changes.
- c29fd0f: `@schlessera/brain-ui-sdk/server` exports the experimental backend toolkit helpers `textParts(content)` and `textOfParts(content, separator)` (#4720), and both backends read the text parts of a content array through them instead of a dozen inline joins. A Claude tool result made of several text blocks now replays in session history with the newlines it showed live, instead of as one run-together string. Every other site keeps its separator, so prompt matching and provider requests are unchanged.
- c29fd0f: `@schlessera/brain-ui-sdk/server` exports the experimental backend toolkit helpers `isSessionUuid`, `autonomousYieldLatch` and `usageTokenCount` (#4721), and both backends use them for the session-id test, the autonomous yield wrapper and the `first_request_cache` token check instead of their own copies. The Pi backend's transcript writer now refuses a session id that is not a UUID, as the rest of the package already did; its callers pass server-minted UUIDs.
- c29fd0f: `@schlessera/brain-ui-sdk/server` exports the experimental backend toolkit helper `admitToolDispatch` and its input type `ToolDispatchAdmission` (#4767): the host's final admission of one tool call (wait for pending safety recordings, validate, take a dispatch ticket or call `allowed`, wait, validate again, commit, then expose the allowance with no await after the commit). Both backends call it at every final admission instead of five hand-written copies. The Pi in-process permission gate and the Claude `canUseTool` callback now also wait for pending safety recordings before their first validation, as the other three sites already did.
- a07a36a: The Claude backend's pinned session request shape is now read and written through the prompt-context store's own accessor instead of a second private reader and writer (#4826). The two keys and their bytes on disk are unchanged. A refusal now carries the store's message: a missing or append-less context says it has no retained append, an aliased directory says "Session prompt storage must not contain directory aliases", and an oversized file says "Invalid session prompt storage file".
- a07a36a: Acknowledging a turn's prepared prompt now walks the saved transcript from the end and parses only lines that name the owned message id (#4857). A damaged earlier line no longer stops the acknowledgement, so the next prompt no longer repeats host facts the model already received; a damaged candidate line is skipped.
- a07a36a: The session prompt-context file no longer keeps every acknowledged turn's host facts: acknowledging a turn moves its facts to the delivered set and removes them from the stored turn, so the file grows by one small record per turn instead of the whole fact set (#4859). History replay in both backends reads the file once per history read through the new `userTexts()` lookup instead of once per user entry. The text sent to the provider, the retained append and the delivered facts are unchanged, and files written by earlier versions replay and acknowledge as before.
- a07a36a: The daily Claude transcript archive sweep no longer re-reads every manifest and re-verifies every completed archive (#4860). Its recovery pass reads the manifests once, skips an archive with no live file left, and rewrites `index.json` at most once, only when a crash lost an index write. A failure recovering one archive, such as a damaged archived copy, is logged for that session and no longer stops the sweep from archiving other idle sessions; no live file of the failing session is removed.
- 2050ebc: Harden `ui-server` SQLite write-worker isolation, safety consistency, shutdown draining, and asynchronous turn-worker termination:

  - Export write-proof `readSnapshot(db, fn)` and remove `Database.prototype.transaction.call` bypasses (#5130).
  - Type `procedureCaller` RPCs against each module's `setup()` and centralize wire error revival (#5133).
  - Share one safety-projection overlay reader across enforcement and safety history reads (#5134).
  - Route serving-phase automatic and owner safety recovery through the write worker with retry and zero serving-phase app writes (#5135).
  - Skip `WsHost.syncNetworkGrants` SQLite reads when no `networkGrants`-capable subscriber is connected, eliminate double reads, and scope safety-change notifications (#5131).
  - Contain malformed historical JSON columns per record in journal startup recovery, Activity orphan sweeps, and reference worktree reads/reconciliation (#5132).
  - Drain in-flight `exposing`, `withdrawals`, `revalidations`, and post-operation `settle()` work inside `referenceSources.close()` bounded by the shutdown grace signal (#5129).
  - Switch remaining turn-worker stop paths in `ui-backend-claude`, `ui-backend-pi`, and `ui-server/turn-scope` to `killAsync` (#5140).

- 2770d2f: Harden non-core packages and relays:

  - `@schlessera/brain-ui-sdk`: Classify oversized Gemini Files lifecycle responses (exceeding 1 MiB while within the turn byte allowance) as HTTP 502 `response_too_large` instead of `upstream_unreachable`, document `AdmissionSafety.pendingRecording`'s non-rejecting contract, and harden bare `pendingRecording()` awaits and `guardedStream` to fail closed without unhandled rejections (#5136).
  - `@schlessera/brain-scrape`: Bring the browser semaphore and session to parity with `@schlessera/brain-render-puppeteer` (synchronous `concurrency`/`maxQueue` validation, wait timeouts, `close()` rejecting queued waiters and preventing post-close relaunches, detached `page.close()`, bounded `browser.close()`, and `.unref()` on `idleTimer`) (#5148, #2498). Validate initial `http:`/`https:` schemes regardless of `addressPolicy`, pass `--` before the URL to `curl`, enforce streaming `maxBytes` caps and explicit status `0` transport errors on the proxy path, and cancel unread `response.body` before native 429/5xx retries (#5149).
  - `@schlessera/brain-module-jobs`: Validate `http:`/`https:` URLs in `openUrl` before spawning the platform browser launcher (#5154).
  - `@schlessera/brain-module-diagrams`: Route `brain diagram check` file arguments through `brainRelativeArgument` and `safeResolve`, matching `export` and `build` (#5155).
  - `@schlessera/brain-backend-claude`: Replace `as any` casts on `tool_progress` and OTLP `resourceLogs` payloads with runtime shape guards so malformed fields degrade cleanly (#5141).

- b528a1b: A pi follow-up the session refuses now fails its turn with the refusal's message instead of crashing the worker with an unhandled rejection (#5250). A transcript entry whose message content is not an array, or holds something other than objects, no longer throws while pi receipts are anchored and saved or while a Claude conversation's history is replayed: such entries name no tool call and their stray blocks are skipped, and every well-formed transcript replays exactly as before.
- ec16d30: Long-running servers no longer accumulate per-run and per-session state that nothing will read again (#5263). The activity stream forgets an ended run's session once 256 newer runs have ended, and every run once nobody is subscribed; a live run is never forgotten while anyone listens. The stuck-run watchdog forgets a flagged run once it ends, and the stored notice still prevents a second one. A session's retry generation and invalidation are forgotten once none of its retry writes is in flight; a session whose clear failed stays invalidated. Without a capable client, a network grant change keeps a session for the next sync only while it has grants to send or a sent grant to retract. The Claude backend keeps at most 64 idle sessions' native file observations in memory, forgetting the least recently used only when their next turn restores them exactly from host storage; `NativeFileVersions.restorable()` says whether it would.
- 2a8f7e0: Reuse suitable remembered Apify Actors before searching the catalog. Approval lists now return scoped candidate references for inspection and preparation in a new session. Shared agent guidance compares 3–5 suitable new Actors when needed and waits for a user selection through the existing chat picker before normal Actor approval and execution.
- 7423229: The per-turn backend bridge is now composed from one factory per capability and built from a single options object. Behaviour, the bridge interface and the wire protocol are unchanged.
- 81cdb77: Add a host-owned causal admission view for exact tool calls. Recheck independent evidence and trust revisions after the last approval, collection and lock waits while retaining only an exact owner-approved per-use card across that call's own recorded input and pending reservations. Standing outward.allow authority still sees the full taint state. Add optional single-use host-owned prepareDispatch tickets so invocation-time generation capture and synchronous refusal invalidation prevent asynchronous preparation from recording a dispatch that the final check refuses; legacy hosts retain conservative gaps.
- 696bb3e: Moving an idle Claude session into the transcript archive no longer blocks the hosted server's event loop (#2898). The move, removal of the live copy, conflict set-aside and index update now wait for their file and directory fsyncs asynchronously. Order, verification and durability are unchanged. Before deleting live bytes, the sweep checks again, in the same step that deletes, that no turn has started on the session and that no restore or retirement has moved its archived copy in the meantime. Otherwise it leaves both copies for the next sweep's recovery. Restoring an archived session stays synchronous on purpose, so no turn or sweep can run between its validation and its publication.
- a3395c4: Tell new interactive Claude sessions to batch independent tool calls through the existing fixed session brief. Resumed sessions retain their original prompt.
- b1d5cf0: A Claude turn whose worker cleanup the supervisor cannot confirm no longer keeps its runtime-state and turn-temp reservation until the server restarts. The turn still fails, but the backend now retries the cleanup a few times with growing delays and releases the reservation once a retry is confirmed. If every retry is refused, the server log names the allowance that stays charged. Shutdown stops the retries, logs what is still held and releases nothing.
- dacee8e: The Claude backend now builds a turn's permission wiring and SDK options in separate steps. Permission wiring is split into its native-file guards, enforcement hook, `canUseTool` callback, mutating hook and rewrite hooks. SDK options are split into the tool roster, the turn environment, the sandbox note and the prompt context. Permission decisions, the tool list and its order, and the system prompt are unchanged.
- d6da8bf: The Claude subscription billing guard now has one implementation, in the new internal entry `@schlessera/brain-common/internal/claude-subscription` (#2493). It holds the cleared credential variables, the neutralised flag settings, the settings refusal and the account check. core's Claude CLI runner and the chat backend both import it instead of carrying their own copies, so a credential or routing variable found later is added once and protects both. Which variables are cleared, which settings are refused and how subscription login works are unchanged. The entry is internal and carries no compatibility promise.
- b93ced2: The Claude backend's turn runner is now split into its terminal state, host inference relay, prompt gate, runtime reporting and stream loop. Turns behave as before: frames, outcomes, refusals and cleanup are unchanged.
- a9bcdbd: Remove appended host context from Claude first-prompt session titles, including archived session listings, without changing stored transcripts.
- a3395c4: Keep unqualified production tool search off for new interactive sessions, verify its native effective setting before releasing the prompt, and preserve legacy unpinned behavior after relay credential filtering. Retain each session's recorded roster independently of future removal lists, and refuse known lost session context before recreating cache inputs. Sessions predating host snapshots retain their first observed append after upgrade, with content-free provenance distinguishing later loss.

  Refuse resumes whose retained rosters cannot meet current mandatory exclusions, leave unrecorded legacy environment origins unknown, and validate retention before persisting a prompt. Direct API turns use the same effective-setting prompt gate.

- 65bb1e4: Apply mechanical formatting to workspace source files.
- 2bd9041: Path-containment checks that were written inline (`path.startsWith(`${root}/`)`, `root + sep`) or as local `within`/`under`/`inside` helpers now all go through the shared `isWithin` helper (#3423). Every check keeps its previous answer, including for `/`, a root ending in a separator, sibling prefixes such as `/a/b` and `/a/bc`, and unnormalised paths. `bun run lint` now refuses a new inline check in package source.
- a3395c4: Bound backend startup steps and MCP diagnostics per lifecycle, with an explicit omitted observation count. Preserve the existing Activity snapshot wire behavior and repair clipped lifecycles with deltas sent only to the subscribing socket. Keep index floors at changes already passed by the pump, while allowing pending child and event deltas to arrive. Read lifecycle records and sequence floors consistently, with sequence-before-row reads for older stores. Preserve the lifecycle sequence on REST detail for prior stores so a terminal lifecycle replaces a cached running record.

  Use one epoch-anchored monotonic lifecycle clock and close recovered lifecycles at their last persisted observation. Require completed governed and journal evidence inside each phase's milestones in native qualification.

- 3b9f3e8: Governed and strict Claude turns on the turn egress proxy are no longer tainted by the Claude runtime's own traffic. The runtime's first-party event logging, feature-flag fetches and WebFetch's domain check went to `api.anthropic.com` as ordinary worker connections, so every session was tainted before its first tool ran. WebFetch and the brain CLI's relayed providers, such as reranking, were then refused any new host. A relayed turn now pins `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` and skips WebFetch's domain check, so the runtime sends only relayed inference, and the host's egress policy is the only check on a fetch. What taints a session is unchanged: a tool's own connection, including one to the vendor's host, still taints it. Title usage is still observed unless the operator opts out of telemetry themselves.
- 4035f97: Preserve original activity timestamps when restoring archived Claude conversations, so history reads do not move old chats to the top of the list or restart their inactivity period.
- a3395c4: Trim process-local native tools from new hosted sessions while preserving the original selection on resume. Reference tools keep their fixed registration.
- a3395c4: Register the additive `settings_conflict` failure class for a native runtime that cannot honor a retained setting before prompt release. It uses the existing free-form failure field without an authentication event or login instruction. Persist prompt ownership only after the settings gate releases input, so refused retries leave no pending turns.

  Register `session_roster_incompatible` when current mandatory exclusions conflict with retained provider tools. Refuse the incompatible resume rather than changing its roster. Rejected native settings reads keep the named settings refusal, and context migration and writes check encoded size before replacement.

- aa95dab: Retry unconfirmed failed-launch cleanup and release its reserved capacity only after worker and native-resource cleanup is confirmed.

  Report stranded cleanup charges consistently when a legacy launch error provides no retryable close, without scheduling futile retries.

- Updated dependencies [0238a18]
- Updated dependencies [92f1120]
- Updated dependencies [df1e105]
- Updated dependencies [5af6897]
- Updated dependencies [8e35d4c]
- Updated dependencies [087ffdd]
- Updated dependencies [be9f6f4]
- Updated dependencies [e3bf372]
- Updated dependencies [8f43b9a]
- Updated dependencies [8f43b9a]
- Updated dependencies [95a68ef]
- Updated dependencies [9e0e736]
- Updated dependencies [d7f8a2f]
- Updated dependencies [d64f893]
- Updated dependencies [23d6af8]
- Updated dependencies [86003b2]
- Updated dependencies [4c541ad]
- Updated dependencies [cc326cc]
- Updated dependencies [ee55de1]
- Updated dependencies [1140799]
- Updated dependencies [60d7967]
- Updated dependencies [3aadc8d]
- Updated dependencies [141c243]
- Updated dependencies [c67d588]
- Updated dependencies [ade18f3]
- Updated dependencies [969a020]
- Updated dependencies [a94e8f0]
- Updated dependencies [134c0ee]
- Updated dependencies [eef14f5]
- Updated dependencies [248db5e]
- Updated dependencies [ca9f65a]
- Updated dependencies [5270e30]
- Updated dependencies [c7717da]
- Updated dependencies [8688349]
- Updated dependencies [69b51f1]
- Updated dependencies [8688349]
- Updated dependencies [3778181]
- Updated dependencies [8688349]
- Updated dependencies [3b3c1be]
- Updated dependencies [3b3c1be]
- Updated dependencies [4563491]
- Updated dependencies [d1316ea]
- Updated dependencies [7205b47]
- Updated dependencies [b26ba78]
- Updated dependencies [e802981]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [8f56a3e]
- Updated dependencies [e802981]
- Updated dependencies [6dc22ae]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [6dc22ae]
- Updated dependencies [6dc22ae]
- Updated dependencies [6dc22ae]
- Updated dependencies [c5b1e88]
- Updated dependencies [c29fd0f]
- Updated dependencies [c29fd0f]
- Updated dependencies [e802981]
- Updated dependencies [b26ba78]
- Updated dependencies [93908f4]
- Updated dependencies [b26ba78]
- Updated dependencies [b26ba78]
- Updated dependencies [c29fd0f]
- Updated dependencies [4fdbaa2]
- Updated dependencies [1f2e466]
- Updated dependencies [1f2e466]
- Updated dependencies [cf10c5a]
- Updated dependencies [4fdbaa2]
- Updated dependencies [4fdbaa2]
- Updated dependencies [4fdbaa2]
- Updated dependencies [4fdbaa2]
- Updated dependencies [6dc22ae]
- Updated dependencies [6dc22ae]
- Updated dependencies [788b9f0]
- Updated dependencies [1f2e466]
- Updated dependencies [1f2e466]
- Updated dependencies [1f2e466]
- Updated dependencies [1f2e466]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [c29fd0f]
- Updated dependencies [6dc22ae]
- Updated dependencies [a07a36a]
- Updated dependencies [6dc22ae]
- Updated dependencies [a07a36a]
- Updated dependencies [b26ba78]
- Updated dependencies [3edfc91]
- Updated dependencies [3edfc91]
- Updated dependencies [3edfc91]
- Updated dependencies [3edfc91]
- Updated dependencies [3edfc91]
- Updated dependencies [e878e42]
- Updated dependencies [e878e42]
- Updated dependencies [e878e42]
- Updated dependencies [788bee7]
- Updated dependencies [e878e42]
- Updated dependencies [3edfc91]
- Updated dependencies [e878e42]
- Updated dependencies [788bee7]
- Updated dependencies [3edfc91]
- Updated dependencies [dc54aa6]
- Updated dependencies [f940c26]
- Updated dependencies [e878e42]
- Updated dependencies [e70862d]
- Updated dependencies [a025c93]
- Updated dependencies [d3ad92a]
- Updated dependencies [2050ebc]
- Updated dependencies [2770d2f]
- Updated dependencies [d51b3da]
- Updated dependencies [a184603]
- Updated dependencies [92f1120]
- Updated dependencies [92f1120]
- Updated dependencies [92f1120]
- Updated dependencies [92f1120]
- Updated dependencies [b528a1b]
- Updated dependencies [b528a1b]
- Updated dependencies [b528a1b]
- Updated dependencies [82b4117]
- Updated dependencies [9d08dc1]
- Updated dependencies [ad56343]
- Updated dependencies [14b735a]
- Updated dependencies [add6266]
- Updated dependencies [ec16d30]
- Updated dependencies [e9c58ff]
- Updated dependencies [4f1a57a]
- Updated dependencies [d726a23]
- Updated dependencies [00e9dea]
- Updated dependencies [b7b087d]
- Updated dependencies [35217d2]
- Updated dependencies [c25417e]
- Updated dependencies [2a8f7e0]
- Updated dependencies [5530438]
- Updated dependencies [7cba33a]
- Updated dependencies [2801c64]
- Updated dependencies [0b4e96f]
- Updated dependencies [248f512]
- Updated dependencies [151f910]
- Updated dependencies [76621b2]
- Updated dependencies [1ea2609]
- Updated dependencies [4549834]
- Updated dependencies [4e6a2d8]
- Updated dependencies [c40d04d]
- Updated dependencies [5270e30]
- Updated dependencies [81cdb77]
- Updated dependencies [d33dec3]
- Updated dependencies [8d7dd90]
- Updated dependencies [c82e30a]
- Updated dependencies [3715b29]
- Updated dependencies [00e9dea]
- Updated dependencies [d6da8bf]
- Updated dependencies [a9bcdbd]
- Updated dependencies [0035761]
- Updated dependencies [a3395c4]
- Updated dependencies [7e861bd]
- Updated dependencies [ec48573]
- Updated dependencies [4d37694]
- Updated dependencies [d6426a7]
- Updated dependencies [a75d54a]
- Updated dependencies [561091e]
- Updated dependencies [a09942a]
- Updated dependencies [f036133]
- Updated dependencies [edf1a3b]
- Updated dependencies [4604ecc]
- Updated dependencies [8de5ecb]
- Updated dependencies [a7169cb]
- Updated dependencies [0ef4dff]
- Updated dependencies [65bb1e4]
- Updated dependencies [dbcab64]
- Updated dependencies [eec6847]
- Updated dependencies [f3cfcba]
- Updated dependencies [723280e]
- Updated dependencies [a3395c4]
- Updated dependencies [c2b42d7]
- Updated dependencies [00e9dea]
- Updated dependencies [44be369]
- Updated dependencies [571858f]
- Updated dependencies [4e65995]
- Updated dependencies [4e65995]
- Updated dependencies [23e3288]
- Updated dependencies [c0bce42]
- Updated dependencies [e4d4ac8]
- Updated dependencies [c156dc2]
- Updated dependencies [da1f3ab]
- Updated dependencies [a3395c4]
- Updated dependencies [2bd9041]
- Updated dependencies [a3395c4]
- Updated dependencies [da1f3ab]
- Updated dependencies [a3395c4]
- Updated dependencies [a3395c4]
- Updated dependencies [a3395c4]
- Updated dependencies [a3395c4]
- Updated dependencies [00e9dea]
- Updated dependencies [a3395c4]
- Updated dependencies [8e9855e]
- Updated dependencies [33eff27]
- Updated dependencies [47a345b]
- Updated dependencies [29203c4]
- Updated dependencies [6887b8c]
- Updated dependencies [5a0ce18]
- Updated dependencies [3fc052f]
- Updated dependencies [5abac4c]
- Updated dependencies [3f8ff29]
- Updated dependencies [98a15b9]
- Updated dependencies [81c8fd1]
- Updated dependencies [8a197a1]
- Updated dependencies [f9b8dde]
- Updated dependencies [14d6986]
- Updated dependencies [dd50bf0]
- Updated dependencies [e1ce188]
- Updated dependencies [6f1d7d9]
- Updated dependencies [e2c22ad]
- Updated dependencies [185f04c]
- Updated dependencies [00e9dea]
- Updated dependencies [4ff63be]
- Updated dependencies [3624e5c]
- Updated dependencies [223ca15]
- Updated dependencies [0ec44c4]
- Updated dependencies [1619741]
- Updated dependencies [c4eae98]
- Updated dependencies [2b101ab]
- Updated dependencies [13f21db]
- Updated dependencies [297f6a7]
- Updated dependencies [3715b29]
- Updated dependencies [3715b29]
- Updated dependencies [eec6847]
- Updated dependencies [c648b93]
- Updated dependencies [a3395c4]
- Updated dependencies [a3395c4]
- Updated dependencies [a3395c4]
- Updated dependencies [713e956]
- Updated dependencies [132505f]
- Updated dependencies [22af57c]
- Updated dependencies [2a09d3b]
- Updated dependencies [a3395c4]
- Updated dependencies [820ee69]
- Updated dependencies [7e69bfd]
- Updated dependencies [a3395c4]
- Updated dependencies [b1843c5]
- Updated dependencies [aa95dab]
- Updated dependencies [e40cd41]
- Updated dependencies [70970e4]
- Updated dependencies [18a0ba3]
- Updated dependencies [0fa5851]
- Updated dependencies [c147ba4]
- Updated dependencies [46085b2]
- Updated dependencies [a3395c4]
- Updated dependencies [3fce93b]
- Updated dependencies [41b6221]
- Updated dependencies [69e4519]
- Updated dependencies [0f6476d]
- Updated dependencies [524986d]
- Updated dependencies [00e9dea]
- Updated dependencies [5b00663]
- Updated dependencies [bbf4892]
- Updated dependencies [6f62b24]
- Updated dependencies [2f8f11d]
- Updated dependencies [f7eb0e4]
- Updated dependencies [86dff9e]
- Updated dependencies [a947ff1]
  - @schlessera/brain@0.45.0
  - @schlessera/brain-ui-sdk@0.45.0
  - @schlessera/brain-common@0.45.0
  - @schlessera/brain-host-runtime@0.45.0

## 0.44.0

### Minor Changes

- c60f956: A hosted turn now sees the provider folders its governance policy allows for the provider that actually receives its inference (#2695). Until now every turn under a `providers` rule had those folders masked. The recipient is named only from the exact origin the turn's host inference relay forwards to, which runs for governed and strict Claude and pi turns on managed native storage. Built-in vendor origins name their vendor, for example `https://api.anthropic.com` is `anthropic` and pi's `openai-codex` is `openai`. The new server variable `BRAIN_UI_PROVIDER_RECIPIENT_ORIGINS` (`name=origin[,origin];...`) names a trusted gateway. Any other origin is unknown and sees no provider folder. That includes a custom base URL, an origin listed only in `BRAIN_UI_CLAUDE_OAUTH_ORIGINS` or `BRAIN_UI_PI_CREDENTIAL_ORIGINS`, routers, and Bedrock or Vertex.

  A turn allowed every provider folder sees them, `.git` and the real search index. A turn allowed some of them gets masks for the rest and a private index without their documents. The turn's relay then refuses any other origin.

  A conversation that showed folders to one recipient refuses a later turn, or a handoff, whose recipient may not see them, with `ProviderRecipientRefusedError`. That covers a pin that fell back to another profile, a changed route or a pi model change. A handoff summary is not drafted for such a conversation; write it by hand.

  `AgentBackend` gains optional `inferenceOrigin({ profileId, sessionId })`, which the Claude and pi backends implement. A backend without it keeps every provider folder masked.

- bd4eba3: Governed and strict Claude turns on an API-billed profile now run on the turn egress proxy and the host inference relay too, on hosts with managed native storage. The relay sends the profile's `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` to the profile's own route; the worker holds only a placeholder, and neither the variable the profile names nor a host `CLAUDE_CODE_OAUTH_TOKEN` reaches it. Billing is unchanged. The `brain` CLI inside such a worker no longer sees that key either, until its own providers are relayed (#1673). Only the credential the profile declares is sent: an ambient `ANTHROPIC_AUTH_TOKEN` no longer rides along to the profile's route. Project or managed settings that move the route, set a credential variable or configure an `apiKeyHelper` refuse the turn before its prompt is sent, as a transport failure. A host Claude login file linked into the brain refuses relayed turns. `runtime.workerHost.governed.egress` no longer lists API-key profiles as unrouted.
- bddd0a4: Apply governance policy provider folders to autonomous turns (#2691). A restricted autonomous turn under a provider rule now reads each masked folder as empty and searches a private index built from the masked view, removed when the turn ends; its server-side brain tools refuse masked paths. Autonomous admission reads the same last-valid policy as hosted turns, translates path and type selectors onto folders the same way, and refuses every other selector by name.
- 3bdaa03: A hosted turn whose governance policy masks a provider folder no longer receives the brain's saved Claude auto-memory and saves no note to it (#2726). It continues an existing conversation, or a handoff from one, only when the server recorded that the conversation was born with those folders masked and kept them masked on every turn since. A conversation from before the provider rule, from a route that could see the folder, or without that record is refused before its history is copied or sent, with an actionable request to start a new conversation, and drafting its handoff summary is refused. Saved memory and transcripts are never changed. Expect existing conversations to need a fresh start the first time you add a provider rule.
- 603a754: Complete interactive share filing through session-bound authoritative receipts and verified original-file dispositions, with durable replay and recoverable cleanup.
- 4349af3: Retain successfully persisted external Claude auto-memory as attributed steering history with raw versions, taint evidence, authenticated review/revert and conflict-safe Undo. Interrupted or refused persistence remains explicitly incomplete.

  Keep expanded journal details within the viewport when long retained paths or unavailable-reason text is reviewed at 200% zoom.

- d2bb3b3: A hosted application (`brain_add`, `brain_update`, `brain_archive`, `write_file`, `edit_file`, `apply_staged_changes`) returns as soon as its Markdown is committed, instead of re-indexing the brain first (#2835). On a 2,000-note brain that wait was about 4 s per write. Breaking before 1.0, ruled on #2835: a successful result now reports `indexed: false` with the new `indexStatus: "pending"` while its index update is queued, and `indexed: true` only after an update completed. The Markdown write, its durability and its refusals are unchanged.

  The changed paths are batched and indexed in one targeted update, in the same isolated maintenance worker, at the next read that needs the index or at the end of the turn. Every such read waits for it: the brain's MCP tools, pi's `brain_search`, `brain_context`, `brain_read`, `brain_list` and `brain_graph`, the shell, `brain_add` planning, and the server's `/api/brain/search`, `/list`, `/stats`, `/briefing` and `/api/graph/*` routes. When the update fails, the read is refused with the committed paths and the error instead of returning stale results, `brain_add` refuses with `index_stale`, `/api/*` answers `503` with `code: "index_stale"`, and the paths stay queued for the next try. Activity records each outcome as a `brain_application_index` event after the application it follows.

  `BackendBridge` gains optional `awaitIndex(toolName)`, which the Claude and pi backends await before admitting every tool. `indexAll` in `@schlessera/brain/internal` accepts `paths` for a targeted run that leaves the index as a fresh build would. The standalone `brain add --json` keeps its synchronous `indexed`.

- aeaaf77: Pass each app's resolved exec wrapper through backend construction, runtime
  probes, Claude SDK workers and Pi tools. Explicit empty host configuration
  disables the optional wrapper; standalone callers omitting it retain the
  ambient fallback at the existing turn and tool-spawn boundaries.
  Pi workers see each configured helper file, and only that file, in ordinary and
  restricted views; a wrapper or killer that is not a regular file is refused
  before any relay or worker starts, as is a nonregular wrapper for an ordinary
  Claude worker.
- 1135899: Agents on both backends can read shared reference source and use managed worktrees. Two new bridge tools, `reference_source` and `reference_worktree` (`request`, `access`, `renew`, `release`, `list`), share one strict contract in `@schlessera/brain-ui-sdk/tool-contracts` and stay in every interactive session's fixed roster; a turn without a host handler refuses the call. The host binds principal, turn and worker generation itself, and a result reports a path only where this turn's workers can reach it. Governed and strict turns now bind the public and principal's private source views read-only under `/tmp/brain-reference/`; before each bind, every source whose validation lapsed is validated again, and one that fails is withheld until a request validates it, and the app enables worktree generations whenever a reference pool exists. The native manager gains `poolView`, which opens a view's directory before its first publication.
- 3f68a36: Propagate configured and runtime main-model identity into interactive and voice journal/governance attribution, preserving earlier unknown-model event snapshots and rejecting stale active-turn bindings.
- caae12d: Add the supported metadata-only `@schlessera/brain/storage` host reader, which never executes Git or repository configuration, and human-only bounded Storage inventory and reference inspection, with explicit store ownership, deduplicated object and capacity observations, partial coverage, configured backup roots, and backend-owned transcript metadata. This foundation does not register a Storage pane or execute cleanup.

  Provide bounded cached subtree projections and server-side search/sorting for
  Storage charts and equivalent lists, with separate object-union area and subtotal
  evidence so aliases do not inflate a chart.

- 6099bdf: Record the first main request's cache-read/write counters and hash-only assembled
  prefix fingerprints for each conversation turn. Activity detail exposes suspected
  resumed cache breaks and changed components; runtime stats aggregate retained
  diagnostic evidence with explicit unknown coverage. Helper and child usage cannot
  replace the main receipt, and fingerprints do not claim provider cache hits.
- b9805a4: Allow a trusted host to supply an already-prepared turn egress proxy to the ordinary Claude turn runner, retaining native startup settings and checkpoint identity checks before host-held OAuth inference.
- fb80840: Restore approval-free governed native writes and keep strict/voice native tools registered with enforced call-time refusals.
- 790d593: Retain literal provider-policy folder topology in newly admitted governed workers and in native host publication. Shared writers inherit active peer folder plans across policy removal. Existing roots and ancestors resist rename or replacement while contents and permitted siblings stay writable. These primitives do not activate inference routing or establish complete protected-data isolation.
- 8f7430c: A session that ingests untrusted content now runs under tighter rules for the rest of the session. WebFetch/WebSearch and pi web results, reads under `.brain-ui/inbox/` or `workspaces/`, results from any MCP server other than brain-kit's own, and fetching or unclassified Bash calls record the session's first `taint` governance event. While tainted, every outward action asks for approval even when `outward.allow` matches, and its `outward_action` event says `tainted: true`. On the turn egress proxy, any connection other than the inference relay also taints the session, and a tainted session's new connections reach only `taint.egress.allow` and hosts the session already contacted; refusals are `egress_denial` events with reason `taint_allowlist`. Turns without the proxy keep their network, and the capabilities note says tainted egress is not enforced there.
- 8822aed: Keep interactive tool schemas stable across posture, strict fallback and temporary host capability changes. Refuse unavailable calls before privileged handlers or approval cards, preserving voice and sandbox authority.
- 79bab30: A strict, voice or autonomous turn now sees its own applications in the same turn (#2848). Its worker reads a turn data tree at `/tmp/brain-worker-data`: the documents as the turn started plus every change the turn's host applications committed, with a search index the server brings up to date before the next search. `brain` commands in either shell, Claude's `brain` MCP server and pi's brain tools, `read_file`, `grep`, `brain_read` and shell use it as their data root, while `brain.config.ts`, modules and module settings still load from the frozen view at the brain path. A peer's change made during the turn does not enter it. Admission copies the startup documents into the tree and seeds its index (about 0.1-0.4 s on 2,000 notes).

  Claude's `Read`, `Grep` and `Glob`, and shell commands that name the brain path, still see the turn-start bytes. A Claude `Read` of a file the turn changed is refused and names `mcp__brain__brain_read`, which reads the current version.

  A provider-restricted turn's own applications now reach its private search index too (#2846), and no masked document does: a change enters only if its path is outside the masked folders, neither its result nor its base declares a type the recipient may not see, and its base is what the turn could already see, never a peer's. Such a turn's `brain_add` plans on its own data tree and index, in a masked worker. The private index is now read-only to the agent: `brain index` and `brain` CLI captures inside a masked turn fail, and the server keeps it current instead.

  Core maps a worker's `BRAIN_WORKER_CONFIG_ROOT` back to its `BRAIN_WORKER_DATA_ROOT` during root discovery, and readers there retry `SQLITE_READONLY_RECOVERY` and `SQLITE_BUSY_RECOVERY` a bounded number of times. `@schlessera/brain/module` exports `configurationRoot(root)`; jobs scoring reads `settings/jobs.json` and its criteria document through it. `BackendBridge.awaitIndex` takes the tool's input as an optional second argument.

- 086db5b: On hosts with managed native storage, run governed and strict Claude turns on their own turn egress proxy and the host inference relay by default. Every connection becomes a governance event, policy limits apply, and a connection to an outward host waits for approval unless the tool call in progress was classified as a read or an approved outward action to that host. The capabilities note states recorded egress only for a worker actually routed through the proxy. Elsewhere those turns keep their current network, and `runtime.workerHost.governed.egress` on `GET /api/status` says which applies.

  The relay forwards to the server-selected route (a profile's `baseUrl`, else `ANTHROPIC_BASE_URL`). A custom origin may receive the host's Claude login only when `BRAIN_UI_CLAUDE_OAUTH_ORIGINS` lists it exactly. **Migration:** if a subscription profile or `ANTHROPIC_BASE_URL` points Claude at a custom origin on a host with managed native storage, add that origin to `BRAIN_UI_CLAUDE_OAUTH_ORIGINS`, or those turns are refused before their prompt is sent.

  A model-discovery cache entry in the brain no longer supplies a profile's `baseUrl`, credential variable names, model aliases or tools; only the fields discovery itself writes are read back.

- 7d1a31d: Run qualified workers under a distinct host identity with authenticated supervision, retained bounded mounts and cancellable private-file recovery.

### Patch Changes

- 2d21e91: A separate-UID worker's identity broker is now also closed off the event loop after an asynchronous launch has returned: when a turn releases the worker's last runtime-state or turn-temp handle, when the worker exits holding none, and after a failed supervision. The hosted server no longer stalls `/api/health` and WebSocket pings at the end of such a turn. Both backends await the close before they release the turn's storage reservation. A close the supervisor cannot confirm keeps the reservation charged and can be retried, and a worker's exit holding no handle now reports that refusal instead of dropping it. The synchronous launch is unchanged.
- 2fe4005: Keep the hosted server answering while a worker's pipes are created and while a Claude turn prepares its own sandbox. The asynchronous worker probe, agent launch and maintenance launch and run now await `mkfifo` for their stdio and status channels instead of blocking on it, and a Claude turn whose host supplies no worker sandbox awaits its scratch area's git check before building its options. The synchronous forms, the FIFO modes, the unlink-before-launch boundary, the resolved sandbox and every refusal are unchanged.
- e75f9af: Preserve accepted host cancellation when Claude releases a delayed SDK result. Cancelled terminals retain reported usage, clear error-only details, and wait for worker cleanup before emission.
- f33358e: Restore the Claude package's Node import by loading Bun FFI only when its native inference guard is selected, while retaining fail-closed native input checks.
- cf70a33: Retain Claude-generated session titles while attributing measured title-helper usage separately from main-conversation and cache diagnostics. Reconcile supported OTLP receipts within the existing cumulative accounting transaction so helper spend appears once, preserve unmatched usage as unattributed, and respect configured operator telemetry and opt-outs.
- 3b3485e: A Claude turn now settles only after its session's native file observation saves have. A new session's first save is still queued without blocking the stream, but the turn's cleanup waits for it, so nothing is still writing host observation storage once the turn has returned. `NativeFileVersions` on the internal entry gains `settled()`.
- f178a59: Report Claude subscription usage-limit stops as rate-limit failures in live turns and history replay.
- b63276f: Non-envelope Claude workers no longer import operator shell startup configuration (#2984). Their HOME is a fresh, empty, read-only mount, separate from the writable runtime-state tmpfs at CLAUDE_CONFIG_DIR. This covers successful shell snapshots and the CLI's login-shell fallback. Writes to `~/.npm`, `~/go`, `~/.cargo` and other HOME paths still fail with EROFS; they cannot consume transcript/credential storage or be misreported as runtime-state exhaustion. Credentials and config are resolved from the original environment before the HOME override and retain their existing preparation and persistence. The original host home stays read-only at its original path with the same profile masks; per-turn XDG storage and restricted-envelope behavior are unchanged.

  Rc-file masking was measured first with the real CLI. It preserves implicit Git config reads for fixed existing files, but a read-only bind remains a live view: a previously absent profile created by the host after enumeration leaks into both the snapshot and login fallback. Binding over the absent path up front fails with EROFS, and a startup symlink can redirect the mask onto another config file. The maintainer's empty-HOME fallback is therefore retained. Image-owned system startup files remain out of scope.

  Commands that found operator configuration through `~`, including `~/.gitconfig`, `~/.npmrc` and `~/.netrc`, must use an explicit path where the profile exposes it. Core's default `~/.local/bin` and geo's default cache/admission paths now resolve under the empty read-only HOME. Existing operator-home geo caches are no longer found implicitly; a geo cache miss refuses before any request, and no private per-worker admission state is created. Use the existing explicit configuration/environment facilities for other home-derived paths.

  Non-envelope launches also discard `BASH_ENV`, `ENV`, `ZDOTDIR`, `SHELLOPTS`, `BASHOPTS` and exported `BASH_FUNC_*%%` functions, including explicitly admitted values. Tools and variables previously supplied by a shell profile must come from the server's configured PATH and admitted environment. RTK continues to exclude the original host home when runtime HOME differs. The sandbox note describes Claude's empty read-only HOME, pi's original read-only HOME and the real host home's profile masks.

- 933286d: Refuse background Bash tasks that cannot outlive a turn's worker, with foreground retry guidance. Hide native runtime task notifications from user-message history while preserving genuine user text and image attachments.
- fab1c37: A Claude turn's own abort, such as an autonomous turn yielding at its checkpoint, again reaches a running worker only through the Agent SDK's close, which gives the runtime its grace period to finish its last request. Since the worker's probe and launch moved behind the deferred spawn, that abort had killed the worker at once, so a held continuation request could go unaccounted.
- 9a3af9b: Resolve inference credentials per dispatch and serialize host OAuth access with credentialed maintenance through a crash-safe kernel lock.
- c06dbb4: Preserve Bash commands when optional RTK availability cannot be established in the actual Claude worker, and avoid sharing availability probes across worker environments.
- 1794e72: Keep the hosted server answering while native file observations and the Claude transcript archive's daily scan marker are written to a loaded disk. Saving and restoring a session's native file observations, including creating their storage directory, now waits on the file system off the event loop. Saves land in call order, and each native read or write still waits for its observation to be durable before it proceeds. The archive's scan marker is written the same way, and concurrent sweeps in one process still scan once. File and directory fsync, atomic replacement, the private modes, the redirect and alias refusals and the refusal of a write whose observation cannot be saved are unchanged. `NativeFileVersions` on the internal entry now returns promises from `restore` and its recording methods.
- a9602c8: Prepare a bounded host-only Claude stored-login OAuth resolver with atomic credential refresh and offline compatibility guards. Ordinary worker authentication remains unchanged pending complete relay qualification.
- 066107c: Put the brain's installed CLI first on governed and strict interactive workers' PATH, matching maintenance workers, and explain installation in the sandbox note when it is missing. Restricted autonomous environments retain their fixed PATH.
- 4e0fbb6: Allow the ordinary Claude spawn adapter to consume a host-prepared inference transport without copying the native credential store into worker state.
- a90490e: Carry an explicitly prepared host inference transport through ordinary Claude SDK turn assembly while preserving subscription and per-use permission checks.
- 0125555: Preserve runtime-written provider transcript entries across turns. Store promoted
  answer-link display mappings and authoritative Pi application receipts in host-owned
  replay metadata so history retains promoted links and receipts without changing
  prior model text or tool results. Recover only missing results for runtime-written
  Pi calls after the worker exits; direct server applications create no provider entry.
- 775cd1b: Retain native file observations in host-private session storage so resumed Claude and Pi turns refuse stale writes after a backend restart. Interrupted reads and missing legacy observation records require a genuine reread before writing; fully tracked sessions retain the existing never-read behavior.
- 9506026: Keep interactive Claude request prefixes stable when the brain repository changes by disabling built-in git status and commit/PR instructions for both API and subscription turns. Project CLAUDE.md guidance remains available.
- 3cc0a60: Suppress RTK's missing-hook installation warning in Claude workers and Pi bash children, where the host already rewrites shell commands. Preserve command errors and exit status.
- 965578d: Use completed response receipts for resumed Claude turns instead of the runtime's session-cumulative cost and model usage. Retain newly observed unstreamed usage separately and once in Activity and session totals, with explicit unknown attribution and partial coverage after missing history or counter rollback. Model identifiers retain their own counters across response snapshots and persisted reconciliation, including names that match inherited JavaScript properties.
- 25899b1: Remove the unused child-only exec-wrapper spawn adapter. Ordinary turns continue to use the isolated worker launcher, including optional exec wrappers and worker-owned cancellation.
- 88012cf: A Claude or pi agent turn, a pi worker whose initialization or start callback was refused, and a streaming maintenance launch now finish only once every descriptor on their worker's stdio FIFOs is closed in the server, or after the 5 second bound of the worker's `released()` (#2863). Bun closes its own duplicates of those descriptors later, on its thread pool, so on a busy host a finished turn could report itself done with them still open. A streaming launch keeps its output slot and writer gate until then, but reports the worker's exit as before: a caller that reads the streams only after the exit is not held up. A scheduled job run through the host boundary ends only once its launch has settled, so the writer gate is free before the job's host closes its database. The worker's stdin is now closed once it has exited.
- 8d06beb: Share inference relay admission, byte limits and audit with the turn egress proxy, and require exact host authorization for Claude OAuth inference recipients.
- b192ca0: Changed: the hosted server commits turn-journal, Activity and native-lease SQLite writes on a write worker thread at `synchronous=FULL`, in submission order; the event loop awaits each commit instead of blocking in its fsync (#2814).
  Changed (breaking for direct `TurnJournal` callers): journal writes that callers wait on (`bindSession`, `writeOperation`, Claude memory persistence, revert reservation, retained-version leases and retained streams) are asynchronous; `writeOperation` takes statements, and the journal exposes `ready` for its startup recovery.
  Added: `StartTurnRequest.persistClaudeMemory` may return a promise; the Claude backend awaits it before persisting the next note or ending the turn.
- 55dbf1c: Retain session-stable prompt appends and deliver changed host facts in owned new tail context, preserving user history and unknown device capabilities.
- c452cf1: Keep the hosted server answering while the remaining worker checks run. A Claude turn now claims its session at once and then awaits its worker host probe, and a Claude worker's probe and bubblewrap launch are awaited behind the deferred spawn instead of inside the SDK's synchronous callback. A separate-UID worker's exit is polled without blocking, and so are the separate-UID maintenance launch and the scratch mask's git ignore check. The checks, their order and their refusals are unchanged: a refused probe still rejects the turn and leaves no turn behind, and a worker that does not start still names the turn's failure with its own error.
- 1faf79c: Governed and strict turn workers no longer receive the `brain` CLI's provider keys (#1666). A worker keeps only its own inference credential where the host does not relay it, plus any name an operator admits through `BRAIN_UI_SUBPROCESS_ENV_EXTRA`. `GEMINI_API_KEY`, `OPENAI_API_KEY`, `TYPESAFE_API_KEY` and the other provider credentials stay on the host. The brain's `.env*` files were already unreadable in these workers, and now there is a test for that.

  A `brain` command that needs a withheld key names the provider and the key, and falls back where it can. `brain search` returns keyword results, `brain index --embeddings` builds a keyword index, and an enabled `jev` reranker keeps lifecycle order. `brain process`, `brain image` and `brain video watch` refuse, because the built-in providers' own missing-key errors name a withheld key too. Each notice ends in a `[provider_unavailable …]` token. The worker learns which keys it lacks from the new `BRAIN_WITHHELD_KEYS` variable, which holds names only. The server records each token in a tool's result as a `provider_unavailable` governance event, at most 20 per turn. The capabilities note now says that secrets are hidden and names the keys a worker keeps.

  To keep the old behaviour for a key until the metered relays land (#1673), admit it explicitly with `BRAIN_UI_SUBPROCESS_ENV_EXTRA`. Outside a worker, a brain without keys behaves as before.

- Updated dependencies [e1b8980]
- Updated dependencies [c60f956]
- Updated dependencies [bddd0a4]
- Updated dependencies [1f032f9]
- Updated dependencies [2d21e91]
- Updated dependencies [2fe4005]
- Updated dependencies [603a754]
- Updated dependencies [caae12d]
- Updated dependencies [4349af3]
- Updated dependencies [cf70a33]
- Updated dependencies [3b3485e]
- Updated dependencies [b63276f]
- Updated dependencies [7eedceb]
- Updated dependencies [07bf0ee]
- Updated dependencies [04a6595]
- Updated dependencies [d2bb3b3]
- Updated dependencies [11239d6]
- Updated dependencies [8fc9663]
- Updated dependencies [fb219e0]
- Updated dependencies [39d16cb]
- Updated dependencies [0316ccf]
- Updated dependencies [1977f52]
- Updated dependencies [d3a49c1]
- Updated dependencies [498270f]
- Updated dependencies [800d965]
- Updated dependencies [8351c98]
- Updated dependencies [aeaaf77]
- Updated dependencies [9a3af9b]
- Updated dependencies [4ba50d8]
- Updated dependencies [bde209b]
- Updated dependencies [5e6446a]
- Updated dependencies [cf25c12]
- Updated dependencies [498a601]
- Updated dependencies [ff70ec1]
- Updated dependencies [f3c6fdc]
- Updated dependencies [477c8f7]
- Updated dependencies [62cb35c]
- Updated dependencies [1135899]
- Updated dependencies [ea4c76c]
- Updated dependencies [c06dbb4]
- Updated dependencies [d6a07c4]
- Updated dependencies [c89045b]
- Updated dependencies [b2f2f25]
- Updated dependencies [abf5b3e]
- Updated dependencies [85873db]
- Updated dependencies [07bf0ee]
- Updated dependencies [00a583b]
- Updated dependencies [e261d53]
- Updated dependencies [3f68a36]
- Updated dependencies [9bebef7]
- Updated dependencies [5322d30]
- Updated dependencies [69151ca]
- Updated dependencies [b70d422]
- Updated dependencies [1794e72]
- Updated dependencies [d9ac37b]
- Updated dependencies [9f930f6]
- Updated dependencies [046b6ae]
- Updated dependencies [5b34b6f]
- Updated dependencies [498270f]
- Updated dependencies [49c8b1d]
- Updated dependencies [5600c72]
- Updated dependencies [caae12d]
- Updated dependencies [066107c]
- Updated dependencies [6099bdf]
- Updated dependencies [d85a649]
- Updated dependencies [6470786]
- Updated dependencies [ce3345b]
- Updated dependencies [a90490e]
- Updated dependencies [b9805a4]
- Updated dependencies [0125555]
- Updated dependencies [19b43c6]
- Updated dependencies [8823a28]
- Updated dependencies [d9f4405]
- Updated dependencies [1c5666e]
- Updated dependencies [918b34a]
- Updated dependencies [c164899]
- Updated dependencies [61399d1]
- Updated dependencies [775cd1b]
- Updated dependencies [613f1bd]
- Updated dependencies [498270f]
- Updated dependencies [3cc0a60]
- Updated dependencies [caae12d]
- Updated dependencies [650caaf]
- Updated dependencies [f62ce30]
- Updated dependencies [9c52e8c]
- Updated dependencies [e7c037b]
- Updated dependencies [965578d]
- Updated dependencies [cb5db6e]
- Updated dependencies [790d593]
- Updated dependencies [335ee04]
- Updated dependencies [02c74a3]
- Updated dependencies [1ba7673]
- Updated dependencies [8f7430c]
- Updated dependencies [a19ce13]
- Updated dependencies [8d06beb]
- Updated dependencies [b192ca0]
- Updated dependencies [8822aed]
- Updated dependencies [55dbf1c]
- Updated dependencies [8476426]
- Updated dependencies [25a97da]
- Updated dependencies [caae12d]
- Updated dependencies [caae12d]
- Updated dependencies [2d86dc5]
- Updated dependencies [d6ad60a]
- Updated dependencies [1411f0c]
- Updated dependencies [79bab30]
- Updated dependencies [086db5b]
- Updated dependencies [9b8239d]
- Updated dependencies [c452cf1]
- Updated dependencies [6492291]
- Updated dependencies [9423920]
- Updated dependencies [1faf79c]
- Updated dependencies [7d1a31d]
  - @schlessera/brain-ui-sdk@0.44.0
  - @schlessera/brain-common@0.44.0

## 0.43.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.43.1
- @schlessera/brain-common@0.43.1

## 0.43.0

### Minor Changes

- 4af7b2f: Replace repeated whole-brain journal and worker input copies with managed Btrfs checkpoints and changed-only retained history. Hosted apps now require a qualified native storage service and explicit finite volume capacity; unsupported storage refuses with setup guidance instead of a copy fallback. The retained history limit remains 10 GiB and staged worker outputs keep their existing allowance.

### Patch Changes

- Updated dependencies [4af7b2f]
  - @schlessera/brain-ui-sdk@0.43.0
  - @schlessera/brain-common@0.43.0

## 0.42.1

### Patch Changes

- Updated dependencies [b6f9060]
  - @schlessera/brain-ui-sdk@0.42.1
  - @schlessera/brain-common@0.42.1

## 0.42.0

### Minor Changes

- 52cbd1d: Enforce admitted command deny and confirmation policies in both interactive adapters, recheck approved edits, and retain attributed rule receipts after Activity detail pruning.
- 8b4fbdc: Give each hosted worker a private, filesystem-limited turn-temp tmpfs,
  defaulting to 256 MiB, with whole-lifetime aggregate admission shared by both
  backends. Keep XDG writes inside it and real HOME read-only; retain a directory
  descriptor so linked deliverables can still be promoted after exit.

  Add the `turn_temp` tool for usage and scoped purge, preserving output-linked
  files unless named paths explicitly force their removal. Record purge governance
  events and explain the allowance, 80% warning and out-of-space recovery in the
  sandbox note. Add host overrides `BRAIN_UI_TURN_TEMP_BYTES` and
  `BRAIN_UI_TURN_TEMP_BUDGET_BYTES`; unavailable capacity refuses as
  `worker_state_busy` with Retry.

- 857ab01: Enforce per-turn tool-call, wall-time, observed changed-path and write caps through the existing worker lifecycle and shared journal observations. Interactive turns freeze for a finite, once-per-dimension Continue or Stop decision; the free-space floor and true voice remain Stop-only. Retain scoped decisions, interruption/recovery receipts and truthful observation coverage in the existing turn disclosure and expose actual limits in This chat. Independent host deadlines and resource/storage limits remain binding.
- 5876df6: Restore direct writes for ordinary hosted turns with the governed profile while keeping policy and runtime configuration protected. Strict remains opt-in and autonomous workers retain their restricted permissions. Snapshot consumers run configuration from immutable startup views, with validated maintenance output publication and separate persistent write areas. Report the profile, protected paths and shared-uid limits in host status and the agent context; reconcile and incrementally index governed turns on completion.

  Bound immutable inputs and publication copies in a separate admitted 256 MiB output-staging tmpfs by default, with validated host overrides, Retry on busy admission and ENOSPC on overflow. Capture file-browser ignore bytes without copying unrelated repository data.

  Require the operational database and private server state outside the brain for every hosted profile. Refuse invalid layouts at boot with named migration guidance and matching status diagnostics, preserving the worker masks. Hosts must install util-linux nsenter and allow setns in the namespace seccomp profile for bounded staging.

  Revalidate complete startup inputs, retain native-write path locks through staged publication, preserve peer-created output names, and handle publication refusals without unhandled worker lifecycle rejections.

  Refuse database, WAL/SHM and private-state aliases exposed inside the brain by hardlinks or bind mounts, including new database paths beneath mounted state parents. Preserve valid outside-only aliases and mask resolved database, token and quarantine targets.

  Release staging and writer-gate admission even when private output modes prevent publication. Finalize directory permissions after children, rechecking held/visible identity and temporary mode while retaining peer updates and processing remaining directories after an error. Keep host Git transport free of brain mounts; local sync uses frozen inputs and validated output publication.

  Preserve private turn-temp capacity for in-memory hosts, reject private-state descendant inode aliases, and retain publication parent handles so peer permission changes do not strand unaffected child modes.

- a8fbaa3: Report refused Claude worker-state copy-out as `worker_state_save_refused`, preserving actual turn usage, host cancellation and exhaustion precedence. Show an incomplete-save card with scoped Retry and disclose that retry does not recover unsaved transcript or agent memory.
- 966bed8: Bound maintenance temporary storage separately from agent turn temp and output staging. Add validated command and aggregate limits, cross-process admission and maintenance-only nested-usernamespace enforcement while preserving the separate Git transport boundary.
- 2151826: Show a dismissible saved-state warning at the existing 75% threshold using the
  backend's actual admission measurement. Preserve its age, dismissal across
  reloads, changed-allowance invalidation, quiet history, voice and focus behavior,
  and the existing reviewed continuation. Add optional result/history observations
  and provider allowance metadata without changing capacity or admission.
- 857ab01: Enforce admitted turn, conversation and UTC-day list-price inference budgets using completed response receipts, retained Activity usage and unknown-price token fallback. Share measured limits and once-only warnings with the existing turn disclosure; preserve partial work and reviewed conversation handoff on a named budget stop.
- 857ab01: Refuse native file writes when a file's bytes changed since that live session read it. Preserve actual read-version truth, including Claude's cached unchanged-read responses, and keep Pi's observations across ordinary per-turn worker launches. Paths never read by the session remain writable. Read observations are held by the running backend and are not restored after a backend restart.
- f5433b3: Require existing per-use approval for visible outward commands in interactive turns, preserve force-push and voice refusals, and retain irreversible admission receipts in the turn journal. Explicitly disclose opaque HTTPS-script and unavailable outward MCP descriptor coverage.
- f5433b3: Add validated hosted policy proposals with explicit exact-base approval, retained same-request receipts and read-only policy settings. Voice and autonomous tools and worker policy-write restrictions remain unchanged.
- c41f173: Each Claude worker now gets its own private, size-limited tmpfs for its runtime state (#1625), so parallel sessions no longer share, and run out of, the host's `/dev/shm`. The allowance is 64 MiB per worker by default (`BRAIN_UI_WORKER_STATE_BYTES`). Before a worker launches, its whole allowance is reserved against a server budget, which defaults to the allowance times `MAX_CONCURRENT_SESSIONS` and can be set with `BRAIN_UI_WORKER_STATE_BUDGET_BYTES`. Invalid values stop the boot with the variable's name. The server copies the conversation in before the runtime starts and copies validated transcripts and memory out after the worker's namespace is gone. Nothing is left behind if the server dies.

  Two new first-party failure classes, both registered in `FIRST_PARTY_FAILURE_CLASSES`, get their own cards. `worker_state_busy`: the budget is held by running conversations; the turn is refused before launch, nothing is sent, and Retry runs it. `worker_state_exceeded`: the turn filled its allowance; it ends as this failure even if the runtime finished its answer, because the rest was not saved. A conversation whose saved state does not fit the allowance stays `session_too_large`; the old 128 MiB bound is gone. Claude workers need bubblewrap 0.7 or later.

  Agent memory written during a turn is now kept (#1626): new or changed `memory/*.md` notes are persisted with the same alias, size and concurrent-change checks as transcripts. A note another conversation changed meanwhile is refused alone and named, and nothing is deleted.

- 02d4eb0: **Breaking (MCP contract):** an unranged `brain_read_base` on a document too large for one tool result (over 40,000 JSON-escaped characters) no longer returns `content`. It returns the base hash, the size and the first page of lines with a paging hint, so the Claude Agent SDK no longer spills the result to a file where the hash cannot be reached. To get the whole text, read the pages in turn with `offset` (and `column`). Documents within the budget still return `content`.

  `brain_read_base` now puts `expectedBaseHash` first and adds `bytes` and `lines`. It also accepts optional `offset`/`limit`/`column` to page through a document; `limit: 0` returns only the hash and size. Every result carries the hash of the whole document, so the write tools' base guard is unchanged.

- 6377291: A file the agent links in turn temp (`$BRAIN_WORKER_SCRATCH`, `/tmp` or a write under `$HOME`) no longer becomes a dead link when the turn ends (#1655). Once the worker has exited, the backend copies each linked file into `.brain/scratch/turns/<turnId>/` and the saved answer links the copy, with nothing shown in the chat. The copy follows no symlink, refuses hard-linked files and directories, and is bounded at 128 MiB per file, 256 MiB and 64 files per turn; a refused file keeps its original link. Every copy and refusal is stored as a `promotion` or `promotion_refused` governance event (`GET /api/governance/events`). Turn temp is the worker's private, size-limited `/tmp` tmpfs. The server retains a directory descriptor into that filesystem so linked files can be promoted after the worker exits; this does not use a host-created `/dev/shm` staging directory. For backend authors, `StartTurnRequest.turnId` passes the host's turn id, and `BackendActivityEvent` gains the `promotion` and `promotion_refused` variants.
- 2b196b3: Every agent worker now runs under resource limits, so one runaway turn cannot exhaust the host (#1660). `prlimit` sets the process, per-process memory (`RLIMIT_DATA`), file size and open file limits inside the worker before the agent starts. Where the server runs alone in a delegated cgroup v2 subtree, such as a systemd unit with `Delegate=yes`, each worker also gets its own cgroup with `memory.max`, `pids.max` and `cpu.max`. The defaults are far above normal use: 4096 tasks, half the memory the server has (physical memory, or a lower cgroup cap above it), 16 GiB per file, 65536 open files and all CPUs but one. `BRAIN_UI_WORKER_LIMITS` overrides them, for example `memory=8GiB,pids=2048,cpu=2`. A host without `prlimit` (util-linux) now refuses agent turns and names that requirement. `GET /api/status` reports each limit as enforced or absent, with the reason, under `runtime.workerHost.limits` (`WorkerLimitsStatus` in `@schlessera/brain-ui-sdk/protocol`). The agent is told the same limits before it starts. A cgroup limit hit is recorded in the run's Activity next to the step that caused it. A limit that ends the worker fails the turn with the new first-party class `worker_resource_limit`, which names the limit. Backends report hits through the new `resource_limit` activity event.
- b8862b3: Give hosted agent turns verified persistent scratch and workspace areas (#1626), now integrated with the 0.42.0 profiles. Governed is the interactive/voice default: ordinary brain files are writable except protected paths, and scratch/workspaces use their canonical destinations. Strict keeps an immutable read-only execution view and writes private copies at `/tmp/brain-worker-areas/scratch` and `/tmp/brain-worker-areas/workspaces`, with validated publication after exit; links use the canonical brain destinations. Scratch is created when missing and refused when redirected by a symlink or not gitignored; an existing workspace remains unavailable when its boundary cannot be verified.

  There is no agent HOME overlay. Host home is read-only and may be masked by the resolved profile; fresh XDG directories live in size-limited turn temp. The generated note states the actual profile, writable paths and output-link rules. CLI read-only refusals name the scratch route, and scratch serving/pruning uses descriptor-safe operations on Linux. Autonomous turns retain their restricted envelope.

### Patch Changes

- bdb1d6d: The server no longer runs the brain's own code, the `brain` CLI or git against the brain in a host process wherever a governed turn could have changed it (#1648). Capture planning and the index refresh behind `brain_add`, every server-spawned `brain` command, the streamed sync, cron jobs and git's ignore checks run in a maintenance worker instead: the same bubblewrap launcher, with the brain writable, the host read-only, and `/run`, `/var/lib`, the home directories and the UI database's directory masked. A malicious `brain.config.ts` import, `bunfig.toml` preload, `.env`, git include or symlinked ref therefore runs only inside that sandbox. Work a turn waits for runs without credentials or network and holds the brain's new writer gate shared; credentialed work (sync, reindex, capture, module actions) holds it exclusively and waits for running writers. Boot, and the cron runner before each job, quarantine any protected file a governed turn left behind after an unclean stop, beside the UI database.

  `GET /api/status` gains `runtime.workerHost.governed`: whether the `governed` profile can run, why not (`server_cwd_in_brain`, `database_in_brain`, `worker_host_unavailable`), and whether the brain's code runs in workers or on the host. A server started from inside the brain reports `governed` unavailable. The generated crontab now starts every line with `cd /` and the cron runner gives each job the brain as its working directory; regenerate the crontab on upgrade. The brain's CLI must be installed inside the brain (`node_modules/.bin/brain`), not linked from a home directory. The Claude runtime version probe now runs outside the brain.

- 3212c7d: Scope Claude worker state to the resumed conversation, reserve tmpfs headroom before copying, and offer a reviewed handoff when a session is too large. Automatically archive idle transcripts after 30 days and restore archived history and resumes transparently. Refuse oversized pi sessions before launch with growth headroom and classify snapshot overflow as `session_too_large`. Register `session_too_large` in `FIRST_PARTY_FAILURE_CLASSES`, so a reviewed report keeps the class.
- acec591: Preserve all first-party failure classes in reviewed failed-turn reports through the shared FIRST_PARTY_FAILURE_CLASSES SDK registry. Unregistered third-party classes still report as unknown. The additive SDK export ships in a minor release (#1619).
- Updated dependencies [f58ef21]
- Updated dependencies [52cbd1d]
- Updated dependencies [8b4fbdc]
- Updated dependencies [857ab01]
- Updated dependencies [5876df6]
- Updated dependencies [a8fbaa3]
- Updated dependencies [bdb1d6d]
- Updated dependencies [dd3bf90]
- Updated dependencies [6f74aaa]
- Updated dependencies [966bed8]
- Updated dependencies [a948934]
- Updated dependencies [2151826]
- Updated dependencies [857ab01]
- Updated dependencies [857ab01]
- Updated dependencies [f5433b3]
- Updated dependencies [185803c]
- Updated dependencies [f5433b3]
- Updated dependencies [c41f173]
- Updated dependencies [ea12d65]
- Updated dependencies [f5433b3]
- Updated dependencies [857ab01]
- Updated dependencies [08b45c4]
- Updated dependencies [52cbd1d]
- Updated dependencies [02d4eb0]
- Updated dependencies [3070884]
- Updated dependencies [67a48ca]
- Updated dependencies [1283ca4]
- Updated dependencies [52cbd1d]
- Updated dependencies [3212c7d]
- Updated dependencies [f5433b3]
- Updated dependencies [857ab01]
- Updated dependencies [acec591]
- Updated dependencies [6377291]
- Updated dependencies [aa4e0f0]
- Updated dependencies [1c20df8]
- Updated dependencies [acec591]
- Updated dependencies [2b196b3]
- Updated dependencies [8da5c42]
- Updated dependencies [b8862b3]
  - @schlessera/brain-ui-sdk@0.42.0
  - @schlessera/brain-common@0.42.0

## 0.41.0

### Minor Changes

- d36cca7: Deliver messages sent during a running Claude turn into that turn, the way Claude Code does: the message reaches the model beside the next tool result, without interrupting the running step. The backend now declares `capabilities.followUp: true` and implements `followUp()`, so hosts send mid-turn messages live instead of queuing them as the next turn. A message sent while the final answer is being written runs before the turn ends, and the turn still ends on one `result` that counts both runs.
- 9a89d4a: Show configured profiles that cannot run now, with their reason, in the handoff sheet. `AgentBackend` gains an optional `listUnavailableProfiles()` returning `{ id, label, reason }`, with `reason` from the closed `PROFILE_UNAVAILABLE_REASONS` enum (`needs-credentials`). The Claude backend reports a profile whose required environment key is missing; pi lists every configured profile and omits the member. `GET /api/providers` gains an optional `unavailable` list beside `providers`, absent when empty: the runnable roster, routing and handoff resolution are unchanged, and the host drops any entry whose reason is not in the enum, so no key name or other backend text reaches a client. The handoff sheet's To list shows these profiles on other backends after the runnable ones, disabled and reading `needs credentials`; they cannot be chosen.
- 825cd04: Breaking (pre-1.0, ruled on #343 question 1): package entry points now export only the supported API. Names that only brain-kit's own packages used moved to `/internal` entry points, which have no compatibility guarantee and need the same lockstep version: `@schlessera/brain/internal` (path-safety, scratch, generated-region, taxonomy, context and write helpers, in addition to the existing native-handle helpers), and the new `@schlessera/brain-scrape/internal`, `@schlessera/brain-render-template/internal`, `@schlessera/brain-ui-kit/internal`, `@schlessera/brain-ui-server/internal` and `@schlessera/brain-ui-sdk/internal/client`; `@schlessera/brain-ui-sdk/internal` and `@schlessera/brain-backend-pi/internal` gain entries. Other incidental exports were removed: core's database, indexing, ingestion, search, archive, audit, validation, skills-discovery and config-loading functions (use `@schlessera/brain/queries` for content-index reads), the modules' ledger, scoring, routing and database helpers, pi's runtime building blocks, Claude's model-discovery helpers, ui-sdk's per-kind block schemas, tone tables, classification and web-search internals, ui-server's route, cron, staging and keyterm helpers, ui-react's URL helpers and default-root singletons, and the link-policy duplicates on the ui-kit root (use `@schlessera/brain-ui-kit/links`). Every removed or moved name, with its migration path, is listed in `docs/decisions/public-export-boundary.md`. The supported surface includes every type reachable through a public signature; from 1.0, breaking it needs a major version.
- 98baa4c: Interactive answers are delivered with receipts (breaking for ask answers,
  #910). A host now settles an `ask_user`, `ask_user_list`, `ask_user_rank` or
  `ask_user_form` answer only when it carries a `submissionId`, and tells the
  sender what happened with an `ask_answer_receipt`. **Compatibility break:**
  an older client's answer, which carries no `submissionId`, is refused with an
  `ASK_ANSWER_UPDATE_REQUIRED` error and the question stays waiting. An updated
  client shows "Update needed" instead of answering a host that does not
  advertise `askReceipts`. Update the client and the host together. Tool
  approvals, dismissals, location and mask replies are unchanged.

  The wire protocol is revision 5. It adds `ask_answer_status`, `ping`/`pong`
  liveness probes, `server_hello.principalKey`, and the `askReceipts` and
  `liveness` capabilities. After `session_resume` the host re-sends that
  session's pending questions. On the Claude backend an ask's request id is
  now the model's `tool_use` id, so a card rebuilt from history answers the
  same request as the live one.

  `BrainUiClient` probes a foreground socket after 15 seconds without traffic
  and replaces it if no `pong` arrives within 5 seconds. It also abandons a
  connection attempt that has delivered nothing after 10 seconds, and exposes
  `checkLiveness()`, `setForeground()`, `supportsAskReceipts` and `hello`.

  In the chat UI, a request delivered twice, or after history, is one card.
  A submitted answer is saved on the device (IndexedDB), then sent. It shows
  as answered only on the host's receipt, and it is retried automatically after
  a reconnect or a reload. The queue holds up to 16 answers and 16 MiB for up
  to 24 hours. It is coordinated across tabs, and it is cleared at sign-out.
  Each card shows where its answer stands, with Cancel sending, Copy answer,
  Send as message, Edit and Try again where they apply. After Submit, focus
  moves to that status rather than to the composer.

- 6f06be8: Expose shared durable inbox tool contracts and eagerly attached first-party bridge executors. Reuse authorized store reads and compensated trusted intake, enforce current turn and budget-admitted origin scope, and require an exact approved session/Action binding for deterministic resolution. Voice and restricted turns refuse mutations; deferred discuss sessions remain disabled.
- 84b8e00: Run autonomous Claude and pi turns inside a restricted envelope. The worker gets a private network namespace with only loopback and an explicit read envelope instead of the host root, so it cannot read the host home, stored logins or the server's environment, and cannot reach the network, DNS or host Unix sockets. Inference leaves only through a server-owned relay socket that forwards the provider's inference routes to the profile's upstream and injects the server-held credential; the worker holds a placeholder. Restricted turns load no project settings, instructions, skills, hooks, MCP servers or pi extensions, and use only the server's instruction snapshot and enforced tool roster.

  Additive SDK surface: `AutonomousTurnOptions.containment: "restricted"`, `BackendCapabilities.restrictedAutonomous`, and an optional `supportsRestricted` argument to `assertTurnPosture`. `runAutonomousTurn` always requests containment and refuses a backend without the capability. A restricted turn refuses before any worker starts when the host cannot establish the envelope, when a Claude subscription profile has no `CLAUDE_CODE_OAUTH_TOKEN` (a stored login is never copied into the envelope), or when a pi profile has no API key for an Anthropic Messages or OpenAI-compatible provider. Interactive, voice and handoff-summary turns are unchanged. Nothing dispatches autonomous work in production yet.

- 90d83d8: Run every Claude turn inside the isolated worker and apply hosted PNG masks through the bounded server operation.
- 533c0a7: Add the live-conversation host contract (#957). `@schlessera/brain-ui-sdk/server`
  exports the experimental `LiveConversationProvider` seam with runtime
  validation, and the protocol gains the additive, negotiated `conversation_*`
  frames and `tool_resolution`. `createApp({ conversationProvider })` registers a
  provider beside dictation: the host admits work only on a client's semantic
  commit, runs it through the ordinary backend with the voice posture
  (new `StartTurnRequest.posture: "voice"`: Claude selects `VOICE_ALLOWED_TOOLS`,
  pi refuses the turn), never
  publishes a result for a cancelled, withdrawn or replaced request, and keeps a
  once-only permission announcement ledger across epochs. Clients that declare
  `toolResolution` learn whether a permission request was granted, denied,
  expired with its turn, or unknown. Legacy and rev-3 clients see no change.
  No provider adapter ships.
- 83585eb: Route hosted capture, update, archive and permitted Markdown edits through a bounded server-owned application boundary with current authority, policy/alias denial and exact base hashes. Add hosted structured tools, preserve voice capabilities and archive confirmation, and explain CLI refusals in read-only workers.
- 70275b9: Reject unknown fields at the block and item levels of new `show_block` suggestions calls, including unsupported item `tone`, in both Claude and pi. This is a breaking accepted-input tightening shipped as a pre-1.0 minor. Stored and replayed suggestions still discard unknown fields and render when otherwise valid; malformed payloads keep the generic fallback. Other block kinds retain their existing behavior.
- 361320f: Support Claude Haiku 5.5 through existing discovery and profile selection,
  including its five effort levels and the required Claude Code 2.1.293 minimum
  on start and resume. Upgrade the Agent SDK to the verified 0.3.293 / bundled
  2.1.293 pair, retaining explicit manual approvals and existing enforcement.
- 6f94538: Give restricted autonomous turns a versioned trusted instruction/tool prefix and an explicit SDK cache boundary. Keep per-item server context after that prefix in the user message, without ambient project instructions. Provider cache savings require a separately authorized measurement and remain unclaimed.

### Patch Changes

- 1caadca: Add `@schlessera/brain-common`, an internal-only package with no compatibility promise. Its `./internal/env` entry holds the environment descriptor core and `./internal/frontmatter` holds the cache-free `parseFrontmatter`. The packages that carried byte-identical copies of these files now depend on it instead. Environment and frontmatter parsing behave exactly as before, and every public export is unchanged. module-finance, module-jobs, module-travel and ui-server no longer depend on `gray-matter` directly.
- 02fd0b9: `@schlessera/brain-ui-sdk/server` now exports the helpers both shipped backends use, so a third-party backend can give the host the same behavior and security posture without reaching into `/internal`. The new names, all `@experimental` until 1.0: the bridge-tool handlers (`handleAskUser`, `handleAskUserForm`, `handleAskUserList`, `handleAskUserRank`, `handleGetCurrentLocation`, `handleQueryActivity`, `handleRequestImageMask`, `handleShowBlock`, with `ImageMaskHandlerOptions` and `LocationHandlerOptions`) and `BRIDGE_TOOL_POSTURE`; the exec wrapper (`wrapCommand`, `validateExecWrapper`, `EXEC_WRAPPER_ENV`, `EXEC_KILLER_ENV`); the subprocess environment filter (`filterSubprocessEnv`, `parseSubprocessEnvExtra`, `SubprocessEnvAudience`); the lock keys (`BRAIN_LOCK_KEY`, `bashLockKey`); `describeRetry`, `resolveThinkingLevel`, `assertLoadedSdk`, `rtkRewriteCommand`; and the bundled `DEFAULT_CONFIRM_BASH_PATTERNS`, whose entries may still change between releases. Their behavior is unchanged. They are no longer exported from the unsupported `@schlessera/brain-ui-sdk/internal` entry; first-party code imports them from `/server`.
- 7347c5d: Update the bundled Claude Agent SDK to 0.3.292 / Claude Code 2.1.292 for native Sonnet 5.5 support. Preserve manual approvals with an explicit default permission mode and remeasure native permission, credential, rewrite and enforcement behavior.
- 56cf3e3: Retain completed-response usage when restricted autonomous turns escalate or yield. Settle successful checkpoints using observed spend and a conservative allowance for any uncertain request, while preserving whole reservations for crashes and missing receipts.
- Updated dependencies [45326b1]
- Updated dependencies [637d2c4]
- Updated dependencies [9a89d4a]
- Updated dependencies [b0815ec]
- Updated dependencies [daf4546]
- Updated dependencies [1caadca]
- Updated dependencies [02fd0b9]
- Updated dependencies [825cd04]
- Updated dependencies [543231e]
- Updated dependencies [5416a22]
- Updated dependencies [98baa4c]
- Updated dependencies [75e79b6]
- Updated dependencies [18d5dde]
- Updated dependencies [6f06be8]
- Updated dependencies [84b8e00]
- Updated dependencies [368c318]
- Updated dependencies [90d83d8]
- Updated dependencies [ef479fd]
- Updated dependencies [d2436b8]
- Updated dependencies [56cf3e3]
- Updated dependencies [33af7e2]
- Updated dependencies [b04f98b]
- Updated dependencies [978031a]
- Updated dependencies [e632b50]
- Updated dependencies [d89e175]
- Updated dependencies [533c0a7]
- Updated dependencies [b180a2f]
- Updated dependencies [8d966cf]
- Updated dependencies [2a7de32]
- Updated dependencies [83585eb]
- Updated dependencies [0e4290f]
- Updated dependencies [70275b9]
- Updated dependencies [7b4f62a]
- Updated dependencies [b05d556]
- Updated dependencies [96ad470]
  - @schlessera/brain-ui-sdk@0.41.0
  - @schlessera/brain-common@0.41.0

## 0.40.0

### Minor Changes

- 0575b1b: Add `ask_user_list`, a bridge tool that asks the user to place up to 30 items on one shared scale of 2–8 options in a single card, for rating, triage and sorting. The result maps item ids to the chosen option, lists the skipped ids, and carries optional per-item notes. It ships as new `ask_user_list_request` / `ask_user_list_response` protocol frames, a kit `AskUserListCard` (inline chip grid, "set the rest to …" with undo, a Submit that states what it will send and never silently does nothing), and a transcript binding that replays the answered summary after a reload. Both backends expose it, and withhold it from turns that have no one to show a card to. `ask_user` is unchanged.
- dee9b10: BREAKING: `createApp`, `probeClaudeRuntime` and `BackendModule.probeRuntime` now return promises; migrate callers to `await`.

  Boot version probes now cancel at their five-second deadline with bounded cleanup.

- 6267d4f: Add explicit nonpersistent autonomous turns and synchronous escalation capture.
  Both backends preserve ordinary session behavior while headless attempts keep
  runtime identity and usage in Activity without saving interactive history. This
  supplies turn plumbing; autonomous dispatch remains gated on containment,
  budgets, admission and system verification.
- 96b2339: Define the supported backend permission toolkit and record its signatures and reachable types. Permission behavior and runtime policy values are unchanged.

  Breaking before 1.0: SDK `/server` no longer exports `DEFAULT_CONFIRM_BASH_PATTERNS`, `ARCHIVING_UPDATE_REASON`, `archivesDocument`, `bashCommand`, `SubprocessEnvAudience`, `SUBPROCESS_ENV`, `filterSubprocessEnv` or `parseSubprocessEnvExtra`. Claude's root no longer exports `DEFAULT_CONFIRM_BASH_PATTERNS` or `VOICE_ALLOWED_TOOLS`; pi's root no longer exports `DEFAULT_PI_ALLOWED_TOOLS` or `TOOL_RISK`. First-party consumers use the owning package's explicit `/internal` entry at the same lockstep version; those paths have no compatibility guarantee. External authors use the documented `/server` permission operations and configurable policy formats. Subscription-auth helpers remain public protocol API.

- 0aaabdd: Enforce each backend's actual imported SDK copies against its owning manifest constraints and optional host minima. Direct factories accept `versionRequirements`; Claude holds constrained start/resume prompts until its selected executable probe and SDK handshake pass. Pi reports its primary SDK at boot without a separate executable identity. Preserve measured-pair warnings, provenance, numeric defaults and terminal frames.
- 0c0c9df: Add `ask_user_form` for conditional questions answered in one card, with shared scale and ranking controls, configurable depth/node/options limits, visible-answer validation and history replay. Keep the existing ask tools available.
- 48c87e1: Reserve interactive capacity while limiting autonomous operations to two by
  default. Shared locks prioritize interactive waiters and cooperatively yield
  long autonomous holders after a configurable 20-second wait. Yield checkpoints
  before abort, drains writers before recovering work, retains completed-call
  receipts and incurred costs, and bounds repeated interruption with a single
  dead-letter Action. Production autonomous dispatch remains disabled.
- a01c389: Add per-message reasoning effort with saved profile defaults for Claude and Pi.
  Claude defaults to Opus 5.5 at medium; each resumed turn re-reads its default,
  unsupported levels resolve downward, and retries retain the original override.
  Expose supported levels and honest requested/confirmed effort metadata. The
  existing model chip opens a model/effort picker; overrides clear on correlated
  start or queue acceptance and remain with refused drafts. Older hosts retain
  their existing send behavior.
- 29dadb1: Allow the read-only jobs review MCP tool in the named voice posture and default chat allowlist without an approval card. Other module tools still require explicit admission.
- 35fb78d: Add ask_user_rank: one list ordered by handle drag, taps or keyboard, with explicit kept-order results, optional top-N cutoff, and answered transcript replay.
- 49bc6b2: Pre-1.0 breaking tightening: nonempty `confirmBashPatterns` / `BRAIN_UI_CONFIRM_BASH`
  lists with no valid regex now fail backend initialization instead of silently
  disabling confirmation. Repair the reported invalid entries, or explicitly set
  `[]` to disable confirmation. Missing configuration still uses defaults; mixed
  lists keep valid patterns and effects while reporting invalid entries. Malformed
  JSON and structurally unusable environment values retain their existing fallback.
- d9e64c9: Preserve observed retry counts and known rate-limit reset timestamps on terminal failures and durable replay.
- efafbb3: A failed API call no longer ends a Claude turn as a success (#575). A `result` with `subtype: "success"` and `is_error: true` now ends the turn with `outcome: "error"` and a `failure` that carries the class from the runtime's API-error message, the status from `api_error_status`, and the runtime's text. The API-error message is no longer dropped. A stream that ends after one without a `result` still carries its failure. On a subscription profile, an auth failure also carries its `authAction`, and a turn the subscription gate refuses carries `subscription_required` with `check_config`. `api_retry` messages become `status: "thinking"` frames with a `retry` and a readable `detail`. After a reload, the history reader turns the runtime's API-error message into the assistant message's `failure` instead of prose.

### Patch Changes

- ab70ad1: Serialize unlisted brain MCP module tools with core document writers while keeping named read-only tools lock-free, including after an explicit approval.
- 67c7403: Add the shared geo library with explicit GPX recovery and unit-bearing track summaries, normalized-track recovery and directional proximity measurements while retaining strict travel parsing and measurements.

  Add configured Nominatim geocoding with qualified candidates, explicit service failures, disk cache/source age and shared operator admission across CLI/server processes.

  Add configured prepared-dataset routing and explicit eligible FOSSGIS fallback, with honest source/transfer/cache metadata and nullable provider estimates.

  Add bounded Overpass POI queries near points or along retained track sections, mapped opening-hours unknowns, ordered fallback and persistent admission refusal handling.

  Share the existing SDK coastline/land/road geometry through geo, keeping compatibility exports/result-or-empty behavior while adding canonical configuration, cached layer sources and shared admission.

  Route SDK reverse geocoding through the shared client while retaining its nullable address result. Public Nominatim now requires explicit informed eligibility; the location tool keeps raw coordinates when eligibility is absent. Both first-party backends expose the opt-in setting.

  Add canonical geo configuration to brain config and the UI server adapter, preserving legacy endpoint/privacy switches and keeping disposable response caches separate from permanent geometry caches and global operator admission.

  Add deterministic vector static PNG maps with bundled fonts, preserved track gaps, numbered stops, complete legends and source/attribution evidence. Wide or unavailable backgrounds yield plain maps; unsupported projection, glyphs or image budgets retain complete text without changing source geometry.

  Add brain geo geocode, route, poi, track and map with one-document JSON contracts and qualified human output. Commands share canonical service configuration and cache/admission, retain original track evidence and protect local map writes through brain/scratch containment.

- Updated dependencies [0575b1b]
- Updated dependencies [dee9b10]
- Updated dependencies [6267d4f]
- Updated dependencies [96b2339]
- Updated dependencies [f0b84c0]
- Updated dependencies [0aaabdd]
- Updated dependencies [c849bf2]
- Updated dependencies [0c0c9df]
- Updated dependencies [cbc683a]
- Updated dependencies [f19da8b]
- Updated dependencies [c1a1595]
- Updated dependencies [95865d1]
- Updated dependencies [48c87e1]
- Updated dependencies [60d9690]
- Updated dependencies [4503591]
- Updated dependencies [a01c389]
- Updated dependencies [35fb78d]
- Updated dependencies [49bc6b2]
- Updated dependencies [cf6fee6]
- Updated dependencies [67c7403]
- Updated dependencies [d9e64c9]
- Updated dependencies [3f0870d]
- Updated dependencies [efafbb3]
  - @schlessera/brain-ui-sdk@0.40.0

## 0.39.0

### Minor Changes

- f5a8f81: The model can offer up to two follow-ups under its answer (#40). `show_block` gains a thirteenth kind, `suggestions`: `label?` and `items[1..2]{label, icon?}`, each label one line of 4-80 characters. That is the data of the kit's `SuggestionChips` without `tone`, and a type test holds the two together in both directions. Both backends offer it through the tool description; the per-turn brief is unchanged.

  `@schlessera/brain-ui-react` draws the turn's last valid call as the answer's closing row, a row of chips after the text and share menu, never where the call was made. A chip puts its words in the composer, below any draft, and never sends: no message, no answer to a pending question, no approval. The row is gone once the reader sends anything. It is not drawn while the turn runs, while a question in the turn is unanswered, when the answer ends in a question, while voice holds the composer, or on a turn spoken in a voice conversation. The client also drops duplicates, a restatement of the reader's own question, and generic filler. The decision reads only the transcript and current state, so a replayed session draws what the live one did. Shares and prints leave suggestions out, and the welcome chips are unchanged.

### Patch Changes

- Updated dependencies [f5a8f81]
- Updated dependencies [ba23fcc]
- Updated dependencies [cf94a81]
- Updated dependencies [e5d3cc0]
- Updated dependencies [b8c355d]
- Updated dependencies [9342cd2]
  - @schlessera/brain-ui-sdk@0.39.0

## 0.38.0

### Patch Changes

- aec3dd8: The container privilege record moved to brain-hosting-template, which builds the container. The exec wrapper's cancellation error message and the comments that cite the record now point there.
- 4224247: Source comments, the `BRAIN_UI_CHROME_NO_SANDBOX` description, and the `generate-pdf` and `image-gen` skills no longer describe one particular deployment. They say what a deployment may or may not have instead.
- Updated dependencies [8c1daaa]
- Updated dependencies [aec3dd8]
- Updated dependencies [a9094fb]
- Updated dependencies [1d29fcd]
- Updated dependencies [94fd8c9]
- Updated dependencies [70a5502]
- Updated dependencies [2d985ba]
- Updated dependencies [d350daa]
- Updated dependencies [e4b5251]
- Updated dependencies [4224247]
  - @schlessera/brain-ui-sdk@0.38.0

## 0.37.0

### Minor Changes

- 907e8bc: Archiving a document through `brain_update` now raises an approval card.

  Archiving is confirmed because it is a visibility change: an archived document
  drops out of search, briefings and context assembly, so a silent archive shows
  up later as holes in output nobody can account for. Two paths to it stopped for
  approval — `brain_archive` is off the default allowlist, `brain archive` matches
  a confirm pattern — and a third did not. `brain_update` takes the same `status`
  field and is auto-allowed, so `status: "archived"` made a document invisible to
  every later search with no card, no confirmation and no record.

  `decideToolPermission` now raises a per-use confirmation for a document update
  that sets `status: "archived"`, and both backends pass it their spelling of the
  tool (`updateToolName`). It is deliberately a per-use confirmation, never a
  grantable tool approval: a remembered "always allow" would reopen the hole for
  good.

  Nothing else changes. An update with no `status`, or with `"active"` or
  `"draft"`, runs unprompted exactly as before — this is not a card on every
  document edit. `brain_update`'s MCP input schema, output shape and name are
  untouched.

- 2efd725: The Claude backend's bridge tools — `show_block`, `ask_user`,
  `get_current_location`, `request_image_mask` and `query_activity` — are now in
  the model's context on every turn instead of behind a tool search it had to
  decide to run. The Agent SDK defers an MCP server's tools by default, so until
  now a bridge tool was only reachable once the model went looking for it, and
  the one thing that sent it looking was a line of prompt text naming the tool.
  Measured over 108 live turns, `show_block` fired on 56% of turns that way
  against 78% with the tools loaded, and on none at all when that prompt line was
  removed. Turns cost about 6% more and start no slower.
- 6ae12e7: A destructive-command approval card now says what the command will do.

  - Added: each default confirm pattern carries an `effect` phrase ("delete a directory and everything inside it"). A `command` approval's reason is that phrase, and both approval cards show it.
  - Changed: `DEFAULT_CONFIRM_BASH_PATTERNS` entries are `{ pattern, effect }`. `confirmBashPatterns` and `compileConfirmPatterns` accept that form or a bare regex source; a bare source keeps the old generic sentence.
  - Changed: `BRAIN_UI_CONFIRM_BASH` accepts the object form too. A non-empty list with no entry of a usable shape now means the defaults rather than "no confirmation". A list whose patterns are all invalid regexes still compiles to none (#251).

- 4ed02fb: An approval that comes back with an edited input is re-checked before it runs, on both backends.

  - Added: `checkEditedApproval` in `@schlessera/brain-ui-sdk/server`.
  - Changed (pi): an edit that needs a confirmation the card did not show (another confirm pattern, another archived document) is refused instead of applied.
  - Changed (Claude): an edited confirmation that passes the re-check is applied instead of refused, as `updatedInput` with no `permissionDecision`. `canUseTool` re-checks edits too, and the rtk rewrite leaves a confirmed command alone.

- 7b6b2b0: An approval that edits a confirmed shell command into a different command that still needs confirmation is now refused.

  - Changed: `checkEditedApproval` identifies a shell confirmation by the command text as well as the pattern. `brain archive a.md` can no longer be approved as `brain archive b.md`, and a narrower command (`rm -rf notes` → `rm -rf notes/old`) must be re-issued and confirmed as it is. An edit that needs no confirmation of its own is still applied.
  - Changed: an edited input carrying an own `__proto__` key is refused on both backends, instead of being merged into the tool arguments.
  - Changed: `requestToolPermission` hands back an approval's edited input as one plain JSON snapshot, so what is checked is what runs; an edit that is not a plain object or will not serialize is denied.

- ecc93b9: A turn can declare `enforceAllowedTools`, and a tool its allowlist leaves out
  is then no longer re-admitted without a decision.

  Several things used to re-admit it, which is the point rather than the number.
  The Claude backend's input-rewrite hooks answered `permissionDecision: "allow"`
  so their `updatedInput` would apply, which makes the runtime skip `canUseTool`
  entirely — an rtk-rewritten shell command ran in a turn whose allowlist had no
  `Bash` in it, with no card and no record. The ws host answered from its
  remembered "always allow" grants before any card existed, so a grant given
  under a wide posture was honoured under a narrow one. And the runtime admits
  some calls on its own before the callback is reached at all — by the shape of a
  shell command, by the tool being a built-in, or because a hook declared in the
  project settings said so.

  Under the declaration the rewrites still rewrite — `updatedInput` applies
  without a decision attached, so the rewrite was never what the grant was for —
  a PreToolUse hook answers "ask" for every off-list tool, which overrides the
  runtime's own auto-approval, and the host neither answers from nor adds to its
  grant store for a tool outside the turn's allowlist. Backends mark such
  requests `outsideEnforcedAllowlist` so the host does not have to guess, and it
  records both halves of the refusal — a grant it declines to apply, and an
  "always allow" it declines to keep. A turn
  that declares nothing is unchanged, and existing grants keep working on the
  postures that can honour them.

- d33492e: The server now knows which Claude Code ran.

  - **At boot**, `createApp()` probes the binary a turn would spawn: the one the Agent SDK selects, run through the exec wrapper with a turn's environment. It refuses to start when that binary is missing or will not answer `--version`, instead of failing the first turn. It warns, naming both pairs, when the runtime is not the Claude Code / Agent SDK pair the backend was measured against (`MEASURED_RUNTIME`).
  - **Per turn**, each run's root span records the Claude Code version that ran and the SDK version. It also records the credential the CLI selected and the billing mode that credential implies. That mode is checked against the profile's policy: a profile without its own credential requires the subscription, and a run that contradicts it is flagged, with a WARN log.
  - **Auth failures** (`authentication_failed`, `oauth_org_not_allowed`, `account_on_hold`, `billing_error`, and a turn the subscription check refused) are recorded as their own failure class.
  - **Model discovery** now reports a refused credential as an auth failure instead of returning an empty roster.
  - **`/api/status`** (behind the auth guard) gains `runtime`: what boot found, what the last turn ran on, and the last auth failure.

  `BackendActivityEvent` gains `runtime_observed` and `auth_failure`. `BackendModule` gains the optional `probeRuntime`.

  **Host impact:** a host whose `CLAUDE_CODE_PATH` (default `/usr/local/bin/claude`) names no working binary now fails at boot rather than on the first turn.

- 54eea05: `BRAIN_UI_EXEC_WRAPPER`: an absolute path to an executable that agent and brain
  CLI subprocesses are launched through, as `<wrapper> <program> <args…>`. It lets
  a host run those children as another user without the packages knowing how. The
  wrapper is an argv[0], never a command line — no shell parses it, so a value
  full of metacharacters is a filename rather than a command. A wrapped child
  leads its own process group and an abort signals the group, because a uid drop
  otherwise makes `kill(2)` fail with EPERM and leaves an aborted turn running.

  Every brain CLI launch is covered too, not only the agent's tool spawns — and
  scheduled cron jobs with them: the CLI imports the repository's
  `brain.config.ts`, so a search executes repository code exactly as a tool call
  does. When a wrapper is configured the program is resolved to an absolute path,
  because a wrapper execs its target directly and because `PATH` must not get to
  choose which `bash` runs.

  `BRAIN_UI_EXEC_KILLER` is the companion seam. `kill(2)` matches uids and group
  membership grants no exception, so once a wrapper has dropped privileges the
  server can signal nothing at all; a host that drops uid supplies an authorised
  helper, invoked as `<killer> <pgid> <TERM|KILL|INT>`. With neither configured,
  and with a wrapper that has not changed uid, the group signal is used directly.
  A cancellation that fails entirely is reported rather than swallowed.

  Unset — which is every existing deployment — every spawn is exactly what it was.

- e08a3ba: `MEASURED_RUNTIME` is now exported: the Claude Code / Agent SDK pair the
  backend's permission design was last measured against. A keyless test fails
  when the installed SDK is not that pair, and
  `scripts/measure-claude-runtime.ts` in the repository re-measures every
  behaviour the backend relies on, against a scripted loopback model, before the
  constant moves.
- 97837c1: A turn that declares `noGrantSurface` without `enforceAllowedTools` is now refused.

  - Added: `assertTurnPosture(req)` in `@schlessera/brain-ui-sdk/server`.
  - Changed: both backends' `startTurn` reject that request with a `BackendRequestError` before anything is emitted. A turn declaring both, `enforceAllowedTools` alone, or neither is unchanged.

- 1de4d6c: A turn can declare `noGrantSurface`, and a permission request it cannot put to
  anyone is then denied instead of parked. `enforceAllowedTools` removed the ways
  a tool got admitted without a decision; what it left was the decision itself —
  an off-posture tool raises an approval card, and in a turn nobody is looking at
  (a spoken one, an unattended one) that is a card nobody can answer, held until
  the turn budget expires.

  Under the declaration both backends refuse the request where it is raised, with
  a message that names the tool and is written to be read aloud, and report it on
  the activity side channel so the record shows a denied span rather than a call
  that errored. Both request kinds are covered, including the confirm-pattern
  `command` request a destructive shell command raises for an allowlisted `Bash`
  — on the Claude backend that one never reaches `canUseTool` at all. The mask
  editor, which opens a window and then blocks on a region someone has to paint,
  is withheld from such a turn rather than offered and blocked on.

  The `ask` the Claude backend's enforcement hook answers is unchanged: it is
  what beats the runtime's own shortcuts, and this changes the decision it
  forces, not the ask. A turn that declares nothing is unchanged, and so is one
  that declares only `enforceAllowedTools`.

- 4d409c0: A run's effective cost is now priced by the route its inference actually took,
  not by model id alone. The two pricing catalogs carry some of the same ids at
  different rates — OpenRouter resells models their vendors also sell directly —
  so a run that went straight to the vendor was being priced at OpenRouter's
  resale rate whenever both catalogs listed its model. On
  `deepseek/deepseek-chat`, live today, that overstates output cost by 2.1x.

  Backends now classify a profile's route (`classifyRoute`, beside
  `classifyBilling`); it is resolved once at run start, rides the root span like
  the billing mode, and selects the catalog inside the rollup. Nothing became
  async: `resolve()` is still synchronous and still never touches the network.

  Coverage does not narrow. A run whose route is unknown — everything recorded
  before this change, or a profile behind a proxy no backend recognises — prices
  exactly as it did before rather than going unpriced. A rate borrowed from the
  catalog a run did not go through still prices the run, flagged as an estimate.
  Unknown cost remains unknown and never renders as `$0`.

- 09d9f4e: The Claude subscription token is minted off the host and rotated by redeploy. The procedure is in `docs/hosting/README.md`, "Claude subscription login". The server's side of it:

  - `BRAIN_UI_CLAUDE_TOKEN_MINTED_AT` records the date the token was minted. It is server-only and set next to the token. From 30 days before the one-year expiry, the server logs a WARN at boot and at most once a day. A token without the date gets one WARN at boot saying the server cannot warn. A date the server cannot read refuses the boot.
  - `/api/status` gains a `subscription` object: `tokenSet` (never the token itself), `mintedAt`, `expiresAt`, and `lastProvenAt` / `provenBy`. The last proof is either the latest successful turn on the subscription, read from the activity store, or a successful model-discovery call with the token. The object also carries `lastAuthFailure` with an `action`.
  - Every auth failure on the subscription logs one WARN with the instruction for it. `relogin` covers a rejected token or a 401 from model discovery. `check_account` covers `oauth_org_not_allowed`, `account_on_hold` and `billing_error`, which a new token will not fix. `check_config` covers `subscription_required`, a turn the backend refused before sending it. `runtime.lastAuthFailure` carries the same `action`. A failure on a profile with its own credential gets no action, and its WARN points at that profile. Credential-shaped text in a runtime message is redacted.
  - `@schlessera/brain-ui-sdk` exports `subscriptionAuthAction`, `SUBSCRIPTION_AUTH_INSTRUCTIONS` and `SUBSCRIPTION_RELOGIN_PROCEDURE`. `BackendModelSourceState` gains `subscriptionProvenAt` and `subscriptionRefused`.
  - The server README's `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` rows now say what those variables do.

- af2affb: A Claude turn on a profile without its own credential now runs on the
  subscription or not at all. Claude Code prefers an `ANTHROPIC_API_KEY` over
  `CLAUDE_CODE_OAUTH_TOKEN`, silently, when both are in its environment; it also
  takes a key from an `apiKeyHelper` or a stored Console login. So such a turn now
  runs with `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` cleared and any
  `apiKeyHelper` switched off. The CLI's account is checked before the prompt is
  sent, and a turn with no subscription login ends with a `CLAUDE_AUTH` error
  instead of billing a key. The core CLI's `claude` agent runner (what `brain
sync` uses) follows the same rule. Model discovery prefers the subscription
  token too.

  What a host may need to change:

  - **Billing an API key for chat on purpose?** Declare a profile that names it,
    e.g. `BRAIN_UI_CLAUDE_PROFILES='[{"id":"claude-api","label":"Claude (API)","apiKeyEnv":"ANTHROPIC_API_KEY"}]'`.
    Credential-free profiles no longer use the ambient key, and are now always
    classified as subscription-billed.
  - **`brain sync` under cron ran on an API key?** It now needs a subscription
    login (`CLAUDE_CODE_OAUTH_TOKEN`).
  - **`anthropic-haiku` completions inside chat turns?** Name the key separately:
    `completions: { provider: "anthropic-haiku", apiKeyEnv: "BRAIN_ANTHROPIC_COMPLETIONS_KEY" }`,
    and admit that name to the agent with `BRAIN_UI_SUBPROCESS_ENV_EXTRA`.
    `completions.apiKeyEnv` and `completions.fallbackApiKeyEnv` are new.

- 6615623: - Added: `VOICE_ALLOWED_TOOLS`, the named tool set a spoken turn runs under (docs/decisions/voice-permission.md). Selected as a turn's allowlist together with `enforceAllowedTools` and `noGrantSurface`, it denies `Bash` without raising a card and keeps `brain_add` and `brain_update`.

### Patch Changes

- 58a2fed: No behaviour change. A comment in `permission-hooks.ts` pointed at
  `sdk-options.ts:90` for the project settings this backend loads; the line moved
  to 96 and the pointer had come to name `forwardSubagentText` instead. It now
  names `settingSources` alongside the line, so the next insertion above it is
  recoverable rather than silent.
- Updated dependencies [7fe9bc0]
- Updated dependencies [907e8bc]
- Updated dependencies [e77ab6f]
- Updated dependencies [6ae12e7]
- Updated dependencies [d9d4061]
- Updated dependencies [4ed02fb]
- Updated dependencies [7b6b2b0]
- Updated dependencies [ecc93b9]
- Updated dependencies [d33492e]
- Updated dependencies [54eea05]
- Updated dependencies [97837c1]
- Updated dependencies [1de4d6c]
- Updated dependencies [fa09aaa]
- Updated dependencies [08d4ed2]
- Updated dependencies [4d409c0]
- Updated dependencies [146d5a9]
- Updated dependencies [92a599d]
- Updated dependencies [09d9f4e]
- Updated dependencies [f489482]
- Updated dependencies [f7b46d3]
- Updated dependencies [1bf00b8]
  - @schlessera/brain-ui-sdk@0.37.0

## 0.36.0

### Minor Changes

- edb547b: Both backends register `show_block` and auto-allow it. It needs nothing from
  the host bridge, so it is always present: the Claude backend's `brain-ui` MCP
  server now exists on every turn (as `mcp__brain-ui__show_block`), and pi's
  bridge tool list carries it unconditionally, classed `read` in the risk table
  because it touches nothing. The system-prompt brief names it on both.

### Patch Changes

- Updated dependencies [9827a47]
- Updated dependencies [bbc90ab]
- Updated dependencies [6b57843]
- Updated dependencies [b3a3ffd]
- Updated dependencies [2c9e5d3]
- Updated dependencies [edb547b]
- Updated dependencies [f5512f7]
  - @schlessera/brain-ui-sdk@0.36.0

## 0.35.0

### Patch Changes

- Updated dependencies [f89897b]
  - @schlessera/brain-ui-sdk@0.35.0

## 0.34.1

### Patch Changes

- Updated dependencies [aade466]
  - @schlessera/brain-ui-sdk@0.34.1

## 0.34.0

### Patch Changes

- 4adb327: Added the published backend contract harness and moved both first-party backends onto it.
- 17706aa: Add the shared permission-decision core and split backend factories into focused turn, usage, and runtime modules.
- c6d9a30: Add self-describing backend modules and make the server registry iterate their profile, settings, billing, credential, and discovery hooks.

  Preserve descriptor resolution hooks and model discovery when a third-party backend is passed by value through the static registry, and validate active backend-owned profile rules before startup completes without requiring or strictly parsing inactive backend packages.

  Change session routing to reject an unknown non-empty stored backend id instead of silently substituting the default; null and empty legacy ids still use the default.

- e326368: Add characterization coverage for backend permissions, streaming, usage, and history.
- a41e81a: - Define the four browser bridge tools once in the UI SDK while preserving Claude's names, descriptions, schemas, and result envelopes.
  - Reject NUL, absolute, traversal-escape, and symlink-escape paths before either backend writes an image mask.
  - Give pi's `ask_user` the full shared description, 1–4 question and 2–4 option bounds, a 12-character header bound, and optional option previews.
  - Require pi's `ask_user.multiSelect` instead of defaulting it to `false`.
  - Return pi's shared `ask_user` payload (echoed questions, answers, and annotations) to the model while keeping the full `AskUserResult` in details.
  - Advertise and validate pi's `query_activity.scope` as the shared enum.
- Updated dependencies [4adb327]
- Updated dependencies [17706aa]
- Updated dependencies [c6d9a30]
- Updated dependencies [a41e81a]
  - @schlessera/brain-ui-sdk@0.34.0

## 0.33.1

### Patch Changes

- 5b7fb32: Restrict repo-owned subprocess environments by audience, preserve first-party CLI and module capability settings, and add an operator allowlist escape hatch. Pi extensions (`pi.exec()` through `execCommand()`) and pi's package-manager helpers still inherit the full server environment because pi 0.84.4 exposes no supported environment option; 0.35.0 moves the pi runtime under the `agent` uid to close that in-SDK residual.
- Updated dependencies [5b7fb32]
  - @schlessera/brain-ui-sdk@0.33.1

## 0.33.0

### Patch Changes

- Updated dependencies [95a180c]
- Updated dependencies [07d63eb]
  - @schlessera/brain-ui-sdk@0.33.0

## 0.32.0

### Minor Changes

- ec340d2: Add the experimental audience-tagged subprocess environment descriptor and strip server-only credentials from brain CLI and agent subprocesses while retaining agent authentication, git credentials, and unknown operator variables.

### Patch Changes

- Updated dependencies [ec340d2]
  - @schlessera/brain-ui-sdk@0.32.0

## 0.31.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.31.0

## 0.30.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.30.1

## 0.30.0

### Patch Changes

- Updated dependencies [eac9b98]
  - @schlessera/brain-ui-sdk@0.30.0

## 0.29.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.29.0

## 0.28.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.28.1

## 0.28.0

### Minor Changes

- d4fcf65: "Always allow" per tool.

  - Approval cards gain an **Always allow** button: the host remembers the
    tool (server `settings` table) and answers its future requests without a
    card — for both backends and any extension/MCP tool, since the grant is
    applied host-side in the ws bridge before a card is ever emitted.
  - Permission requests now carry a `kind`: `"tool"` (grantable) vs
    `"command"` (a destructive-bash confirm-pattern confirmation). Kind
    "command" can neither be remembered nor auto-answered — the client hides
    the button and the host refuses a tampered `always` flag — so the
    destructive-command seatbelt stays per-use.
  - Settings → Models gains an **Always-allowed tools** list with per-tool
    revoke (`GET/DELETE /api/tool-permissions`).
  - Wire protocol: additive `always?: boolean` on `tool_approval`, additive
    `kind?` on `tool_approval_request` (re-delivered cards included).

### Patch Changes

- Updated dependencies [d4fcf65]
  - @schlessera/brain-ui-sdk@0.28.0

## 0.27.0

### Minor Changes

- afbe784: pi backend parallelism.

  - **Keyed locks replace the pi backend's global write mutex**: file writes
    lock per path, brain document tools share one key, and bash locks the
    repo-git key only for git-staging/history and brain-CLI write commands
    (`bashLockKey`, shared with the Claude backend via ui-sdk). Builds, greps
    and other read-shaped bash run lock-free, so pi's parallel sibling tool
    calls and parallel sessions actually execute in parallel. Injecting the
    legacy `writeLock` option restores whole-lock serialization.
  - **`subagent` fan-out**: the `pi-subagents` extension's tool joins the
    default allowlist (parity with Claude's auto-allowed Agent tool), and the
    system-prompt brief names it when the package is installed.
  - **Backend-honest execution brief**: `buildSystemPromptAppend` gains an
    `execution` option (subagent tool name, per-turn-process semantics,
    parallel tool calls). The Claude backend's text is unchanged; pi's brief
    now tells the model to batch independent tool calls (they run
    concurrently) and no longer references subagents it doesn't have.

### Patch Changes

- Updated dependencies [afbe784]
  - @schlessera/brain-ui-sdk@0.27.0

## 0.26.0

### Minor Changes

- 8b41fc3: pi backend parity with the Claude backend.

  - **Approvals**: mutations no longer each raise a card. A single `tool_call`
    permission gate (inline extension, fires before every tool — curated and
    extension-registered) implements the Claude posture: allowlisted tools run
    free, destructive bash shapes confirm (shared
    `DEFAULT_CONFIRM_BASH_PATTERNS`, moved to `brain-ui-sdk/server`),
    non-allowlisted tools ask. `brain_archive` keeps its card.
  - **Context**: both `AGENTS.md` AND `CLAUDE.md` load when the brain repo has
    both (pi previously took AGENTS.md alone — the Claude backend reads
    CLAUDE.md, so the two backends saw different instructions). The
    system-prompt append is now built per session from the opening turn's
    client environment and turn budget, like the Claude backend's per-turn
    brief.
  - **Tools**: curated surface extended to the full brain MCP set
    (`brain_read`, `brain_list`, `brain_graph`, `brain_update`,
    `brain_archive`) plus bridge-backed `get_current_location` (reverse
    geocoding shared via `brain-ui-sdk/server`), `query_activity`, and
    `request_image_mask`, each registered per host capability.
  - **Extensions**: `loadExtensions` now defaults to true — the gate covers
    extension tools. Recommended: `pi-web-access` (web search/fetch,
    auto-allowed like Claude's WebSearch/WebFetch) and `pi-mcp-adapter` (MCP
    servers from `.mcp.json`, prompted like non-allowlisted MCP tools).
  - **rtk**: when the `rtk` binary is on PATH, both backends route bash
    commands through rtk's rewrite oracle (`git status` → `rtk git status`,
    60-90% less output for the model to read). Applied after gating, so
    confirm patterns see the original command; absent rtk changes nothing.
  - **Upstream bump**: pi SDK 0.80.10 → 0.84.4 (`pi-coding-agent`,
    `pi-agent-core`, `pi-ai`). Verified: event mapping already delta-based
    (0.84's `message_update` change), auth already on the `ModelRuntime` API,
    extension install + load re-tested on 0.84.4.
  - **Web search settings**: new Settings → Models → "Web search" card (pi
    deployments only). Provider select defaults to Auto — Exa's free keyless
    tier — with per-provider API keys (Exa, OpenAI, Brave, Tavily, Perplexity,
    Firecrawl, Jina, Kagi, Gemini) stored server-side in the pi config dir's
    `web-search.json`, the file pi-web-access reads. Key values never travel to
    the client; hand-edited config fields beside the managed ones survive; a
    save clears pi's extension cache so new conversations pick the change up.

### Patch Changes

- Updated dependencies [8b41fc3]
  - @schlessera/brain-ui-sdk@0.26.0

## 0.25.0

### Patch Changes

- Updated dependencies [02552ed]
  - @schlessera/brain-ui-sdk@0.25.0

## 0.24.0

### Patch Changes

- Updated dependencies [88c03d9]
  - @schlessera/brain-ui-sdk@0.24.0

## 0.23.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.23.0

## 0.22.0

### Patch Changes

- d4261bb: Complete the per-backend tool-call rendering abstraction.

  The renderer registry was already backend-scoped, but the timeline hardcoded
  `backend: "claude"`, three code paths bypassed the registry (header label,
  touched-file summary, subagent-row gating), and risk advisories keyed on
  Claude tool names — so pi tool calls fell to the generic tier and risky pi
  `bash`/`write_file` inputs raised no approval-card advisories.

  - `session_info` now carries `backendId` (rev 3, additive); backends stamp
    their own, the host stamps stored sessions on resume/reattach. The client
    records it per session and scopes renderer resolution with it.
  - `ToolRenderer` grows `label`, `touchedFile`, `subagentRows`, and a
    backend-neutral `semantics` contract (`command`/`writePath`/`unsandboxed`);
    the timeline consumes only the renderer, no more name switches.
  - Risk rules now test semantics instead of Claude tool names, with a
    shape-sniffing fallback for renderers that declare none — the same rm -rf /
    force-push / curl|sh / writes-outside-repo advisories fire for every
    backend.
  - New pi renderer pack: `bash`, `read_file`, `write_file`, `edit_file`,
    `grep`, `brain_search`, `brain_context`, `brain_add` render with the same
    dedicated views (diff, file write, command, grep rows) as the Claude pack;
    pi's bare `ask_user` is recognized by the ask-user card grouping.

- Updated dependencies [d4261bb]
  - @schlessera/brain-ui-sdk@0.22.0

## 0.21.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.21.0

## 0.20.0

### Minor Changes

- d97dbd0: Cost tracking: dynamic pricing and effective spend, plus activity-detail quality-of-life.

  - **Dynamic model pricing** (ui-server): a TTL-cached pricing service merging
    LiteLLM's community price table with OpenRouter's live catalog, cached at
    `$BRAIN_PATH/.brain-ui/model-pricing.json` with a bundled offline snapshot;
    `BRAIN_UI_PRICING_DISCOVERY` / `BRAIN_UI_PRICING_TTL_HOURS` control it.
  - **Effective cost** (ui-server, migration 010): every run's rollup gains
    `effective_cost_usd` + `billing_mode` + `pricing_estimate`, computed inside
    the rollup transaction and frozen at first computation. Subscription-billed
    runs (ambient OAuth) are $0 out of pocket; API-key/OpenRouter runs are
    priced from per-model token usage. Unknown stays NULL — never $0.
  - **Billing classification** (ui-server): resolved per inference profile at
    run start (declared-credential profiles → api; ambient → subscription iff
    the OAuth token is the credential), overridable per profile from
    Settings → Models (`PUT /api/models/billing`).
  - **Dual-cost surfaces**: Activity spend cards, day/job/session rollups, the
    daily digest, and `query_activity` all carry effective cost plus an
    explicit unpriced-run count ("≥ $X · N unpriced"); run rows render
    three-state cost (unknown / free / priced, "~" for estimates); a staleness
    indicator appears when pricing refresh is failing (`GET /api/models/pricing`).
  - **Detail retention window** (ui-server): span trees survive at least
    `activity.retention.detailDays` (default 7) instead of dying at the next
    morning digest — nightly cron runs stay drillable.
  - **Tool I/O capture**: tool calls record clipped input/output payloads as
    span events, expandable in the Activity drill-in (subagent view and run
    detail); pre-capture runs state that no payload was recorded.

### Patch Changes

- Updated dependencies [d97dbd0]
- Updated dependencies [00565d5]
  - @schlessera/brain-ui-sdk@0.20.0

## 0.19.0

### Minor Changes

- b15b5f0: Agent observability: a full activity layer across the stack.

  - **Activity record** (ui-server): an OTel-GenAI-aligned span store in the
    server SQLite records every turn, tool call, subagent run and cron run as
    a tree — written at start, closed write-once with a six-outcome taxonomy
    (`denied` and `interrupted` are first-class), with boot/staleness sweepers
    (heartbeat-keyed), a stuck-run watchdog, per-run rollups that survive
    pruning forever, and a digest-floor + hard-ceiling retention policy.
  - **Wire protocol** (ui-sdk, rev 3 additive): view-scoped
    `activity_subscribe`/`activity_snapshot`/`activity_delta` frames with a
    seq-discard ordering contract, a `usage` block (per-model token/cost
    breakdown) on `result`, and subagent linkage (`parentToolUseId`) on tool
    frames. `server_hello` advertises `capabilities.activity`.
  - **Backends**: the Claude adapter stops flattening subagent activity
    (task lifecycle, per-subagent usage, forwarded transcripts to the new
    bridge side channel; `forwardSubagentText` on; SDK floor 0.3.241) and
    reports full `modelUsage`; the pi backend reports per-turn token usage
    from its event stream. The new read-only `mcp__brain-ui__query_activity`
    tool lets the agent answer "what ran / what is running?" from the record.
  - **UI** (ui-react): live subagent rows with a stacked drill-in view
    (observation-shaped; approvals actionable there and in the chat), one
    server clock for live and reloaded duration badges, and a first-class
    Activity surface — live runs, history, rollup cards, failure inbox with
    nav badges, a while-you-were-away digest card, and a three-state web-push
    toggle. Activity takes the mobile tab-bar slot; Graph moves to More.
  - **Notifications** (ui-server): persisted intents (at-least-once, storm-
    capped, watched-suppressed) with an in-app inbox as the guaranteed tier
    and web push (generated VAPID keys in a secret-classified table,
    per-device subscriptions, minimized payloads, 404/410 pruning) on top.
  - `getCronStatus` now lists every recorded job name, closing the gap that
    hid module jobs from `/api/status`; the sessions listing merges stored
    cost accounting over backend zeros.

### Patch Changes

- Updated dependencies [b15b5f0]
  - @schlessera/brain-ui-sdk@0.19.0

## 0.18.0

### Minor Changes

- a29b287: Harden the agent turn lifecycle against the failure modes found in the
  2026-08-23 fan-out incident (23 background subagents killed, tool aborts
  misread as user denials, one long Bash freezing every session's writes).

  - **Configurable turn timeout.** `BRAIN_UI_TURN_TIMEOUT_MS` now feeds
    `createApp()` (explicit option still wins); the host passes the live budget
    to backends as `StartTurnRequest.turnBudgetMs`, and the Claude backend puts
    the real number in the system prompt so the model sizes work to the cap.
  - **Keyed write locks replace the global mutex** (`createKeyedLock` in
    brain-ui-sdk; the old `createWriteLock` remains for the pi backend). The
    Claude backend now serializes per target file for Write/Edit/NotebookEdit,
    repo-wide only for git staging/history commands (and `brain sync|import`),
    and on one shared key for the brain document tools. Everything else — curl,
    builds, tests — takes no lock. Lock waits are bounded (`lockWaitMs`,
    default 30s, under the CLI's 60s hook timeout) and expire into a DENY with
    an explicit "retry" reason instead of stalling into the CLI's misleading
    "hook did not respond" refusal.
  - **Agent calls are rewritten to run in the foreground.** The SDK's Agent
    tool backgrounds subagents BY DEFAULT, and a background subagent dies with
    the per-turn subprocess. A PreToolUse hook rewrites
    `run_in_background` to `false` (and denies `isolation: "remote"`, whose
    results nothing could collect), telling the model why via
    `additionalContext`.
  - **Turn-lifecycle brief in the system prompt append**: per-turn subprocess
    semantics, the hard budget, incremental-write guidance, and how to read
    "the user doesn't want to take this action" / lock-busy errors (usually a
    cancelled turn or contention, not a human refusal).
  - **Approvals and ask-user cards survive disconnects.** A phone dropping its
    socket at screen lock no longer silently denies pending approvals; they are
    held (bounded by the turn timeout), re-delivered on reconnect, and an
    approval raised with no client attached logs a warning instead of parking
    invisibly. Location and mask requests keep their fail-fast behavior.

### Patch Changes

- Updated dependencies [a29b287]
  - @schlessera/brain-ui-sdk@0.18.0

## 0.17.0

### Minor Changes

- fb4e218: Confirm destructive Bash commands, and stop implying approvals are containment.

  `Bash` is auto-allowed and the Agent SDK never consults `canUseTool` for an
  allow-listed tool, so `brain archive x.md` typed into Bash ran with no prompt
  while the identical operation through the `brain_archive` MCP tool raised an
  approval card. The brain repo's own CLAUDE.md documents the CLI form, so the
  gated path was the one an agent is least likely to take — the confirmation sat
  on the road nobody drives.

  A Bash command matching a configured pattern now raises the normal approval
  card, from the `PreToolUse` hook. That hook is the right place for the same
  reason the write lock lives there: it fires before every tool execution
  regardless of how the tool was permitted. The prompt happens BEFORE the write
  lock is taken, so a user deliberating does not block every other session.

  The pattern list is configuration, not code: `BRAIN_UI_CONFIRM_BASH` takes a
  JSON array of regex sources. Unset uses the shipped defaults (`brain archive`,
  recursive `rm`, `git push --force`, `git reset --hard`, `git clean -f`,
  `git checkout --`). An explicit `[]` disables confirmation and is honoured as
  given. A malformed value falls back to the defaults rather than throwing — a
  typo must not stop the server booting, and the safe direction to fail is more
  confirmation, not less.

  `brain archive` is on the list because archiving is a VISIBILITY change, not
  because it is hard to undo. An archived document drops out of search, briefings
  and context assembly, so a silent archive surfaces later as holes in output
  nobody can account for.

  SECURITY.md previously claimed "write-capable tools sit behind your agent's
  permission gating". That was not true and is now corrected, with a section
  stating plainly what approvals are: a seatbelt against a destructive command
  you did not intend, not a control that stops an agent working around it. The
  real boundary is auth.

### Patch Changes

- 210446f: Unify boolean environment parsing across all packages: every boolean variable
  now accepts 1/true/on/yes and 0/false/off/no (case-insensitive, trimmed), and
  an unset, empty, or unrecognised value falls back to the variable's documented
  default instead of being misread. Defaults and directions are unchanged;
  previously `"1"`-only flags (the Chrome sandbox switches, `TRUST_PROXY`,
  `BRAIN_UI_DANGEROUSLY_DISABLE_AUTH`, `BRAIN_UI_ALLOW_PASSWORD`,
  `BRAIN_UI_ALLOW_LOOPBACK_ORIGIN`) accept the full truthy set, and the disable
  set for `BRAIN_UI_REVERSE_GEOCODE` / `BRAIN_UI_MODEL_DISCOVERY` gains `no`.
  `NO_COLOR` keeps its presence-based contract. Published descriptor types
  (`ENV_VARS` shapes) are unchanged.
- b84e70f: Finish wiring the observability layer through the server: report what already failed silently.

  The layer itself was sound — OpenTelemetry API on the producing side, our own
  console/recording/in-memory consumers on the other — but adoption stopped at
  two instruments, so most failures still answered the browser and left no
  server-side trace.

  - Turn lifecycle: every turn now emits "turn started" / "turn completed"
    (INFO, with `session.id` / `turn.id` / `profile` and duration), and every
    turn-failure path that previously only sent an error frame — SESSION_BUSY,
    BACKEND_REQUEST_ERROR, BACKEND_ERROR, FOLLOWUP_FAILED, SESSION_LOAD_ERROR —
    also logs (WARN for busy, ERROR otherwise) and feeds a `turns.failed`
    counter keyed by the bounded error code. `turns.started` / `turns.completed`
    counters and the turn-timeout WARN's correlation ids come with it.
  - Auth: password logins are observable — WARN on a failed password and on the
    rate limit, INFO on success, and a distinct ERROR when `Bun.password.verify`
    throws (a corrupt BRAIN_UI_PASSWORD_HASH is no longer reported as a wrong
    password). Failures land on the same `auth.failures` counter passkeys use.
  - Request logging now runs through the observability layer (method, path,
    status, duration; no query strings or bodies) instead of hono's raw-console
    `logger()`, so BRAIN_UI_LOG_LEVEL governs it; `/api/health` is skipped.
  - `/api/health` performs a SELECT 1 liveness probe of the app database and
    answers 503 `{"status":"unhealthy"}` when it fails — the Docker healthcheck
    no longer reports healthy over a wedged SQLite handle.
  - The dead `log?` seams (graph/files/share/render/models routes, settings,
    keyterm builder, share staging, the backend registry) actually receive a
    logger from `createApp`, and session-catalog write failures WARN with the
    session id instead of being swallowed.
  - New `recordCronRun(db, jobName)` export lets an external scheduler (the
    container crontab in the shipped deployment) record runs into `cron_runs`,
    so `/api/status`'s `cronJobs` reflects what actually ran.
  - WebSocket: the upgrade handlers gained `onError` (WARN + `ws.errors`
    counter), and broadcast send failures count on `ws.frames.dropped` with
    reason `broadcast_send_failed`, direction `outbound`.
  - Backends take an optional minimal `log` callback (no OTel dependency):
    the Claude backend routes its unparseable-confirmBashPatterns warning
    through it (console.warn only when standalone), and the pi backend's
    resource-loader fallback — which silently dropped the chat-surface
    system-prompt append — now says so.

- a714ee1: Per-package `test` scripts now pass `--timeout 30000`, so `bun run test` inside a package no longer flakes on bun's 5s default when suites spawn the CLI.
- ef519d1: Harden the publish surface: what a consumer installs now matches what the
  declarations, bundler and runtime actually reach for.

  - `@schlessera/brain-backend-pi` declares `@earendil-works/pi-agent-core`
    (exact-pinned, like its sibling pi pins) instead of borrowing it from
    hoisting — its public `history.d.ts` types reference the package, so a
    strict installer (pnpm, npm with isolated modes) could not typecheck it.
  - `@schlessera/brain-ui-react` sets `sideEffects` to `["**/*.css"]` — the
    blanket `false` licensed bundlers to tree-shake a direct
    `import "@schlessera/brain-ui-react/styles.css"` away entirely.
  - `./theme.css` now resolves from `dist/` (copied verbatim at build) like
    `./styles.css` already did, so both stylesheets survive a dist-only tarball
    and the export map is uniform. The import specifier is unchanged.
  - `@schlessera/brain-module-finance`, `-images` and `-speaking` declare the
    same optional `@types/bun` peer that `-jobs` already carried: their module
    declaration graphs reach `bun:sqlite` types through `@schlessera/brain`.
  - Every package exports `"./package.json"` — tooling like Vite, Tailwind and
    Jest stats it, and the export map previously made that unreachable.
  - `engines.bun` is aligned with reality: bun-runtime packages require
    `>=1.3.5` (the CVE-2026-24910 floor `brain doctor` warns below), and
    packages that import cleanly under plain Node carry no bun engines field.
    Scrape keeps its (bumped) engines despite importing node-clean: its proxy
    fetch path shells out through `Bun.spawn`, so the runtime constraint is
    real even though the import is not.
  - Backend loading in `@schlessera/brain-ui-server` uses `await import()`
    instead of CJS `require()`, and only "the backend package itself is not
    installed" maps to the install-hint error. An installed-but-broken backend
    (missing transitive dep, syntax error, `ERR_REQUIRE_ESM`) now surfaces its
    real error instead of a misleading "not installed".

- Updated dependencies [a714ee1]
- Updated dependencies [ef519d1]
  - @schlessera/brain-ui-sdk@0.17.0

## 0.16.0

### Patch Changes

- Updated dependencies [a7362e1]
- Updated dependencies [7ea32f7]
- Updated dependencies [0fc9c44]
  - @schlessera/brain-ui-sdk@0.16.0

## 0.15.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.15.0

## 0.14.0

### Minor Changes

- 59de559: - Added: every package reads the environment in one chokepoint that declares
  each variable, exports the contract (`ENV_VARS`, `resolveEnv`, `readEnvVar`)
  from the package entry, and generates its README env table from it.
  - Added: `ui-server` exports a resolved `ServerConfig` and returns an app handle
    (`config`, `db`, `wsHost`, `isTurnActive`, `cancelActiveTurns`, `close`), so
    two differently-configured apps coexist in one process.
  - Added: `openBrainDb`/`withBrainDb` gate every `brain.db` read on
    `schema_version`; `assertBackendResolvable` refuses to boot when the selected
    agent backend is not installed.
  - Changed: `@schlessera/brain-backend-claude` is an optional peer of
    `ui-server`, not a dependency — a deployment declares the backend it uses.
  - Changed: the module contract carries the config generic through
    `CommandContext`, `HygieneContext` and `CommandModule`, so a module author no
    longer casts a value the loader already validated.
  - Changed: the Gemini providers no longer delete and restore `GOOGLE_API_KEY`
    around client construction.
  - Removed: `configureDb`, `getDb`, `closeDb`, `configureWsHost`,
    `defaultWsHost`, `cancelActiveTurn`, `isTurnActive`, the `brainClient`
    namespace and the `getBackends`/`getBackendsInfo` module functions — their
    replacements live on the app handle.

### Patch Changes

- @schlessera/brain-ui-sdk@0.14.0

## 0.13.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.13.1

## 0.13.0

### Patch Changes

- Updated dependencies [2be49b8]
- Updated dependencies [2be49b8]
  - @schlessera/brain-ui-sdk@0.13.0

## 0.12.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.12.1

## 0.12.0

### Patch Changes

- Updated dependencies [4281c59]
  - @schlessera/brain-ui-sdk@0.12.0

## 0.11.0

### Minor Changes

- 604abbc: Add a mask bridge: the reader paints the region an image edit applies to

  Masked inpainting needs someone to point at part of a picture, and there is no
  server-side substitute for that. This mirrors the existing location bridge: the
  agent calls `mcp__brain-ui__request_image_mask`, the browser opens a canvas over
  the image, and the painted PNG comes back over the socket.

  - **ui-sdk** — `mask_request` / `mask_response` / `mask_error` frames, validated
    at the boundary with the same decoded-byte budget as a chat image, plus
    `BackendBridge.requestMask`.
  - **ui-server** — pending-mask state on the turn coordinator, the bridge method,
    and inbound routing. Cancels reject the promise like every other pending
    interactive request, so a disconnect mid-paint fails the tool instead of
    hanging the turn.
  - **ui-react** — a `MaskEditor` modal: paint with a sized brush, undo, clear.
    Strokes are drawn on a capped working canvas and rescaled to the source
    image's true pixel dimensions on export, so a mask drawn on a phone lines up
    with a 4K original. Painted pixels export as fully transparent, which is the
    convention the edit endpoint reads.
  - **ui-backend-claude** — the tool, auto-allowed like the other bridge tools
    (the editor itself is the approval), and a system-prompt line telling the
    agent to ask rather than guess coordinates.

  The mask is written next to its image and the path returned, because what
  consumes it is `brain image --mask <path>`.

### Patch Changes

- Updated dependencies [604abbc]
- Updated dependencies [cdfa039]
  - @schlessera/brain-ui-sdk@0.11.0

## 0.10.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.10.0

## 0.9.0

### Minor Changes

- 1f7e6a3: Added: mermaid diagrams get their own share menu (PNG / PDF / SVG / source) and a
  full-screen pan-and-zoom viewer, opened by tapping the diagram.
  Added: a chat-surface brief appended to the agent's system prompt —
  `buildSystemPromptAppend({ client, tools })` — covering diagrams, `<share>`
  blocks, wikilinks, raw-HTML and tool-narration rules, the ask-user and location
  tools, and what the reader's device can do. Each backend declares its own tool
  names (pi has no location tool), and both take a `systemPromptAppend` option to
  override the whole brief.
  Added: `chat_message` frames carry an optional `client` field
  (`ClientEnvironment`: form factor, touch, standalone, camera, microphone,
  geolocation, share sheet, viewport, locale, timezone), feature-detected in the
  browser and validated strictly at the boundary. The Claude backend rebuilds its
  system-prompt append per turn from it.
  Changed: diagrams render in a theme built from the app's own tokens instead of
  mermaid's stock dark/neutral themes; exports use the matching light theme.
  Changed: `MermaidTheme` is now `"dark" | "light"` (was `"dark" | "neutral"`),
  `ShareMenu`'s `renderTrigger` also receives `status` and `icon`, and the
  server-internal `handleChatMessage` takes an options object.

### Patch Changes

- Updated dependencies [1f7e6a3]
  - @schlessera/brain-ui-sdk@0.9.0

## 0.8.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.8.0

## 0.7.2

### Patch Changes

- @schlessera/brain-ui-sdk@0.7.2

## 0.7.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.7.1

## 0.7.0

### Patch Changes

- Updated dependencies [b8cbf72]
  - @schlessera/brain-ui-sdk@0.7.0

## 0.6.3

### Patch Changes

- @schlessera/brain-ui-sdk@0.6.3

## 0.6.2

### Patch Changes

- eb0a6ba: Auto-allow the brain's own MCP document tools in the Claude backend

  `DEFAULT_ALLOWED_TOOLS` now covers `mcp__brain__brain_{search,context,read,list,graph,add,update}`.
  Since the brain repo started registering the CLI's MCP server project-scoped in
  `.mcp.json`, those tools reached the model but were absent from the allowlist,
  so every `brain_read` raised an approval card. `Write` and `Edit` were already
  auto-allowed, so withholding `brain_add`/`brain_update` only pushed the model
  onto the raw-file path, which skips frontmatter and the reindex.

  `brain_archive` stays behind an approval card — it moves files between
  directories.

  Also fixes a latent write-serialization gap: all three brain writers are now in
  `MUTATING_TOOLS`, so they take the cross-session write lock like `Edit` and
  `Write`. Previously two parallel sessions could reindex the repo concurrently.

  - @schlessera/brain-ui-sdk@0.6.2

## 0.6.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.6.1

## 0.6.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.6.0

## 0.5.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.5.1

## 0.5.0

### Minor Changes

- 2904074: - Added: the model picker is discovered from the Anthropic Models API, so a new
  model appears without an env edit or a redeploy.
  - Added: a Settings screen (Models | Security) to hide models from the picker
    and refresh the list on demand.
  - Added: `BRAIN_UI_MODEL_DISCOVERY` and `BRAIN_UI_MODEL_TTL_HOURS`.
  - Changed: `BRAIN_UI_CLAUDE_PROFILES` is now only for non-Anthropic endpoints
    and for overriding a discovered model.
  - Changed: `useUIStore`'s `securityPanelOpen` / `toggleSecurityPanel` /
    `setSecurityPanelOpen` are now `settingsPanelOpen` / `toggleSettingsPanel` /
    `setSettingsPanelOpen`.

### Patch Changes

- Updated dependencies [2904074]
  - @schlessera/brain-ui-sdk@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [2c42696]
  - @schlessera/brain-ui-sdk@1.0.0

## 0.3.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.3.0

## 0.2.1

### Patch Changes

- Republish with correct internal dependency pins. The 0.2.0 manifests pinned
  cross-dependencies to 0.1.0, a version that was never published, making five
  of the eight packages uninstallable.
- Updated dependencies
  - @schlessera/brain-ui-sdk@0.2.1

## 0.2.0

### Minor Changes

- rename brainform to brain-kit

### Patch Changes

- Updated dependencies
  - @schlessera/brain-ui-sdk@0.2.0
