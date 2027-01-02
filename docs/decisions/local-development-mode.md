# Decision — an explicit local-development mode beside hosted mode

**2026-11-02, maintainer rulings on epic
[#3133](https://github.com/schlessera/brain-kit/issues/3133); specified for
[#3134](https://github.com/schlessera/brain-kit/issues/3134).**
Amends, for local mode only, the storage requirement of
[native-brain-storage.md](native-brain-storage.md), the isolation-before-start
rule of [policy-write-boundary.md](policy-write-boundary.md) and
[governed-writable-workers.md](governed-writable-workers.md), and the native
prerequisites of [reference-worktrees.md](reference-worktrees.md),
[reference-pool-accounting.md](reference-pool-accounting.md) and
[managed-worktrees.md](managed-worktrees.md). Hosted mode keeps every one of
those rules unchanged.

What each capability does on each platform is in the living specification,
[docs/local-development.md](../local-development.md). How it is reported is in
[local-capability-report.md](local-capability-report.md).

## Decision

### 1. Two explicit choices, both made at startup by the person at the host

- **Mode.** `BRAIN_UI_MODE` is `hosted` (the default) or `local`. Any other
  value refuses to boot. Nothing else selects local mode: a missing native
  socket, a failed probe or a manager outage still refuses a hosted boot.
- **Repository trust.** `BRAIN_UI_LOCAL_TRUST` names the absolute path of the
  brain whose code may run. It is valid only in local mode and only when it
  resolves to the configured brain. Without it, local mode starts *before
  trust*.
- Trust lasts for one server process. It is bound to the brain directory's
  resolved path, device and inode, and is checked again at each operation. It
  is never stored, and Settings, **Check again**, a browser, the repository or
  speech cannot grant it. To grant or withdraw it, restart the server.

The mode name authorises nothing by itself. Each operation names what it needs
and is refused when that is missing.

### 2. Local mode serves one machine

Local mode refuses to boot with a non-loopback bind address, a proxy-trust
setting, a non-loopback allowed or public origin, or a configured native
manager socket. The existing authentication and origin checks stay in force on
loopback. Operational state still has to live outside the brain.

### 3. Before trust, nothing from the repository runs

The server reads files as data. It does not evaluate the brain's configuration,
modules, hooks, renderers or extensions, run the `brain` CLI or Git in the
repository, probe agent runtimes there, or start an agent. It does not write to
the repository. Sign-in, status, Settings, plain file browsing and recorded
session navigation work. Everything else is refused before any effect, with a
stable reason.

The same holds for the developer's accounts: no request leaves for one because
of what the repository says. Its policy is shown as a file. An account's own
state is shown without comparing it with the policy, a result that depends on
the policy is withheld with the reason, and an action the policy directs is
refused. Taking Google consent back and disconnecting an account stay possible.
Settling or stopping an Apify run this server started earlier is owned cleanup,
not the repository's direction, and continues.

### 4. After trust, a turn may run with less OS isolation, and says so

- Interactive Claude and pi turns, and the host tasks of a live voice
  conversation, may run. When this machine passes the live worker-host check,
  the turn runs in the existing worker sandbox with the `governed` layout.
  When it does not, the turn runs as an ordinary child process with the
  developer's own file access.
- Choosing between those two is automatic only here, after both explicit
  choices. The report and the affected action state which one applies.
- An isolated turn accepts packages that share storage with a package manager's
  cache, or that link outside the brain, as `bun install` and `bun link` leave
  them. This covers `node_modules`, `workspaces` and a scratch folder that is
  read-only for the turn: each is a read-only mount for the whole turn. A file
  with another name in the writable part of the brain still refuses the turn.
  Nothing outside the brain is writable there. A hosted turn falls back to an
  immutable native view for these; local mode has none.
- A protected file that still cannot be checked refuses the turn and names the
  file. It never falls back to no sandbox: an earlier isolated turn could have
  caused it.
- Kept in both cases: tool permission cards, command rules, budgets, tool-call
  and time caps, cancellation, the writer gate, input validation, a filtered
  environment and private per-turn temporary directories.
- Absent in both cases: the native journal, Undo, native checkpoints and native
  hard storage limits. Absent without a sandbox: protected-path mounts, the
  hidden credential and state directories, process containment and control of
  the worker's own connections.
- Without a sandbox, closing a turn ends the worker's session, every process
  whose environment names the worker's private directory, and their children. A
  process that is replacing its program shows no environment for a moment, so
  the turn does not end until that has settled. A process that leaves all three
  before the server has read it is tracked only when the worker has a cgroup.
- An end is reported only when it is confirmed. A process that the server could
  not read, because the read failed or because the process hides itself as a key
  agent does, is never taken as ended. It is not signalled either, because it
  may be the developer's own. It is set aside only when it is older than the
  worker (or than the launch, when that failed before the worker's start time
  was read), belongs to another account, or has a live parent that is neither
  the worker's nor able to adopt the worker's orphans. Otherwise that turn ends
  with an error after five seconds, its allowance stays held, and the server
  checks again, at most 30 seconds apart, until the end is confirmed. Other
  turns go on.
- A session's handoff summary is written by an autonomous run, so it is refused
  in local mode.

**Trust therefore means:** the repository's code and any command the agent runs
can read and change whatever the developer's account can, including saved
credentials. The product says this where trust is explained.

### 5. A stronger repository policy wins

The governance policy is read as data at each turn. A turn is refused, before
any process starts, when the policy or the session's own preference asks for
something local mode cannot enforce:

| Requirement in the policy | Why it is refused |
| --- | --- |
| `profiles.<origin>: strict`, or a session set to strict | Needs an immutable native checkpoint |
| any `providers` rule | Needs folder masks and the host relay's proven recipient |
| `scope.max_files_changed` or `scope.max_bytes_written` below the built-in | Counted by the native journal |
| no sandbox, and any `protect` entry | Needs protected mounts |
| no sandbox, and `egress.mode: allowlist`, any `egress.deny` or `egress.max_bytes_per_turn` | Needs the turn egress proxy |
| no sandbox, and a `taint.egress.allow` entry or a `taint.classifier` other than `off` | Needs the turn egress proxy |
| a policy file that does not parse | A stronger rule cannot be ruled out |

`governed`, the built-in default, is not a stronger requirement: reducing its
isolation is exactly what the maintainer's ruling allows after trust.

### 6. Credentials stay with their profile

Every local turn prefers the relays a hosted turn uses, with a sandbox or
without one, and its worker then holds only placeholders. The difference is
reach: without a sandbox a command can still read the developer's own login
files, because nothing hides them.

One case uses a native login. A pi profile the inference relay does not carry
receives its own saved login or named API key. A hosted server still refuses
it. The host gives that one worker the selected provider's entry only. It
refuses a credential that runs a command, and an endpoint not allowed to receive
the credential. With a sandbox its requests go through the turn egress proxy.
Claude always uses the relay, so its billing route does not change.

No other profile's credential and no unrelated server variable is passed.
Values never appear in logs, events, status, the repository, the browser or
conversation history.

### 7. Curated writes, Undo and managed Git

- After trust, owner-initiated edits that use the writer gate and the
  application's own validation work. Edits that depend on the native journal or
  a native checkpoint are refused, governance-policy edits included. An agent's
  policy proposal is refused before its card, and a chat offers no saved trust
  rule: an approval must never lead to a write that cannot happen.
- Undo is unavailable, not empty. The product says that changes in this mode
  are not recorded for Undo and points to the repository's own Git history.
- The chosen repository is the only repository local mode works with. Managed
  source acquisition, workspaces and worktrees are refused before a fetch,
  copy or allocation. There is no portable allocator and no automatic clone,
  fetch or clean-up. The agent's tools for them stay listed and answer with that
  refusal, so the agent says what is missing instead of cloning in their place.
- What an earlier hosted run recorded about managed sources and worktrees is
  neither read for work nor recovered, changed or deleted.

### 8. Unattended work stays off

Schedules, queue dispatch, cron and any autonomous profile are refused in local
mode, trusted or not.

## Why

- **Development was impossible, not merely reduced.** `createApp` refused every
  host without the native manager before it opened a port, so a contributor on
  ext4 or WSL could not even see the interface.
- **Mode and trust answer different questions.** One says which guarantees the
  owner accepts from the machine; the other says whose code may run. Joining
  them would make looking at an unfamiliar repository the same as running it.
- **Process lifetime needs no new authority store.** A stored grant would need
  revocation, identity migration and protection from the repository it covers.
- **One composition.** Local mode replaces the native services inside
  `createApp` with ones that refuse. A second application would drift from the
  routes, authentication and disposal that hosted mode proves.

## Containment checklist

Answers to [the checklist](proportionate-containment.md#checklist-for-a-new-or-changed-guard).

1. **Triggers.** A missing capability, missing trust, a changed brain identity,
   a stronger policy, an invalid mode setting, or a worker without a sandbox
   whose end is not confirmed.
2. **Restricts.** One operation, or that worker's turn and its allowance. Only
   an invalid or contradictory startup setting refuses the boot, because there
   is no safe reading of it.
3. **Restricted alternative.** Before trust is the restricted mode; after
   trust, a turn uses the sandbox when it can.
4. **Clears.** An evidence failure clears at the next operation or **Check
   again**. An unconfirmed end clears by the server's own repeated check. A
   changed identity or missing trust needs a restart, because it needs a
   person's judgment.
5. **Recorded.** In the capability report, in the refused operation's typed
   reason and in the server log. An unconfirmed end is also in the turn's
   Activity, with the processes or the read error that caused it.
6. **Another scope stays usable.** Unrelated navigation is tested while an
   operation is refused.

## Consequences

- [#3135](https://github.com/schlessera/brain-kit/issues/3135) adds the report,
  [#3136](https://github.com/schlessera/brain-kit/issues/3136) the mode and
  pre-trust start,
  [#3137](https://github.com/schlessera/brain-kit/issues/3137) trusted turns,
  [#3138](https://github.com/schlessera/brain-kit/issues/3138) the repository
  rules, [#3139](https://github.com/schlessera/brain-kit/issues/3139) the
  interface and [#3140](https://github.com/schlessera/brain-kit/issues/3140)
  the documented command, which chooses the mode itself and trust only with
  `--trust`. Linux evidence may land before WSL evidence, which is
  recorded separately.
- `brain-hosting-template` generates hosted installations only, so it needs no
  change.
- A local run is never evidence that hosted containment works.

## Alternatives rejected

- **Fall back automatically when the native manager is missing.** An outage or a
  typo would silently remove a hosted guarantee.
- **Trust from Settings or a stored list.** The surface asking for trust would
  be reachable by the thing being trusted.
- **Full copies in place of native checkpoints.**
  [native-brain-storage.md](native-brain-storage.md) already rejects them; the
  cost and the false claim of equivalence are the same here.
- **A portable allocator for managed sources and worktrees.** It would need its
  own ownership, capacity, restart and clean-up rules, and could still not give
  snapshot isolation, shared-extent accounting or write-time quotas.
- **Always run local turns without a sandbox.** Simpler, but it discards a
  protection many Linux machines have.
- **Refuse trusted turns without a sandbox.** Safer, but the maintainer chose
  disclosed reduced isolation so that ordinary WSL and restricted Linux hosts
  can develop the real agent paths.
