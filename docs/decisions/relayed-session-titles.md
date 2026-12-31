# Generated titles for relayed Claude sessions

**2026-12-17. Records the mechanism the maintainer selected on 2026-12-09 in
[#5694](https://github.com/schlessera/brain-kit/issues/5694) (option A).** Amends the mechanism in
[cost-tracking.md, "Claude generated titles and helper provenance (#2052)"](cost-tracking.md#claude-generated-titles-and-helper-provenance-2052):
on a relayed turn the host asks for the title explicitly instead of relying on
the runtime's automatic helper. The #2052 ruling itself (keep Claude's
generated titles, custom title → generated title → first prompt) stands.

## Context

Every hosted Claude turn runs on the inference relay, and every relayed turn
pins `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` (`RELAYED_TURN_TRAFFIC_ENV`,
`packages/ui-backend-claude/src/relayed-turn-traffic.ts`) so the runtime opens
no telemetry or feature-flag connection that would taint the session (#3244).
The same flag latches off the runtime's automatic title helper, so no hosted
chat ever got a generated title: the list showed the start of the first
prompt, or of the latest one.

## Decision

- **The host sends the runtime's explicit title request** on a new
  interactive session's first relayed turn: the SDK query's
  `generateSessionTitle(description, { persist: true })`, which sends the
  `generate_session_title` control request (`requestSessionTitle`,
  `packages/ui-backend-claude/src/session-title.ts`). Resumed, autonomous and
  direct turns send none; a direct turn keeps the runtime's automatic helper.
- **It starts when the session's `system/init` arrives,** beside the turn, and
  the stream loop waits for it, at most `SESSION_TITLE_WAIT_MS` and never past
  the turn's abort, before closing the session's input (`runTurnStream`,
  `packages/ui-backend-claude/src/turn-stream.ts`). `init` only follows a
  released prompt, so a turn the prompt gate refuses sends no title request.
- **`persist: true`, not `renameSession()`.** The runtime saves the title as
  an `ai-title` entry, which a later rename (a `custom-title`) still outranks.
- **The description is capped on the host** at `SESSION_TITLE_DESCRIPTION_MAX`
  (2,000 characters from the start of the user's own prompt, without the
  host-context block). The runtime's own input cap is behind a feature flag
  that a relayed turn never fetches.
- **The method is not public API.** It appears in no `.d.ts`. A missing method,
  a throw or a rejection is logged and the session keeps its first prompt as
  title; the turn never fails for it. `packages/ui-backend-claude/tests/relayed-title.test.ts` pins it
  against the installed runtime.

## Measurements

Offline capture against SDK 0.3.293 / CLI 2.1.293, with the production turn
options, the production stream loop, no external network and the host's
managed settings masked (`packages/ui-backend-claude/tests/fixtures/relayed-title-probe.ts`):

| Question                                            | Result                                                                                                                                                                         |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Before the change: title request on a relayed turn? | None. One relayed request; the list title was the first prompt with its host-context block.                                                                                    |
| Does the explicit request work with the pin set?    | Yes. One more request, tool-free, through the relay; title returned and listed.                                                                                                |
| Any other connection?                               | None, in every scenario.                                                                                                                                                       |
| What is saved?                                      | `ai-title` entries only; a rename adds a `custom-title`, which the list then shows.                                                                                            |
| Does it reach the main history?                     | No. The resumed turn's request carries three messages and no title text.                                                                                                       |
| 53,232-character first prompt                       | 2,000 characters sent with the cap; all 53,232 without it.                                                                                                                     |
| Model with every alias mapped to a proxy's model    | The aliased model, the same as the main request.                                                                                                                               |
| Session or lane check refusing the request?         | None observed.                                                                                                                                                                 |
| OTLP title-usage receipt (#2052)                    | Absent: the pinned runtime exports no OTLP log, so title coverage stays `unknown`. The result's `modelUsage` includes the helper's tokens, so overall spend retains them once. |

The hosted runner suites show the same: the relay carries the title request
with the turn's own credential (the host login, or an API-billed profile's key
injected by the relay), its egress record lists it as inference, and the
keyless provider-history guard holds every main request byte-identical.

## Rejected

- **Narrower traffic opt-outs** (the issue's fallback). Not needed: the
  explicit request works under the existing pin, so #3244 is untouched.
- **`renameSession()` with a host-generated title.** It writes a custom title,
  which reads as a user rename and outranks everything.
- **Options B and C** of the issue (a host-side label or title model): not
  selected.

## Consequences

- A new hosted chat's list title is the generated one once its first turn
  completes. Existing chats keep their titles.
- Title usage on a relayed turn is unattributed (`coverage: "unknown"`), as
  #2052 requires for missing evidence; it is not zero.
- A session whose title request fails still lists its latest prompt, host
  context included, as before
  ([#6395](https://github.com/schlessera/brain-kit/issues/6395)).
