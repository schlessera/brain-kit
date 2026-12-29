# Hosted external compute

A hosted chat turn can start a command on an external compute provider through
the host, under the same governance as its other effects. This page is for the
operator of a self-hosted `@schlessera/brain-ui-server`. What external compute
is, and why it works this way, is in
[the compute decision](../decisions/external-compute.md); the brain-side
configuration is in [configuration](../configuration.md#boat).

Nothing runs remotely unless the brain configures an instance, the operator
binds its credential on the host, and the user approves each run.

## What the host needs

| Setting | Meaning |
| --- | --- |
| `@schlessera/brain` and `@schlessera/brain-compute-boat` | Installed beside the server. Without core, hosted compute is off; without the Boat package, a `boat` instance is `provider_unavailable`. |
| `BRAIN_UI_COMPUTE_KEYS` | The credentials the host may use, by built-in provider: semicolon-separated `provider=NAME[,NAME...]`, for example `boat=BOAT_CI_KEY,BOAT_HEAVY_KEY`. A listed provider's own default variable (`BRAIN_COMPUTE_BOAT_API_KEY`) is bound too; list the provider alone (`boat`) to bind only that. Unset, the host binds no credential at all, defaults included. Set the named variables in the server's own environment. |
| `BRAIN_UI_COMPUTE_STATE_DIR` | Job records, leases, reservations and collected artifacts. Default `<DB_PATH>.compute`. It must be outside the brain; the server refuses to boot otherwise and masks it from every worker. |

A new chat lists the compute tools only when `BRAIN_UI_COMPUTE_KEYS` binds a
credential at the time the chat starts, and keeps that choice: a chat started
before you set it never gains them, so start a new chat.

An ephemeral database (`DB_PATH` empty or `:memory:`) has no durable place for
job state, so hosted compute is off. `/api/status` reports the state under
`runtime.compute`: whether it is on and why not, the state directory and its
mask, each bound credential with whether it is set and whether it would reach a
worker, the built-in package and whether it has remote expiry, and the
instances the last turn read. No vendor is called to produce it.
If a built-in package fails to load, later calls and job visits retry it.
Once it loads, the host rechecks whether its default credential is bound
and isolated from workers before passing it to the provider.

## Credentials

A brain instance names its credential variable (`apiKeyEnv`); the brain never
holds the key. The host uses a variable only when the operator bound it, so an
agent that edits `brain.config.ts` cannot point a job at another credential the
server happens to hold: such an instance is `provider_unavailable`. Only
built-in providers run on the host; an instance whose provider is a value in
`brain.config.ts` is `provider_unavailable`, because the host never runs brain
code. The host reads the configuration as data, from a masked worker that sees
only the governance policy's protected paths, so keep `brain.config.ts`
protected (it is by default).

Each provider call carries only its own instance's bound credential, so a key
bound for one instance or provider never reaches another provider, health
checks included.

Keep bound credential variables out of `BRAIN_UI_SUBPROCESS_ENV_EXTRA`. A bound
name that would be forwarded to a child process stops every new plan, run and
health check until it is not; `/api/status` names it. The host withholds that
name, so a job admitted under it stays open, appears in `computeRecovery` and
resumes once the name is no longer forwarded. Its provider's lease still
applies. Jobs admitted under other bound names continue: the host polls,
cancels and releases them, their conversation can check and collect them, and
the owner can accept an uncertain outcome. Give each instance a scoped key with
run-only actions (Boat's `ci` preset); account administration is never needed.

Two residuals stay with the provider, not the host:

- **A Boat environment reaches the sandbox.** An instance's
  `options.environment` attaches that Boat environment to every sandbox it
  creates, with its variables and secrets. That is allowed on hosted runs: by
  configuring it, the brain owner and the operator accept that a command, and
  so the agent that wrote it, can read them. Without `environment`, sandboxes
  are created with none.
- **Boat's per-sandbox port token.** Boat documents a token in every sandbox,
  even without an environment, that can only host ports. A command can print
  it into its output, which the agent then reads.

## Approval, budgets and data

On an interactive typed turn, each run shows a card naming the instance, the
lease, the cost estimate or that it is unknown, the files it uploads with
their hash, the command, the environment variable names and the artifacts. An
answer is never remembered, and "always allow" has no effect on it. A voice
turn, or a turn with no client connected, is refused instead of asked.

A run reserves its estimate (hourly ceiling times lease) against the turn,
conversation and day budgets of the governance policy before it allocates. An
instance without `hourlyCeilingUsd` runs with its cost unknown, bounded by its
lease and `maxConcurrent`; set a ceiling to make budgets bind it. Only the
declared source files are uploaded, under the policy's `providers` rules with
the instance id as recipient; `.env*` files, Tier A protected paths and folders
the turn's provider masks hide are refused.

## Shared pools with the CLI

Slots and budgets are shared per compute state directory. The hosted default
is separate from what `brain compute` uses in a shell, so the two have separate
pools. To share one pool, set `BRAIN_COMPUTE_STATE_DIR` for the shell to the
host's `BRAIN_UI_COMPUTE_STATE_DIR`, as the same operating-system user; both
then serialise admission through the same locks.

## Lifecycle

A job outlives the turn that started it: the host drives it until it settles,
and a later turn of the same conversation can check or collect it, also after
the user signs in again; the change of principal is recorded on the job's
Activity run. A turn that is cancelled, times out, hits its budget or loses its
authority cancels the jobs it started, including one it was still starting;
deleting the conversation cancels its jobs. A job counts as settled only once
its reservation has settled too; if the budget ledger cannot record that, the
host keeps the job open and retries. On shutdown the
host cancels the jobs whose provider has no remote expiry; Boat stops its own
sandboxes at the lease plus the release allowance. On start, before any turn,
the host reattaches every unsettled job and schedules recovery for any
reservation left without a job after a crash. It settles those reservations
at unknown cost, so each keeps counting at its reserved amount. If that local
settlement fails, the driver retries the reservation without contacting a
provider. The owner can see persistent failures in `computeRecovery` even
if the process stopped before creating an Activity run.

A missing host admission does not prove that no sandbox exists. The host
tracks unfinished jobs separately, including those whose budget already
settled. When that record, the job file or Activity evidence survives, the
host preserves the charge, reports a persistent failure under `visit` and
retries without making a provider call. Restore the original admission to
let the host reattach and finish any remaining writes without a restart. You
can also run `brain compute reconcile` from a shell on the same state
directory. Once the job's record shows that it ended, its sandbox was released
or retained and its reservation settled, the host settles from that record by
itself. It makes no provider call. A damaged admission recovers the same way.
A missing or unreadable job file keeps that job open. A damaged configuration
cannot hide a release that began before the host saved its observation.
It also cannot stand in for the owner's acceptance of an uncertain outcome.
Recovery resumes automatically once the record is readable and the host can
verify its binding.

Each job is its own Activity run, `compute:<job id>` with origin `compute`,
linked to its turn and tool call. It ends `success`, `error`, `cancelled` or
`timeout` with the cleanup fact; a job whose outcome is `uncertain` stays open
and is flagged stuck until reconciliation resolves it; `brain compute
reconcile` from a shell on the same state directory visits it too.

If reconciliation cannot resolve a hosted job, the authenticated host owner
(an owner login or the operator admitted by Tailscale) can
[accept the uncertain outcome](../integration-contract/http.md#hosted-compute-abandonment)
with `POST /api/compute/jobs/:id/abandon` and a JSON `reason`. Keep secrets
out of the reason. Governance records it with the owner's identity. The host
continues cleanup, records the actual cost as unknown and keeps counting
any reserved amount. When an allocation left no known sandbox, the host
can settle locally without a provider credential. Cleanup remains unknown.
A known sandbox still needs its provider for release. Missing or conflicting
cleanup evidence keeps that job open until the host can verify a release or
retention. The host retries after repair without a new owner decision.
If a budget or terminal
Activity write fails, the host retries it, including after restart. A missing
or conflicting reservation keeps that job open until the ledger is consistent.
The charge recorded at admission still counts once against its original
turn, session and UTC day, even if the reservation goes missing.
If the job's own record (`jobs/<job id>/job.json` in the state directory) is
gone, restore it from a backup if you can. Otherwise the job stays in
`computeRecovery` with class `JobRecordMissing` until you accept the loss with
`"acceptLostRecord": true` beside the reason. Check the provider for a sandbox
that still runs first: the host no longer knows its reference, makes no call
and records cleanup as unknown. The reserved amount keeps counting. A record
that is damaged rather than gone answers `COMPUTE_JOB_RECORD_UNUSABLE`. Repair
or restore it. If neither is possible, move it out of the job's directory, keep
it for your own inspection and then accept the loss.
Check the Activity run for the cleanup result. If Activity already marked
the previous writer as `interrupted`, the run keeps that outcome. Its
`compute_settlement` event records the later job result and cleanup while
the run's detail is retained. A conflicting result keeps the job open.
Recovery preserves the original Activity history.

Repeated failures to reach the admitted provider, release a sandbox, save
the job or its observed state, or commit or verify a reservation, Activity
outcome or host settlement slow retries for that job. Healthy jobs and
jobs simply waiting for an owner decision continue at their usual cadence.
The host owner can check
`computeRecovery` on `GET /api/status` for the number of affected jobs
and orphan reservations and the first recorded cause, even after restart
or Activity pruning. When detail is available, the run also records the failure in a
`compute_settlement_failed` event. The event, stuck span and owner status
name the failed step and the kind of failure, such as a locked database
(`SQLITE_BUSY`), a permission error (`EACCES`) or a write that did not take,
without exposing exception text. If a credential lookup
fails, readiness reports the credential as unavailable and recovery status
remains readable. A closed span keeps its outcome.

A running job leaves the count as soon as a later visit reaches it and the
provider reports it still running. Its open run is no longer flagged
stuck. An uncertain job also leaves the count when a visit reaches it, but
its run stays stuck because it still needs your decision. A job that is
releasing its sandbox or has ended leaves the count when its settlement
commits. None of these needs another decision. A visit that could not take
the job's lock, or whose check the provider refused, changes nothing.
A failure after recovery is reported as a new cause. The run keeps the
event of each earlier one.
