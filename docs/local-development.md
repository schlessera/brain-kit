# Local development on an ordinary filesystem

brain-kit's interface normally needs a hosted Linux machine with native managed
storage. Local mode lets a contributor run the same interface on their own
machine without it, with fewer protections, and says which ones are missing.
This page says what works where. The reasons are in the
[local mode](decisions/local-development-mode.md) and
[capability report](decisions/local-capability-report.md) decisions.

**Local mode is for one developer on one machine.** It is not a way to host
brain-kit, and a local run is not evidence that hosted containment works.

## Settings

| Variable               | Values                      | Meaning                                                                                                       |
| ---------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `BRAIN_UI_MODE`        | `hosted` (default), `local` | Which guarantees the host must provide. Any other value refuses to boot.                                      |
| `BRAIN_UI_LOCAL_TRUST` | absolute path of the brain  | Allows that repository's code to run, for this server process. Local mode only; must be the configured brain. |

Local mode refuses to boot with an unset or non-loopback `HOST`, `TRUST_PROXY`, a
non-loopback allowed or public origin, a native manager socket, or no `DB_PATH`
file. It also refuses when the server was started from inside the brain: Bun has
then already loaded the brain's `bunfig.toml` and `.env`.

Before trust the server writes nothing in the repository and starts nothing
there, Git included. Trust belongs to the directory that was there at boot, not
to its path: replace it and the server stops running its code until a restart.

## Modes

|                 | Hosted                   | Local, before trust | Local, trusted                      |
| --------------- | ------------------------ | ------------------- | ----------------------------------- |
| Native manager  | Required                 | Not used            | Not used                            |
| Repository code | Runs in isolated workers | Never runs          | May run with the developer's access |
| Agent turns     | Yes                      | No                  | Interactive and voice host tasks    |
| Unattended work | By policy                | No                  | No                                  |

## What works on each platform

"Live" means the server decides by checking the machine, not by its name. An
entry is evidence only where [Observed platforms](#observed-platforms) says so.

| Capability                       | Linux, ext4          | Linux without namespaces | WSL2, Linux filesystem | WSL2, Windows-mounted | Hosted, native                         |
| -------------------------------- | -------------------- | ------------------------ | ---------------------- | --------------------- | -------------------------------------- |
| Sign-in, Settings, status        | Yes                  | Yes                      | Yes                    | Yes                   | Yes                                    |
| Browse files as data             | Yes                  | Yes                      | Yes                    | Yes, unproven         | Yes                                    |
| Recorded sessions                | Yes                  | Yes                      | Yes                    | Yes, unproven         | Yes                                    |
| Search, graph, modules, briefing | Trusted              | Trusted                  | Trusted                | Trusted, unproven     | Yes                                    |
| Chat turns                       | Trusted              | Trusted, no isolation    | Trusted, live          | Trusted, unproven     | Yes                                    |
| Voice host tasks                 | Trusted              | Trusted, no isolation    | Trusted, live          | Trusted, unproven     | Yes                                    |
| Turn journal and Undo            | No                   | No                       | No                     | No                    | Yes                                    |
| Managed sources, worktrees       | No                   | No                       | No                     | No                    | Yes                                    |
| Schedules, queue, cron           | No                   | No                       | No                     | No                    | By policy                              |
| Worker isolation                 | Live                 | None                     | Live                   | Live                  | Kernel                                 |
| Network control                  | Live, with isolation | None                     | Live                   | Live                  | Application proxy in a kernel boundary |
| Memory, CPU and process limits   | Live                 | Live                     | Live                   | Live                  | Kernel                                 |
| Storage limits                   | None                 | None                     | None                   | None                  | Kernel, by quota                       |

## Operations and what each requires

An operation checks its own row before any effect. Symbols name the current
owner of the native or worker requirement in hosted mode.

| Operation                              | Requires                                         | Before trust | Trusted | Hosted owner                                                                    |
| -------------------------------------- | ------------------------------------------------ | ------------ | ------- | ------------------------------------------------------------------------------- |
| Boot                                   | Explicit mode, loopback, state outside the brain | Yes          | Yes     | `createApp`, `packages/ui-server/src/app.ts`                                    |
| Sign in, status, recheck               | Nothing further                                  | Yes          | Yes     | `createStatusRoutes`, `packages/ui-server/src/routes/health.ts`                 |
| Browse and read files                  | Safe path inside the brain                       | Yes          | Yes     | `createFilesRoutes`, `packages/ui-server/src/routes/files.ts`                   |
| Read recorded sessions                 | Operational state                                | Yes          | Yes     | `createSessionRoutes`, `packages/ui-server/src/routes/sessions.ts`              |
| Evaluate configuration or run the CLI  | Trust                                            | No           | Yes     | `createHostBoundary`, `packages/ui-server/src/brain/host-boundary.ts`           |
| Start a turn                           | Trust, policy that allows it, credentials        | No           | Yes     | `createGovernedTurns`, `packages/ui-server/src/brain/governed-turn.ts`          |
| Launch a worker                        | Live worker host, or trusted reduced isolation   | No           | Yes     | `launchAgentWorkerAsync`, `packages/host-runtime/src/server/worker-launcher.ts` |
| Record and undo a turn                 | Native checkpoint                                | No           | No      | `createTurnJournal`, `packages/ui-server/src/brain/turn-journal.ts`             |
| Edit the governance policy in Settings | Native journal                                   | No           | No      | `createTrustSettings`, `packages/ui-server/src/brain/trust-settings.ts`         |
| Acquire a managed source or worktree   | Native reference pool                            | No           | No      | `createReferenceSources`, `packages/ui-server/src/brain/reference-source.ts`    |
| Run unattended work                    | Hosted mode                                      | No           | No      | `runAutonomousTurn`, `packages/ui-server/src/inbox/autonomous-turn.ts`          |

## Turns in a trusted repository

- **Isolation is decided for each turn.** When this machine passes the worker
  check, the agent runs in the same sandbox as on a hosted server. When it does
  not, the agent runs as an ordinary program with your own access to files,
  processes and the network.
- **Trust covers everything the agent runs.** Without isolation, a command can
  read your saved logins. The agent is told not to, but nothing stops it.
- **Undo is not available** and no change is recorded for it. Commit before a
  larger task.
- **Permission cards, command rules, budgets, time limits and Stop** work as on
  a hosted server.
- **Stop ends what the turn started.** Without isolation, a program that
  detaches itself completely can outlive the turn.
- **A handoff summary** needs an autonomous run, so it is not available.

A turn is refused before anything starts when the repository's policy asks for
more than this machine can enforce. The message names the rule. The list is in
[the decision](decisions/local-development-mode.md#5-a-stronger-repository-policy-wins).

### Repositories

Local mode works in the repository you opened. An agent there can use Git as it
would in a terminal. Managed sources and managed worktrees need native storage:
the agent's request is refused before anything is fetched or created, and its
answer says to work in the opened repository. Your own worktrees, other
repositories and unsaved changes are never cleaned up.

### Agent accounts

The server makes model requests itself and gives the agent a placeholder, so
most accounts work without the agent holding a key. A pi account that this
route does not carry (for example a Google API key) still works here: the agent
then receives that one provider's login or key, and can read it.

A custom endpoint may receive a key only when it is listed in
`BRAIN_UI_PI_CREDENTIAL_ORIGINS`, as `provider=origin` entries separated by
semicolons. A login that runs a command to get its key is refused.

## Capabilities

`GET /api/status` lists each capability with its availability, guarantee and
evidence. "Baseline" is the guarantee the mode is measured against when the
server decides whether to show LIMITED.

| Id                      | Group      | Label                                             | Baseline    | Fresh for |
| ----------------------- | ---------- | ------------------------------------------------- | ----------- | --------- |
| `browse`                | can do     | Browse files and past sessions                    | —           | 5 minutes |
| `repository_code`       | can do     | Use search, modules and the brain's configuration | —           | 1 minute  |
| `agent_turns`           | can do     | Chat with an agent                                | —           | 1 minute  |
| `voice_tasks`           | can do     | Ask for work in a live conversation               | —           | 1 minute  |
| `undo`                  | can do     | Undo agent changes                                | —           | 5 minutes |
| `managed_sources`       | can do     | Use managed sources                               | —           | 5 minutes |
| `managed_worktrees`     | can do     | Use managed worktrees                             | —           | 5 minutes |
| `unattended`            | can do     | Run scheduled and queued work                     | —           | 5 minutes |
| `worker_isolation`      | protection | Agent isolation                                   | kernel      | 1 minute  |
| `network_control`       | protection | Network control                                   | application | 1 minute  |
| `credential_separation` | protection | Credential separation                             | application | 1 minute  |
| `resource_limits`       | limit      | Memory, CPU and process limits for a task         | —           | 1 minute  |
| `process_limits`        | limit      | Limits on each process                            | —           | 1 minute  |
| `temporary_storage`     | limit      | Temporary storage limit                           | —           | 1 minute  |
| `storage_limits`        | limit      | Disk limits                                       | —           | 5 minutes |
| `spending_limits`       | limit      | Spending limits                                   | —           | 5 minutes |

A probe has two seconds. One that takes longer is `unknown` with the reason
`probe_timeout`; it is not retried until the next read after its window or a
**Check again**. An observation dated in the future is `unknown`. Trust, policy
and brain identity have no window: each operation reads them.

Unattended work is `disabled` in local mode, so it does not show LIMITED. A
limit is listed with its strength but never shows LIMITED by itself.

### Where the interface shows it

**Settings > System** lists every row above with its availability, protection
and evidence, the reason, and one remedy. It is also where resource limits are
listed. **LIMITED** appears in the phone header, or near the bottom of the
desktop rail, while the server's `limited` summary is active; it opens System.
A chat, a voice conversation, Undo and a refused source or worktree each say
in one sentence what is missing, with **Details** leading to its row.

Nothing in the interface turns a protection on or off. **Check again** repeats
the server's checks; it does not trust a repository or change the mode
([decision](decisions/system-capabilities-page.md)).

### Reasons and remedies

| Reason                            | What it means                                                               | Remedy                                                        |
| --------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `snapshot_unavailable`            | This filesystem cannot take the checkpoints that Undo needs.                | `use_git_history`: Use the repository's own Git history.      |
| `reference_pool_unavailable`      | Managed sources need native storage.                                        | `use_selected_repository`: Work in the repository you opened. |
| `worktree_allocation_unavailable` | Managed worktrees need native storage.                                      | `use_selected_repository`                                     |
| `namespaces_unavailable`          | This machine does not let the server isolate an agent.                      | `see_isolation_guide`: Read how to enable it.                 |
| `cgroups_unavailable`             | The server cannot set memory, CPU and process limits for a whole task.      | `see_isolation_guide`                                         |
| `rlimits_partial`                 | Some limits on each process do not apply.                                   | `see_isolation_guide`                                         |
| `temporary_storage_unlimited`     | Nothing limits how much temporary space a turn can use.                     | `watch_disk_space`                                            |
| `quota_unavailable`               | Nothing limits how much disk a turn can use.                                | `watch_disk_space`: Keep enough free space.                   |
| `egress_control_unavailable`      | Agents can reach any address without being recorded.                        | `see_isolation_guide`                                         |
| `stronger_policy`                 | This repository's policy asks for a protection this machine does not have.  | `use_hosted`: Run this repository on a hosted server.         |
| `protection_unverified` | This repository's protected files could not be checked, so an isolated agent cannot start. | The refusal names the file. |
| `pre_trust`                       | The server was not told to trust this repository, so its code does not run. | `restart_with_trust`: Restart with `BRAIN_UI_LOCAL_TRUST`.    |
| `identity_changed`                | The brain directory was replaced after the server started.                  | `restart_with_trust`                                          |
| `credentials_not_configured`      | No agent account is set up.                                                 | `configure_profile`: Set up an account in Settings.           |
| `native_credentials`              | An agent can read its account's credentials.                                | `see_isolation_guide`                                         |
| `disabled_in_local_mode`          | Local mode does not run work without you.                                   | —                                                             |
| `turned_off`                      | Turned off in the server's settings.                                        | —                                                             |
| `estimated`                       | Spending is estimated from reported usage, so a limit can be passed.        | —                                                             |
| `mode_unsupported`                | This action is not available in local mode.                                 | —                                                             |
| `probe_timeout`                   | The check did not finish in time.                                           | `check_again`: Check again.                                   |
| `probe_failed`                    | The check could not be completed.                                           | `check_again`                                                 |

A refused HTTP operation answers `503` with `error: "capability_unavailable"`,
`capabilityId`, `reason`, `message` and, when there is one, `remedy`. Nothing has
been changed when it is returned. A refused turn ends with a WebSocket `error`
whose code is `CAPABILITY_UNAVAILABLE`.

## Observed platforms

Only a dated observation is evidence. Everything else above is the intended
behaviour, still to be proven on that platform.

| Date       | System                                            | Brain filesystem | Namespaces                                    | Resource limits                                 | What was observed  |
| ---------- | ------------------------------------------------- | ---------------- | --------------------------------------------- | ----------------------------------------------- | ------------------ |
| 2026-12-30 | Linux 7.0.0, x86-64, Bun 1.4.4, bubblewrap 0.11.1 | ext4             | User and process namespaces work unprivileged | cgroup v2 with cpu, memory and pids controllers | Host features only |

WSL2, on either filesystem, has not been observed.
