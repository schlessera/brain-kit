# A chat carries only the capabilities its deployment configured

**2026-12-18, maintainer ruling on [#5697](https://github.com/schlessera/brain-kit/issues/5697#issuecomment-7835241447)**
(D3, option B), delivered by [#6503](https://github.com/schlessera/brain-kit/issues/6503).
For the chat bridge it supersedes the "A stable roster" ruling in
[external-compute.md](external-compute.md#settled-by-3107), which registered
the compute tools "whatever the config says". That ruling still holds for the
core MCP server (`brain mcp`), whose six compute tools are unchanged.

## Decision

Four bridge capabilities depend on how the deployment is set up: external
compute, Apify, the host GitHub tools, and Gmail with Calendar. A new
interactive chat lists a capability's tools and brief only when the deployment
has it configured at the moment the chat is created, and keeps that choice for
the chat's life.

- **Configured means the setting the capability cannot work without.** The UI
  server reads it once at boot (`configuredDeploymentCapabilities`,
  `packages/ui-server/src/config/env.ts`): a compute credential bound by
  `BRAIN_UI_COMPUTE_KEYS`, `APIFY_TOKEN`, `BRAIN_UI_GITHUB_TOOLS_TOKEN` and
  `BRAIN_UI_GOOGLE_HOME`. It names the set on every interactive turn as
  `StartTurnRequest.configuredCapabilities`. A handler on the bridge was no
  signal: an interactive turn hands the whole bridge to every capability, and
  the hosts behind it exist whether or not anything is configured.
- **Chosen once, at creation.** The Claude backend reads the request's set
  only for a new session and stores it beside the first append
  (`retainAppend` and `capabilities()`, `sessionPromptContext`,
  `packages/ui-sdk/src/server/session-prompt-context.ts`), as it already
  stores the Calendar roster and the secret capture card. A resumed session
  reads its own set back and ignores the request's.
- **One set decides everything.** The same retained set decides which tools
  the in-process MCP server registers (`createBrainUiMcpServer`,
  `packages/ui-backend-claude/src/ask-user-tool.ts`), which briefs enter the
  retained append and which tools are auto-allowed. A tool outside it is
  refused on every permission path (`toolAvailabilityRefusal`,
  `packages/ui-backend-claude/src/tool-availability.ts`).
- **Older chats keep everything.** A session stored before the set existed
  has no set and reads as all four, so its tools and append stay what they
  were.
- **A configured capability can still refuse.** Policy, the connected account
  and the provider are checked per call inside a retained capability, as
  before. Only the deployment setting decides membership.

Configuring a capability mid-chat reaches new chats only. A running chat is
not told; the owner starts a new one.

## Why

A new chat's first request carried 36,394 bytes for these four capabilities,
19.4% of the 187,265-byte request in #5697's keyless capture. Every turn of
every chat pays for those bytes, and a deployment without the capability gets
nothing for them: each call refuses.

The earlier stable-roster rulings (#2048 A for postures and profiles, and the
compute record's stable roster) protect one property:
a session's tools never change between its turns. Changing the tools, the
system prompt or an earlier message disables the provider's cache
([provider-history.md](provider-history.md), rule 1). Choosing the set once
per session keeps that property. The roster is fixed for each session; it is
no longer the same for every session of every deployment.

## Measured

`packages/ui-backend-claude/tests/first-request-surface.test.ts` captures a new
chat with nothing configured next to a plain one, on the same template brain:
29 bridge tools (32,198 bytes) and three briefs (4,196 bytes) leave the first
request, 36,394 bytes in total, and every other tool and brief byte is
unchanged. `packages/ui-backend-claude/tests/provider-history.test.ts`
(`configured`) opens a chat with GitHub alone, configures all four before the
second turn and none before the third: tools, the roster the backend
assembled, the append, the system prompt and every earlier message stay
byte-identical. The local runtime replays the first turn's tool list on
resume, so only the assembled-roster digest shows a recomputed set; the test
asserts both.

## Alternatives

- **A: keep the stable roster for every session.** Not selected. It pays the
  36 KB on every chat of every deployment, configured or not.
- **Trim per device or per posture (#5697 C10).** Rejected there: the set
  would change within a session when the device or posture does.
- **Tell a running chat that a capability became available.** Out of scope by
  this ruling; adding tools mid-session is the change the provider-history
  rule forbids.
- **Infer the set from the bridge's handlers.** Rejected: the server builds
  every handler whether or not the capability is configured, so the roster
  would not shrink.

## Scope

The Claude backend only. pi still lists all four in every interactive session
and needs its own change ([#6511](https://github.com/schlessera/brain-kit/issues/6511)).
Autonomous rosters were never affected: they never list these tools.
