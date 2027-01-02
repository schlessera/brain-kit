# Local development on an ordinary filesystem

brain-kit's interface normally needs a hosted Linux machine with native managed
storage. Local mode lets a contributor run the same interface on their own
machine without it, with fewer protections, and says which ones are missing.
This page says what works where. The reasons are in the
[local mode](decisions/local-development-mode.md) and
[capability report](decisions/local-capability-report.md) decisions.

**Local mode is for one developer on one machine.** It is not a way to host
brain-kit, and a local run is not evidence that hosted containment works.

## Start it

From a checkout of this repository, after `bun install --frozen-lockfile`:

```sh
bun run dev:local --sample --state /path/to/state          # the fictional Odysseus brain
bun run dev:local --brain /path/to/brain --state /path/to/state
```

It builds this checkout's current packages and interface, then serves them on
`http://127.0.0.1:3000` until Ctrl+C. It needs no root, no Btrfs, no native
manager and no model key. `--port` picks another port.

- **It never guesses a repository.** Name one with `--brain`, or ask for
  `--sample`. `BRAIN_PATH` and other variables do not choose one.
- **Nothing in the repository runs until you add `--trust`.** Without it you can
  browse files and past sessions. Trust lasts for that run only, and applies to
  the sample too. The command ignores `BRAIN_UI_LOCAL_TRUST`.
- **Making the sample ignores your Git settings.** It is committed as Odysseus,
  unsigned and without hooks, and nothing in your settings or in another
  repository changes. After that the sample is an ordinary repository: Git run
  in it later, by you, the server or an agent, reads your settings as usual.
- **Search and the graph** need the brain's own index and `brain` command. The
  trusted sample gets both. It is indexed once: a start that was interrupted
  while indexing leaves that to the next trusted start. In your own brain,
  install its packages and run `brain index`.

Once the server runs, the command exits with 0 after Ctrl+C or a termination
signal. While it still indexes the trusted sample, it exits with 130 after Ctrl+C
and 143 after a termination signal. It exits with 2 when an argument is missing
or wrong, and 1 when the server refuses to start.

### Who owns which files

| Where                          | Owner                | Clean-up                                                                                                       |
| ------------------------------ | -------------------- | -------------------------------------------------------------------------------------------------------------- |
| `--state`                      | This command         | Kept between runs. Delete the directory to start over. It must be new or empty, or one the command made.       |
| `--state`/`sample-brain`       | This command         | A Git repository copied once from the fixture corpus. Agent changes stay in it.                                |
| `--brain`                      | You                  | See below. Before trust nothing is written there. After trust an agent, or an edit you make, may be.           |
| Temporary files of a turn      | The server           | In `TMPDIR`, or `/tmp`. Removed when the turn's end is confirmed. See below. A killed server can leave some.   |
| Agent sessions and logins      | The agent's own tool | In its own folders, such as `~/.claude` and `~/.pi/agent`. This command never deletes them.                    |
| Built packages in the checkout | The repository build | `bun run clean`                                                                                                |

Without isolation, a turn's end is confirmed only when the server could read
every process that may belong to it. One that hides itself, such as a `gpg-agent`
that a signed commit started, cannot be read. The turn then ends with an error,
its Activity shows the process number, and the server checks again until that
process has ended.
The server never ends a process it cannot identify. Other turns still run.

The server never prunes `.brain/scratch` in a local repository: not when it
starts, not every hour, and not when a tool asks. A hosted server does.
To free that space, run `brain scratch prune` yourself. **Free up** in Settings
needs the hosted maintenance worker and is refused here. A `brain` command that
prunes as part of its own work, such as `brain maintain` or a `--scratch` export,
still does so when you or an agent runs it.

A turn doesn't remove scratch files either. A package manager can leave files in
scratch that are hard links to its own cache, as `bun install` does. A hosted
server unlinks those before a turn, because writing to one changes the other
file too. A local server leaves them and makes scratch read-only for the turn:
an isolated agent gets the folder as a read-only mount, and an agent without
isolation is told not to write there. To get it back, remove that folder, or
install with `bun install --backend=copyfile`. The next turn checks again.

An isolated turn also starts beside such files in `node_modules` and in
`workspaces`, which are read-only for it as well. A file that also has a name
in a part of the repository the agent can write refuses the turn, and the
refusal names it.

A prune keeps every scratch file that a chat links to. Local servers on the same
repository share that list, in `.brain/scratch-pins`. Each adds the links of its
own chats and takes out only those of its own deleted ones, so it doesn't matter
which server looked last. The limits:

- While a running server has not read all its chats, the prune removes nothing
  and says why. A server that stopped before it was done no longer counts. If it
  ran in another container, that takes up to two hours after its last try, and
  then another server's next hourly look.
- A link stays when only a deleted or copied state directory, or an earlier
  hosted server, could take it out. The file then stays too. `brain scratch clean`
  removes all scratch files, linked or not.
- Only servers that have this rule keep it. Don't run an older version, or a
  hosted server, on the same repository at the same time.
- An index of links can't protect a file from an agent or a command that deletes
  it directly.

Files you upload to a chat go into the repository, under `.brain-ui/attachments`,
and what arrives in the Inbox under `.brain-ui/inbox`. Another local server can
use the same repository with a state directory of its own, so the server records
each file it creates there, by inode and birth time, in its state directory. By
itself it removes, moves or replaces only a file with such a record:

- An upload goes once no chat has used it for seven days, or an hour after it
  arrived if none ever did. Its space is then free.
- A half-finished upload goes at the next start, once the server that received
  it has stopped.
- Everything else stays, in a trusted repository too: uploads of another state
  directory or of a hosted server, files put in by hand, and an index an older
  version left beside your documents. The server doesn't take unknown files over.
- A photo that would replace a file without a record is refused with `409`.

What this can't do:

- A copied or restored state directory has no record that counts. It never
  removes an upload the original made. It forgets an expired one, which stays.
- A filesystem without birth times gives no proof that lasts. The server clears
  up after its own requests, but after a restart what it stored stays, also when
  it expires. A contact sheet stored before the restart can't be replaced, so an
  open photo set may have to be started again.
- A server killed in the moment between creating a file and recording it leaves
  that file.
- A server in another container can't be seen to have stopped. Its half-finished
  uploads stay, and the space they reserved is given back after an hour.
- A file that stays after its record is gone no longer counts toward the upload
  limit. Remove such files yourself.

**Caches of a release before 0.44.0.** `.context-cache.jsonl` and
`.asset-cache.jsonl` beside your documents hold generated text you may have paid
for. Any index moves their lines into `.brain-cache/` and deletes them. A hosted
server starts that at boot. A local server never does. While one of the files is
there, it starts no command that would index:

- Search, files and chats work. The index doesn't pick up new edits, except
  those an approved proposal makes.
- Adding a note is refused, and the answer says why. The hygiene review only
  says that it failed. The server log names the cause at the start and after a
  turn.
- To move them, run `brain index` yourself. The server then works in full again,
  without a restart. An interrupted hygiene check waits for the next start.
- `brain sync` also indexes. The **Sync** button, or an agent you let run a
  `brain` command, therefore moves them too.

An approved proposal is indexed by an operation of the installed
`@schlessera/brain` that keeps these files. If that package is older than the
server and lacks the operation, the edit is saved but not indexed, whether or
not such a file is there. The server then refuses searches instead of answering
without the edit, and the refusal names the installed version. Install the
matching release, restart the server and run `brain index`, which moves the
files as above.

An ordinary index also drops lines from `.brain-cache/` that no document can use
any more. That is the same in a local repository.

**Protected files.** When a protected name, such as a new `.env.local`, appears
while an isolated agent works, the server moves it into its state directory and
logs that. It can't tell who made the file. Take it back from there.

An interrupted media clean-up of the hygiene review is not undone at the next
start, because a local server has no file snapshots to undo it from.

The state directory and the brain may not contain each other. A failed start
closes what it opened and leaves both in place, so you can run it again.

**Keep the temporary folder on a Linux filesystem.** Every agent, isolated or
not, talks to the server through pipes made there. A Windows folder mounted in
WSL2 cannot hold them. The server then refuses chat turns and voice tasks, and
says to restart it with another `TMPDIR`. Files, search, sessions and Settings
keep working. It never picks another folder by itself. The brain and the state
are separate choices: neither moves the temporary folder.

This is the server's own check of one folder. It does not mean that the machine
lacks namespaces, and it has nothing to do with the native storage of a hosted
server. With `TMPDIR` on Linux the same machine isolates its agents.

### Sign-in

The server listens on this machine only and answers only to `127.0.0.1` and
`localhost`. By default it asks for no password, so **every user of this machine
can open it**. On a shared machine set `AUTH_MODE=password` and
`BRAIN_UI_PASSWORD_HASH`.

### Use your own accounts

This is manual use with real accounts, and it can cost money. Automated tests
never do this. A missing account affects only what needs it, and an account does
nothing for the repository before trust. Status and Settings then still show the
account itself. A connected Google account is not asked anything: its services
stay unchecked, and Settings says why. You can still disconnect it. An
`APIFY_TOKEN` is not used for the repository either.

| Account     | How the server finds it                                                                                                                                                                                                                               |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude      | The login of the `claude` command on this machine, or a `CLAUDE_CODE_OAUTH_TOKEN` made with `claude setup-token`. An API key works through a profile in `BRAIN_UI_CLAUDE_PROFILES` ([details](../packages/ui-backend-claude/README.md)).              |
| pi          | The login of the `pi` command in `~/.pi/agent/auth.json` (or `PI_CODING_AGENT_DIR`), or that provider's variable. Add profiles with `BRAIN_UI_PI_PROFILES`, or use pi alone with `AGENT_BACKEND=pi` ([details](../packages/ui-backend-pi/README.md)). |
| Gemini Live | `GEMINI_API_KEY`. The command then registers `createGeminiConversationProvider`, as a host does itself ([details](extending/speech.md)). The same key adds Gemini dictation.                                                                          |

Set a key in the shell that starts the server. Never write one in the brain or
in this checkout.

## Settings

`bun run dev:local` sets these for you. They matter when you start `createApp`
yourself.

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

| Capability                       | Linux, ext4          | Linux without namespaces | WSL2, Linux filesystem      | WSL2, Windows-mounted brain                      | Hosted, native                         |
| -------------------------------- | -------------------- | ------------------------ | --------------------------- | ------------------------------------------------ | -------------------------------------- |
| Sign-in, Settings, status        | Yes                  | Yes                      | Yes                         | Yes                                              | Yes                                    |
| Browse files as data             | Yes                  | Yes                      | Yes                         | Yes                                              | Yes                                    |
| Recorded sessions                | Yes                  | Yes                      | Yes, unproven               | Yes, unproven                                    | Yes                                    |
| Search, graph, modules, briefing | Trusted              | Trusted                  | Trusted; only search proven | Trusted; only search proven                      | Yes                                    |
| Chat turns                       | Trusted              | Trusted, no isolation    | Trusted                     | Trusted, but never with `TMPDIR` there           | Yes                                    |
| Voice host tasks                 | Trusted              | Trusted, no isolation    | Trusted, unproven           | Trusted, unproven, and never with `TMPDIR` there | Yes                                    |
| Turn journal and Undo            | No                   | No                       | No                          | No                                               | Yes                                    |
| Managed sources, worktrees       | No                   | No                       | No                          | No                                               | Yes                                    |
| Schedules, queue, cron           | No                   | No                       | No                          | No                                               | By policy                              |
| Worker isolation                 | Live                 | None                     | Live                        | Live                                             | Kernel                                 |
| Network control                  | Live, with isolation | None                     | Live                        | Live                                             | Application proxy in a kernel boundary |
| Memory, CPU and process limits   | Live                 | Live                     | Live                        | Live                                             | Kernel                                 |
| Storage limits                   | None                 | None                     | None                        | None                                             | Kernel, by quota                       |

## Operations and what each requires

An operation checks its own row before any effect. Symbols name the current
owner of the native or worker requirement in hosted mode.

Two checks must both pass. First come the live ones: the mode, trust, the
directory's identity, the policy and, for a turn, a new worker check. Then the
operation asks for its [capability](#capabilities), which is renewed when its
evidence is older than its window and refuses when it is unavailable, unknown
or timed out. It refuses only on a check that began after the operation asked:
an older refusal is checked once more first, so a recovery needs no wait and no
**Check again**. That holds for agent turns, voice tasks, handoff summaries,
Undo, new managed sources and worktrees, queued work, and local requests that
need the repository's code. The second check never replaces the first.

A managed source or worktree that already exists needs only its own live checks.
A full pool does not make managed storage unavailable: a new source first
removes the least recently used one that nothing holds, and only when that is
not enough is the request refused. While the pool's configuration is being read
again, the capability is `unknown`, not `unavailable`. In hosted mode the
server's own code is routed by its live boundary, and reading a file by the safe
path check.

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
| Edit the governance policy in the app  | Native journal                                   | No           | No      | `createTrustSettings`, `packages/ui-server/src/brain/trust-settings.ts`         |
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
- **The governance policy is not edited from the app.** An agent that proposes a
  change is told so and no card appears. A saved trust rule is stored in the same
  file, so chats do not offer one ("Always allow this host", "Save rule") and
  Settings refuses to save one. Rules already in the file apply. Edit
  `context/policies/governance.md` yourself.
- **Permission cards, command rules, budgets, time limits and Stop** work as on
  a hosted server.
- **Stop ends what the turn started.** Without isolation, a program that
  detaches itself completely can outlive the turn.
- **A handoff summary** needs an autonomous run, so it is not available. The
  handoff sheet says so and starts from the last messages, without a model. Edit
  that draft or write your own, then start the new chat as usual.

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
`probe_timeout`; it is not retried until the next read after its window, a
**Check again** or an operation that needs it. Those start a new check even if
the timed-out one has not returned yet. At most two checks of one capability can
be unreturned; an operation then waits up to two seconds for one to return and
is refused with `probe_timeout` if none does. Every worker check, one for a turn
included, renews the entries it decides at once, so a refusal or a recovery
shows without waiting for a window. An observation dated in the future is `unknown`. Trust, policy
and brain identity have no window: each operation reads them.

Unattended work is `disabled` in local mode, so it does not show LIMITED. A
limit is listed with its strength but never shows LIMITED by itself.

### Where the interface shows it

**Settings > System** lists every row above with its availability, protection
and evidence, the reason, and one remedy. It is also where resource limits are
listed. **LIMITED** appears in the phone header, or above Settings in the
desktop rail, while the server's `limited` summary is active; it opens System.
A chat, a voice conversation, Undo and a refused source or worktree each say
in one sentence what is missing, with **Details** leading to its row.

Nothing in the interface turns a protection on or off. **Check again** repeats
the server's checks; it does not trust a repository or change the mode
([decision](decisions/system-capabilities-page.md)).

### Reasons and remedies

| Reason                            | What it means                                                                              | Remedy                                                                                           |
| --------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `snapshot_unavailable`            | This filesystem cannot take the checkpoints that Undo needs.                               | `use_git_history`: Use the repository's own Git history.                                         |
| `reference_pool_unavailable`      | Managed sources need native storage.                                                       | `use_selected_repository`: Work in the repository you opened.                                    |
| `worktree_allocation_unavailable` | Managed worktrees need native storage.                                                     | `use_selected_repository`                                                                        |
| `namespaces_unavailable`          | This machine does not let the server isolate an agent.                                     | `see_isolation_guide`: Read how to enable it.                                                    |
| `cgroups_unavailable`             | The server cannot set memory, CPU and process limits for a whole task.                     | `see_isolation_guide`                                                                            |
| `rlimits_partial`                 | Some limits on each process do not apply.                                                  | `see_isolation_guide`                                                                            |
| `temporary_storage_unlimited`     | Nothing limits how much temporary space a turn can use.                                    | `watch_disk_space`                                                                               |
| `temporary_folder_unsupported`    | The server's temporary folder is on a filesystem that cannot hold an agent's pipes.        | `move_temporary_folder`: Restart the server with `TMPDIR` set to a folder on a Linux filesystem. |
| `quota_unavailable`               | Nothing limits how much disk a turn can use.                                               | `watch_disk_space`: Keep enough free space.                                                      |
| `egress_control_unavailable`      | Agents can reach any address without being recorded.                                       | `see_isolation_guide`                                                                            |
| `stronger_policy`                 | This repository's policy asks for a protection this machine does not have.                 | `use_hosted`: Run this repository on a hosted server.                                            |
| `protection_unverified`           | This repository's protected files could not be checked, so an isolated agent cannot start. | The refusal names the file.                                                                      |
| `pre_trust`                       | The server was not told to trust this repository, so its code does not run.                | `restart_with_trust`: Restart with `BRAIN_UI_LOCAL_TRUST`.                                       |
| `identity_changed`                | The brain directory was replaced after the server started.                                 | `restart_with_trust`                                                                             |
| `credentials_not_configured`      | No agent account is set up. This server never sends it (see below).                        | `configure_profile`: Set up an account in Settings.                                              |
| `native_credentials`              | An agent can read its account's credentials.                                               | `see_isolation_guide`                                                                            |
| `disabled_in_local_mode`          | Local mode does not run work without you.                                                  | —                                                                                                |
| `turned_off`                      | Turned off in the server's settings.                                                       | —                                                                                                |
| `estimated`                       | Spending is estimated from reported usage, so a limit can be passed.                       | —                                                                                                |
| `mode_unsupported`                | This action is not available in local mode.                                                | —                                                                                                |
| `probe_timeout`                   | The check did not finish in time.                                                          | `check_again`: Check again.                                                                      |
| `probe_failed`                    | The check could not be completed.                                                          | `check_again`                                                                                    |

`credentials_not_configured` is a reason the interface can explain and no check
of this version answers. An agent account that was never set up is not a missing
capability: the chat keeps its own prompt to set one up, in local mode as on a
hosted server ([decision](decisions/system-capabilities-page.md)).

A refused HTTP operation answers `503` with `error: "capability_unavailable"`,
`capabilityId`, `reason`, `message` and, when there is one, `remedy`. Nothing has
been changed when it is returned. A refused turn ends with a WebSocket `error`
whose code is `CAPABILITY_UNAVAILABLE`.

## Observed platforms

Only a dated observation is evidence. Everything else above is the intended
behaviour, still to be proven on that platform.

| Date       | System                                                                                       | Brain filesystem                                                      | Namespaces                                      | Resource limits                                 | What was observed                                                                                                                                                                  |
| ---------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-30 | Linux 7.0.0, x86-64, Bun 1.4.4, bubblewrap 0.11.1                                            | ext4                                                                  | User and process namespaces work unprivileged   | cgroup v2 with cpu, memory and pids controllers | Host features only                                                                                                                                                                 |
| 2026-12-30 | Linux 7.0.0, x86-64, Bun 1.4.2, bubblewrap 0.13.1, in a rootless container without a network | ext4                                                                  | Present                                         | No delegated cgroup, no quota                   | The [local development test](#prove-a-platform), all cases                                                                                                                         |
| 2026-12-30 | The same                                                                                     | ext4                                                                  | Absent: a `bwrap` that refuses, first on `PATH` | The same                                        | The same test's reduced case                                                                                                                                                       |
| 2026-12-30 | WSL2, kernel 6.18.58.1, x86-64, Bun 1.4.2, bubblewrap 0.9.0                                  | ext4, the Linux home folder. `TMPDIR` there too                       | Work unprivileged                               | No delegated cgroup, no quota                   | The same test at commit `ed75467dde`, all 8 cases, exit 0                                                                                                                          |
| 2026-12-30 | The same                                                                                     | 9p, a folder under `/mnt/c` mounted with `metadata`. `TMPDIR` on ext4 | Work unprivileged                               | The same                                        | The same test and commit, all 8 cases, exit 0                                                                                                                                      |
| 2026-12-30 | The same                                                                                     | The same 9p mount. `TMPDIR` there too                                 | Work, but no worker can start                   | The same                                        | **Failed** at the same commit, 6 of 8 cases, exit 1. Both trusted cases failed: the server refused each turn before any model request. The refusal case passed with the real fault |

The test covers the built interface, Settings > System, file browsing, refusals
before trust, a restart, and a chat turn by the real Claude Code CLI against a
model on loopback. Voice tasks and pi turns ran on the same ext4 through the
server's own tests, without a browser. No run had a delegated cgroup, so task
limits in local mode are unobserved.

Each WSL2 combination ran once. The lines the test printed are in
[the results](https://github.com/schlessera/brain-kit/issues/3140#issuecomment-8236186798).
An [earlier run](https://github.com/schlessera/brain-kit/issues/3140#issuecomment-8233641151)
at `95c412f1fe`, before the server checked its temporary folder, failed the same
two cases on the Windows mount and blamed missing isolation.

**WSL2 on its Linux filesystem works** for what the test covers.

**A Windows-mounted brain in WSL2 works for the same, with the temporary folder
on Linux.** For the one mount above (9p with `metadata`):

| Brain and state  | `TMPDIR`         | State              | What was observed                                                                                                                                                                                                    |
| ---------------- | ---------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux filesystem | Linux filesystem | Supported          | Complete turns with and without isolation: a file change, search in the turn and from the server, a handoff draft, a restart.                                                                                        |
| Windows mount    | Linux filesystem | Supported          | The same.                                                                                                                                                                                                            |
| Windows mount    | Windows mount    | Agent work refused | Browsing, search, Settings and a clean stop work. A turn is refused in under half a second as `temporary_folder_unsupported`. This mount loses an open pipe once its name is removed: `fstat` then answers `ENOENT`. |
| Linux filesystem | Windows mount    | Unproven           | A separate offline check at `95c412f1fe` met the same pipe failure, so the same refusal is expected.                                                                                                                 |

Not observed on WSL2: voice tasks, pi turns, browsing past sessions, the graph
and modules, a repaired temporary folder in a running server, a delegated
cgroup, quotas, other kernels, virtiofs mounts and mounts without `metadata`.
"Without isolation" there is a `bwrap` that refuses, not a kernel without
namespaces. Native Windows and WSL1 are not supported.

### Prove a platform

`TMPDIR` chooses the filesystem of the server's temporary folder and of the
agent's own files. The test keeps the brain and the state there too, unless
`BRAIN_LOCAL_PROOF_DIR` names another existing folder for those:

```sh
mkdir -p /path/on/that/filesystem/proof
TMPDIR=/path/on/that/filesystem/proof BRAIN_REQUIRE_CHROME=1 \
  bun run test packages/ui-react/tests/local-development-runtime.test.ts
```

It needs Chrome or Chromium, `bwrap` and a Linux that allows user namespaces,
and uses no account and no network. Record the commit, the command, the exit
code and each `observed:` line, which holds the kernel, runtime, architecture,
both filesystems and the server's capability report.

For WSL2, run it three times, each with new empty folders, and add one row per
run to the table above:

```sh
linux="$(mktemp -d "$HOME/local-proof-XXXXXX")"
windows="$(mktemp -d /mnt/c/path/you/own/local-proof-XXXXXX)"
proof=packages/ui-react/tests/local-development-runtime.test.ts

# 1. Everything on the Linux filesystem.
TMPDIR="$linux" BRAIN_REQUIRE_CHROME=1 bun run test "$proof"
# 2. The brain and the state on the Windows mount, the temporary folder on Linux.
TMPDIR="$linux" BRAIN_LOCAL_PROOF_DIR="$windows" BRAIN_REQUIRE_CHROME=1 bun run test "$proof"
# 3. Everything on the Windows mount.
TMPDIR="$windows" BRAIN_REQUIRE_CHROME=1 bun run test "$proof"
```

Where the temporary folder cannot hold pipes, as expected in run 3, the two
"trusted sample" cases fail and the command exits with 1. That failure stays
visible on purpose. The case "a temporary folder that cannot hold worker pipes"
must pass there: it shows that only agent work is refused. Its `observed:` line
says `real` there, and `simulated` where the test had to imitate the fault. A
`simulated` line is no evidence about a Windows mount. Any other failure is a
finding about that feature, which must be refused alone, not the whole server.

### Why Linux came first

The maintainer ruled on 2026-11-02
([#3140](https://github.com/schlessera/brain-kit/issues/3140)) that a verified
Linux delivery may land before WSL is verified. Waiting for every platform was
rejected: it would hold back a working command without improving its proof. Only
the order changed. No Linux result counts for WSL2: its own results are the WSL2
rows above, and what they do not cover stays unproven.
