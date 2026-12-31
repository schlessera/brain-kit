# New hosted Claude sessions leave out runtime features no hosted surface uses

Ruling of 2026-12-18 on #6501 and #6502, the D1 and D2 follow-ups of the
first-request spike on #5697. It applies the
[provider-history rule](provider-history.md#the-rule) the way the earlier
removals and the token-reminder pin
([runtime-budget-reminders.md](runtime-budget-reminders.md)) do: a new session
fixes its selection before its first provider request, and a resumed session
keeps the one it recorded.

It supersedes one sentence of the 2026-11-20 section of
[claude-code-runtime.md](claude-code-runtime.md): "Plan/worktree modes,
Workflow and ReportFindings remain available". That section kept them because
the direct-runtime probe showed each one runs. This ruling removes them because
no hosted surface uses what they produce, not because they fail; the probe's
outcomes still hold (`provider-request-shape.test.ts`).

## What was measured

The keyless capture in
`packages/ui-backend-claude/tests/first-request-surface.test.ts` (CLI 2.1.293,
Agent SDK 0.3.293) drives a template brain's new hosted chat through the
production turn assembly, the governed worker and the loopback relay. Its first
request carried 193,155 bytes before this change and 166,554 after:

| Group                                  |             Before |                    After |
| -------------------------------------- | -----------------: | -----------------------: |
| CLI built-in tool schemas              |  40,570 (18 tools) |        19,727 (12 tools) |
| Skill listing: runtime-bundled entries | 6,003 (13 entries) | 251 (`plugin-authoring`) |

Every other group, and every remaining built-in's schema, kept its bytes. The
test compares a new chat with the same chat created as a release before 0.46.0
would have created it, and holds both differences exactly.

## Ruling

**Six CLI built-ins join the hosted unused selection** (`HOST_UNUSED_BUILTINS`,
`packages/ui-backend-claude/src/session-request-shape.ts`). Nothing in
`ui-react`, `ui-kit` or `ui-server` renders, approves or follows up any of
them:

| Built-in                        | Hosted reason                                                                                                                                                                                                                                                           |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EnterPlanMode`, `ExitPlanMode` | Every hosted turn starts in `permissionMode: "default"`, so a plan mode ends with its turn, and the host has no plan-review card: `ExitPlanMode` would reach the owner as a generic permission request. A hosted turn that needs a decision ends on `ask_user` instead. |
| `EnterWorktree`, `ExitWorktree` | The runtime's own worktree moves the session into a checkout the host does not track. Hosted worktrees are host-managed (`reference_worktree`), with their own generations, journal and application path.                                                               |
| `Workflow`                      | A workflow runs in the background after the tool returns; the turn's worker and its processes end with the turn, like the native schedules and background agents already removed.                                                                                       |
| `ReportFindings`                | Its findings go to a code-review view the hosted UI does not have; the call reaches nobody.                                                                                                                                                                             |

**The runtime's bundled skills and its workflows are pinned off.** A new hosted
session runs with `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1` and
`CLAUDE_CODE_DISABLE_WORKFLOWS=1` (`BUNDLED_SKILLS_AND_WORKFLOWS_OFF`,
`packages/ui-backend-claude/src/sdk-options.ts`), in the process environment and
in the flag settings' `env`, which outranks a project's own `env`. Both
variables are read by the pinned runtime: the first, like its
`disableBundledSkills` setting, drops the bundled entries from the skill
listing; the second disables workflows for the session. A hosted brain chat
lists the brain's own skills from its project settings, and the bundled ones
(`dataviz`, `update-config`, `keybindings-help`, `code-review`, `simplify`,
`fewer-permission-prompts`, `loop`, `claude-api`, `workflow-authoring`, `run`,
`init`, `security-review`) maintain the runtime itself. `plugin-authoring` is
not covered by the switch and stays listed.

Both apply to **new hosted interactive sessions only**:

- The six names land in the retained disallowed selection of a session this
  release creates. A resumed session keeps the selection it recorded, as every
  earlier removal does.
- `retainSessionRequestShape` records `bundledSkillsAndWorkflows: "off"` with a
  new hosted session's selection, and its digest covers the field. A session
  without the field keeps the runtime's default, so its tools stay
  byte-identical on resume: setting `CLAUDE_CODE_DISABLE_WORKFLOWS` there would
  drop `Workflow` from a tool array the provider has already cached.
- A non-hosted interactive session and an autonomous run are unchanged.

## What a resumed session sees when guidance changes

#5697 cut C6 (shortening the template's `CONTRACT.md`, `CLAUDE.md` and skill
descriptions) asked first whether an existing session would see the change. The
same capture's `guidance` chat answers it for the pinned runtime. When the
owner edits `CLAUDE.md`, adds a skill and edits an existing skill's description
between two turns, the resumed request:

- keeps its tools, system and every earlier message byte-identical;
- carries the changed `CLAUDE.md` whole, once, in a new-tail
  `<system-reminder>` ("Instruction files were re-read…"); an unchanged
  import such as `CONTRACT.md` is not resent;
- lists the added skill in a new-tail skill listing;
- never sends the edited description of a skill it had already listed.

A shorter `CLAUDE.md` or `CONTRACT.md` therefore costs an existing session one
resend of the changed file in the new tail, and a shorter skill description
reaches new sessions only.

## Rejected

- **Remove them from existing sessions too.** It would change a tool array the
  provider has already cached.
- **Keep the six until each is shown to fail inside the hosted boundary.**
  Each one runs; the question is whether anything on the hosted side uses what
  it does, and nothing does.
- **`CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS` and the `claude_code` preset
  text.** Out of scope for #6502; their effect was not measured.
