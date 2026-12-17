# The Claude runtime's budget reminders stay out of provider history

Ruling of 2026-12-09 on #5696. It applies rule 4 of
[provider-history.md](provider-history.md#the-rule) to text that the Claude
runtime adds on its own. Rule 4 itself is unchanged: budgets stay internal.

## What was found

The bundled Claude runtime added two reminders to the model's conversation on
every turn, each as a `<system-reminder>` attachment after the user's prompt
and after each tool-result batch:

- **`budget_usd`**, `USD budget: $<used>/$<total>; $<remaining> remaining`. The
  runtime adds it whenever the SDK option `maxBudgetUsd` is positive. The host
  passed its remaining turn limit there as a second USD stop behind its own.
- **`total_tokens_reminder`**, `<total_tokens>N tokens left</total_tokens>`. This
  is the runtime's own default (`padded-countdown`, server-controlled by a
  remote flag). The same mode also writes a fixed `total_tokens` section into
  the `claude_code` preset system prompt that brain-kit appends to.

Neither breaks the cached prefix: each is new content at the end. Both
are paid as cache reads on every later request, and both tell the model about
a budget brain-kit never meant to share. The keyless guard missed them because
its rule-4 check, `noInternalNotes` (`tests/helpers/provider-history.ts`),
matched only brain-kit's own retired wording.

## Ruling

**`budget_usd`: the host stops passing `maxBudgetUsd`.** The host's mid-turn
block is the turn's USD stop: `observeUsage`
(`packages/ui-server/src/ws/session-run/budget.ts`) prices every completed
response, child responses included, and aborts the turn on a block. The Claude
backend still forwards an explicit `StartTurnRequest.maxBudgetUsd` to the SDK
and still reports `budget_backstop` when one is set. Dropping the public field
or ignoring it would change what an embedder asked for, and nothing in this
ruling covers that.

**`total_tokens_reminder`: pinned off for every session created from now on,
and for every run that persists nothing.** The pin is the environment variable
`CLAUDE_CODE_TOTAL_TOKENS_REMINDER=off` (`TOKEN_REMINDER_OFF`,
`packages/ui-backend-claude/src/sdk-options.ts`). The installed runtime reads
that variable before its `totalTokensReminder` setting and before the remote
flag. The setting is not in the SDK's typed settings. The pin goes into the
process environment and into the flag settings' `env`, which outrank a
project's own `env`.

The pin is fixed for a session's life, the same way the tool-search pin is.
`retainSessionRequestShape` (`packages/ui-backend-claude/src/session-request-shape.ts`)
records `totalTokensReminder: "off"` in the session's retained selection, and
its digest covers the field. A session created before this ruling has no
field, so it keeps the runtime's own countdown and its system prompt stays
byte-identical on resume. Turning the countdown off there would drop the
`total_tokens` section from a system prompt the provider has already cached.
Autonomous runs and handoff preparation are non-persistent, so they are always
pinned. The pin covers direct and relayed turns alike, so a relayed turn no
longer depends on the remote flag's value for this either.

## Proportionate containment

Removing the SDK backstop removes a second USD stop. Answers to the
[checklist](proportionate-containment.md#checklist-for-a-new-or-changed-guard):

- **Trigger and gaps.** The remaining stop fires when a completed response
  observed on the turn's stream takes a turn, conversation or day scope past
  its USD or token block. It does not stop runtime requests that never reach
  the root stream mid-turn: compaction, side queries and the session-title
  helper (#5694). The budget ledger accounts for them after the fact. The
  backstop never covered them reliably either: it compared the runtime's own
  cost estimate with the host's list-price remainder.
- **What it restricts.** The one turn, as before. Nothing wider changes.
- **Restricted mode.** Not applicable: a crossed block stops the turn and keeps
  its partial work for review, as before.
- **Clearing.** Unchanged: the next turn is admitted against the ledger. The
  conversation and day scopes clear as they did.
- **Recording.** A host block is a `budget_block` governance event with
  `stage: "mid_turn"`. The `sdk_backstop` stage stays in the event schema, and
  brain-kit's host path no longer produces it.
- **Scope test.** The mid-turn stop is tested in
  `packages/ui-server/tests/ws-turn-budgets.test.ts`, which fails when the
  `observeUsage` block is disabled.

The reminder pin is not a guard. A managed-policy `env` can still override it
and put the countdown back. That costs tokens, not safety, so the turn is not
refused for it.

## The guard

`noInternalNotes` now also fails on `USD budget:` and `<total_tokens>` in any
captured request, auxiliary and subagent requests included. The Claude
provider-history guard adds four scenarios. A direct, a hosted-budget and a
relayed new session carry neither string. A session created before the pin
keeps its countdown and its system on resume; only the countdown is exempt
there. A subagent's requests carry neither string, and neither does a handoff
summary run launched through its worker. The autonomous containment proof
checks the restricted run and its subagent for both strings.

The breakpoint carrier changes role. While the runtime ended each request
with a system-role reminder, that reminder carried the moving cache
breakpoint. Without it, the user's prompt does. The
[2026-11-26 amendment](provider-history.md#2026-11-26--string-content-equals-one-text-block-4324)
already treats user and assistant messages by the same serializer rule. The
carrier checks therefore identify the carrier by its shape: one text block
with a `cache_control`, resent as a string with the same text and role. They
no longer require the role to be system. Every other byte stays strict.

## Rejected

- **Amend rule 4 to allow the runtime's reminders (option B).** Not selected:
  each reminder is paid on every later request.
- **`CLAUDE_CODE_DISABLE_ATTACHMENTS`.** It turns off every runtime
  attachment, not only these two.
- **Pin the countdown off for existing sessions too.** It changes a system
  prompt that the provider has already cached.
- **Strip the reminders from saved transcripts.** Rule 3 forbids rewriting
  history the provider has already received.
- **Remove `maxBudgetUsd` and `budget_backstop` from the package API.** That is
  a breaking change no ruling covers. The host simply stops setting the field.
