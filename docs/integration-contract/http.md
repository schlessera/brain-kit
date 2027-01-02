# Integration contract — HTTP routes

Authoritative component of the [integration contract](../integration-contract.md).
Its [shared scope and versioning policy](../integration-contract.md) apply to every section below.

<a id="ui-server-http-routes"></a>

## ui-server HTTP routes

The [supported HTTP specification and complete inventory](../http-api.md) are part
of this contract. They deliberately select routes for independent clients and
integrations, preserve existing promises and SDK dependencies, and explicitly
exclude internal UI transport from independent raw-HTTP compatibility guarantees.
Support is separate from public accessibility: authenticated APIs can be
supported, while a UI-only probe can be internal. Authentication, inputs,
outputs, errors and specified behavior on supported rows follow the versioning
rules at the top of this document. The [selection decision](../decisions/http-api-boundary.md)
records #343 Q6; no route redesign or immediate 1.0 freeze is implied.

The [runtime coverage matrix](../http-api-coverage.md) maps supported operations
to real app mounting checks and named behavior tests. Its inventory also
accounts for internal routes, conditional static serving, HEAD dispatch and
configured CORS preflight without promoting internal payloads to guarantees.

For bounded GET reads, see [response negotiation and conditional requests](../http-api.md#response-negotiation-and-conditional-requests)
for the optional `Accept-Encoding` and `If-None-Match` inputs, weak validators,
and the bodyless 304 and 406 responses.

The detailed stats promises below remain binding. The specification records remaining gaps; a gap does not revoke a guarantee.
Login, passkey registration/rename and capture refuse malformed/non-object JSON with JSON 400 errors.
Capture validates content/type/title/tags before CLI dispatch; valid object defaults and pre-handler authentication/owner checks remain binding.

<a id="retained-turn-journal-reads-additive-1652"></a>

### Retained turn journal reads (additive, #1652)

The details response carries the same optional
[`summary.checkpointFailure`](wire.md#retained-turn-journal-additive-1652)
as the final journal update and history replay (#3208). The existing
`missing` entries and partial state still apply.

The three authenticated session/turn journal GET routes are specified in
[the HTTP inventory](../http-api.md#retained-turn-journal). They resolve retained
observations owned by that exact session and turn; callers cannot name a CAS
hash directly. Missing/expired raw details never grant a download bypass.
Per-turn journal reads (`GET .../journal`, `GET .../journal/:sequence/preview`,
and `GET .../journal/:sequence/:side`) are authorized on the host per turn
(#4392): the owner, ambient, and the delegated principal that ran the turn may
read its details and retained versions, while every other principal (including
a delegated principal on an unattributed or unknown turn) is refused with HTTP
403 and `Cache-Control: private, no-store`.
`createBrainApi` adds `turnJournal(sessionId, turnId, signal?)`,
`turnJournalPreview(sessionId, turnId, sequence, signal?)`. Reader download
links use the embedding root's configured API base.
Those read helpers do not execute mutations. Additively (#4211), journal
`outwardActions` accepts `google_write` with irreversible Google metadata;
optional `googleActions` contains reversible admission receipts, bounded by
`googleActionsTruncated`. Both lists have a 1,000-row bound and imply neither
completion nor undo. [The wire contract](wire.md#google-action-receipts-additive-4211)
defines their fields.

### Checkout change receipts (#4297)

**Breaking narrowing, authorized 2026-11-20:** new turns replace per-file
history of covered writable Git checkouts with one `codeChanges` entry per
checkout in `TurnJournalDetails`. Retained legacy `changes` rows remain
readable. Notes and non-checkout workspace files retain their previous
before-images and revert rules. This is a pre-1.0 minor with the restriction
named in its changeset.

Each entry has `checkout` (a logical `workspaces/<name>` or
`reference-worktree://<id>/` identity), `state` (`recording`, `complete`, or
`partial`), `head_before` and `head_after` (`{ commit, ref }`, where a detached
HEAD has `ref: null`), `tree_before`, `tree_after`, `paths` (each
`{ path, kind: added|deleted|modified, untracked }`), `bytes` (sum of the two
changed blob sizes), `untracked` (count of added, untracked paths), and
`ignore_changed` (any changed `.gitignore`). The starting tree is the previous
completed receipt's endpoint or the starting commit's tree. Tracked files and
untracked files Git does not ignore are captured as raw bytes. Ignored output
and intermediate versions are not retained. Submodules, linked worktrees, unborn checkouts, LFS and filter/encoding attributes refuse writable
receipt admission rather than claim faithful coverage.

Both endpoint trees and their reachable blobs are copied as self-contained
Git packs into host-owned journal object storage beside the journal database.
Their stored bytes and receipt rows count toward its existing quota. Turn pins
retain them through checkout deletion, source GC and restart, until ordinary
journal retention expires. Git runs only in a credential-free maintenance
worker, with source configuration never installed and hooks, filters and
fsmonitor disabled. The evidence repository and journal rows are not worker
mounts. A durable baseline receipt precedes exclusion of file coverage. A checkout
created after admission keeps ordinary file coverage until its next admission. A final
receipt is captured after writers exit, before the access generation closes;
release captures the held endpoint under the existing worker hold. An
interrupted recording remains partial, never a completed endpoint.

Managed worktrees retain the pool's per-operation allowance, replacing the
journal's `turn_bytes` charge. In-brain checkouts have a 16 MiB total captured
content bound. The existing maintenance transport bounds combined capture output to 64 MiB
(including base64 and path metadata); an endpoint pack that cannot fit refuses
that operation without granting uncovered writes. A
receipt-capacity refusal cannot grant uncovered writes.

From the same authenticated turn-history entry:

- `GET /api/sessions/:sessionId/turns/:turnId/journal/code/preview?checkout=...`
  returns `{ inline: true, diff }` or `{ inline: false, reason }`. Preview reads
  only owned endpoint evidence, with a 256 KiB inline bound.
- Owner/ambient-authorized `POST .../journal/code/revert` accepts exactly
  `{ id, checkout }`, with a UUID operation identity. It drains writers, holds
  the brain/Git locks, captures a fresh tree and restores the changed paths
  from `tree_before` only when that tree equals `tree_after`. Added paths are
  removed. Commits, branch refs and ignored output are unchanged.
- `GET .../journal/code/revert/:id` reconciles that principal/session/turn-bound
  operation. Results have `id`, `status` (`restored`, `conflict`, `unknown`, or
  `failed`); a conflict includes `expected`, `current` endpoint facts and a bounded
  `currentPreview` (`{ inline, diff?, reason? }`) for
  owner review. Reusing an identity never dispatches its effect again. Lost
  responses read the original identity; interrupted effects stay unknown.

These UI history transports do not introduce an Activity record kind. Receipt
facts never enter a provider's history. Existing tool definitions remain
byte-identical; updated recording guidance is emitted only in a new tool
result.

### Default workspace inspection and code-changes preference (#4295)

**Breaking narrowing, authorized 2026-11-20:** default governed and strict
turns bind an existing `workspaces/` read-only. Their retained journal coverage excludes
workspace paths, checkout ignore-policy reads and observed workspace bytes.
Notes keep their existing coverage. This applies per turn even during shared
observations with an opted-in writer. Retained history from earlier turns
remains readable with its existing routes and shapes. If the optional area
is absent at launch, governed note writes stay live, no mountpoint is created,
and workspace exclusion does not apply: new content under that name is
retained and charged as ordinary brain content for that turn, including the
brain's frozen root ignore rules, root journal scope and ordinary Git-internal
exclusions. Steering references and unavailable markers also remain per turn;
an overlapping writer cannot donate its ignore policy. The next default
turn binds the new directory read-only. Status describes the same default
qualification, including an unqualified workspace root or unenforceable policy-protected
parent selecting strict. An unqualified workspace symlink protects only its
namespace; it never makes unrelated note destinations protected. Explicit
owner protections still cover their symlink destinations. Status inspection
never creates protection prerequisites on the live brain. It includes literal
provider folder pins. When provider type folders still require checkpoint taxonomy
qualification, the optional `profile` and `configurationView` are omitted and the
existing `profileFallback` explains the uncertainty; status does not execute
brain configuration or report a guessed profile. Captured versions
remain per turn through storage, so one participant’s retained hash never
replaces another participant’s ignored metadata. Superseded checkpoint
accounting includes excluded checkout bytes until release succeeds.

**Additive API:** authenticated `GET` and `PUT`
`/api/sessions/:id/code-changes` and `/api/drafts/:id/code-changes` return
`{ enabled: boolean }`, default false. PUT accepts exactly that JSON object;
unknown fields or a non-boolean give 400, non-JSON gives 415, an oversized
body gives 413, an unknown session or one without proven ownership by the
authenticated principal gives 404, and unusable authentication gives 401.
Session reads, writes and enabled draft binds all require proven ownership;
legacy ownership gaps cannot grant writable admission. Drafts are scoped to
the authenticated principal and share the existing bounded profile-draft
storage (507 when full). Successful saves are durable before acknowledgement. All responses are `Cache-Control: no-store`.

The switch is independent of the worker profile, preserves that preference,
and cannot weaken strict or provider restrictions. A first-send profile draft
carries its code-changes preference into the named session. Saves survive
resume and are frozen before admission awaits; changing a save never changes
an active turn. Enabled turns retain writable workspace qualification, the
alias scan and byte bounds. Ordinary workspace files keep per-file journaling; covered Git checkouts use the receipt narrowing below. The saved switch is intent:
host application writes remain protected unless admission actually qualifies
a writable mount. Mode changes reach the worker through append-only new-turn context, without altering tools, the
system prompt or earlier messages. The refusal note names both writable
alternatives: the session's code-changes switch and a managed worktree. Read-only tool failures in
an inspected turn receive the fixed conditional sentence quoted in the
[workspace decision](../decisions/worker-writable-areas.md#workspace-inspection-amendment-2026-11-20-4295-4298),
without path attribution. Explicit host workspace refusals use that same text.
Result codes, record fields and closed HTTP/WS enums remain unchanged.
Commands execute against the read-only mount; read-only failures receive the
conditional remedy after execution, including failures outside the checkout.
Verification and dry runs are never denied by command name. Strict Pi tools
keep repo-relative checkout reads through a sealed source overlay beneath
provider masks. Privileged host applications enforce inspection even without
a governed admission service.
This adds no value to an existing wire/HTTP enum or required response field.

<a id="untrusted-file-marks-additive-2673"></a>

### Untrusted file marks (additive, #2673)

Four internal `/api/files/untrusted` operations mark a readable brain file
untrusted, read one path's mark, list the marks a principal may see and let the
owner clear one. They are paired UI transport, specified with their authority
and disclosure rules in [the HTTP inventory](../http-api.md#untrusted-file-marks-internal-2673).
The `taint` governance event's shape is unchanged: its reserved
`source: "user_marked"` value is now produced.

<a id="keep-in-brain-additive-0460-5704"></a>

### Keep in brain (additive, 0.46.0, #5704)

One internal owner-only route, `POST /api/files/keep`, copies a scratch file,
binaries included, to a brain path the owner chose, under the writer gate and
in the change journal. It is paired UI transport, specified with its
authority, refusals and write path in
[the HTTP inventory](../http-api.md#keep-in-brain-internal-0460-5704).

<a id="brain-wide-configuration-coverage-additive-3257"></a>

### Brain-wide configuration coverage (additive, #3257)

`GET /api/journal/configuration-coverage` returns `ConfigurationCoverageRead`
(`ConfigurationCoverageRead`, `packages/ui-sdk/src/turn-journal.ts`):
the brain's current set of configuration inputs steering could not trace. It
is `{ state: "known", hash, paths, count, turnId, observedAt }` for the set the
most recent complete turn recorded from a configuration inventory: `paths` is
sorted, `count` is its length (possibly 0), `hash` is the same identity as the
summary's [`configurationCoverageSet`](wire.md), and `observedAt` is that turn's
end. When no complete turn has recorded one it is `{ state: "unknown" }`, never
an empty list. A partial, expired or still recording turn never replaces the
current set, and neither does a turn that changed nothing: capture takes the
inventory only for an observation that saw a change. The route is authenticated
like the other journal reads, and every answer is `Cache-Control: private,
no-store`, the app's refusals before the route included
([other private routes](#private-routes-5604)). The
per-turn `missing` entries are unchanged.

### Persisted Claude auto-memory history (additive, #1658)

The existing journal routes also return successful external native-memory saves
with `class: "steering"`, `scope: "claude_memory"` and a logical
`path: "claude-memory://<direct-note.md>"`. That identity is distinct from a
brain-relative path; no saved directory, credential, transcript or settings
location is returned. Exact raw before/after versions, creation/replacement,
originating turn/session/model/profile and recorded taint use the existing
fields and bounded retained-version reader. `memory_persistence_unconfirmed`
in `missing` reports an interrupted/refused staged save, never success or a
complete recovery promise.

Existing authenticated human per-file/whole-turn revert and Undo resolve only
the privately retained destination for an eligible change in that source turn.
Client paths cannot select a host directory. Later note bytes, changed store
identity or unavailable raw history refuse recovery. Ordinary persistence
continues to save only validated direct `.md` notes and never deletes memory;
an explicitly reviewed human revert of a created note may remove that note.
Journal cap, active pins, retention and voice/agent/autonomous exclusions stay
unchanged. The initial in-brain steering delivery remains 0.42.0; external
persisted memory is additive in 0.44.0.

### Managed reference worktree history (additive, #2430)

The existing journal routes also return intentional edits to managed reference
worktrees, observed from each worktree's own checkpoints. Such a change has
`class: "content"`, `scope: "reference_worktree"` and a logical
`path: "reference-worktree://<worktree id>/<path>"`. That identity is distinct
from a brain-relative path; no host or worker path is returned. Versions,
ignored state, overlap and taint fields keep their existing meaning, and a
worktree change is attributed only to the turn whose worker held the worktree.
An unreadable worktree entry appears in `missing` under the same logical path
and makes the turn `partial`. These changes count toward the turn's scope
summary like workspace edits. History revert and Undo exclude them as
`non_reversible_metadata`; nothing is written into the brain or the worktree.
The behaviour is recorded in the
[managed-worktree decision](../decisions/managed-worktrees.md#journal-and-scope).

<a id="metadata-only-index-history-breaking-2873"></a>

### Metadata-only index history (breaking, 0.44.0, #2873)

The brain root's disposable index family is journaled by metadata only:
`.brain-index/brain.db`, its `-wal`, `-shm` and `-journal` sidecars, the
embeddings lock database `.brain-index/brain.db.embedding-lock.db` and its
`-journal`, `-wal` and `-shm` sidecars (#2903), and a
`.brain-index/.maintenance-<uuid>` index publication copy, matched by exact
journal-relative path. Each of their versions keeps `kind`, `mode`, `bytes` and
`ignored`, and adds `metadataOnly: true` and an opaque change `stamp`
(`JournalVersion` in `@schlessera/brain-ui-sdk/protocol`); it has no `hash` and
no symlink `target`. The host still records every observed change of these
paths, telling versions of equal size apart by their stamp, so history shows
when and how far the index changed. Their bytes are never retained: preview
answers `{ inline:false, reason:"metadata_only" }` and raw download is 404. A
metadata-only version is never a missing version: it neither adds a `missing`
entry nor makes an otherwise complete turn `partial`. No shared-window
`conflict` is offered between versions that were not retained.

History revert and Undo exclude these paths with the reason `metadata_only`,
including versions retained by releases before 0.44.0, and leave the index for
the refresh that follows the operation; that exclusion alone does not make the
operation `partial`. Rebuild the index from Markdown with `brain index --force`;
metadata is not a restore source. Every other path keeps its exact retained
bytes, including other names inside `.brain-index/`, another root's
`.brain-index/` and similarly named files elsewhere.

This is breaking: index versions were byte-retained, readable and restorable
before, and the maintainer approved narrowing them on #2873 (2026-10-25,
option B). History recorded by earlier releases keeps its index rows, which
present as metadata-only too, without `hash` or `stamp`. Their retained bytes
are purged (#2903): the first journal open after the upgrade (or a later one,
if a capacity or storage refusal defers it) rewrites each such
stored version to that metadata-only form, in turn history and in revert
records, drops the pins only those versions explained, and collects the
objects left unpinned. An object that any other record also names (a
version of another path, a memory note or an attachment removal's retained
original) is kept, and so is any pin of a turn that has not ended. The purge runs once, resumes after a crash, and returns
the bytes to the journal's capacity. The decision is recorded in
[the governed-workers decision](../decisions/governed-writable-workers.md#metadata-only-index-history--2026-10-25-2873)
and [its purge](../decisions/governed-writable-workers.md#purging-earlier-index-versions-and-the-embeddings-lock--2026-10-25-2903).

### Index updates leave change history (breaking, pre-1.0 minor, #4302)

For observations made after this change, the exact root index family and
publication copies listed above contribute no journal change rows, changed-file
counts or observed bytes. Notes, enrichment caches, similarly named paths and
independently held worktrees retain their existing coverage. Previously written
history remains readable in its existing metadata-only form, with the same
preview, download and restore exclusions.

The host `GovernedTurns.refresh(lock, turnId?)` accepts an optional causing
turn ID to correlate its index receipt. Each host application batch and
governed post-turn index update, including the separate credentialed vector refresh, records one
`index_update` Activity event for each causing turn. Its payload contains an
opaque `generation`, `durationMs` and `outcome` (`complete`, `failed`, `cancelled` or
`index_capacity`); failures also carry a bounded `cause`. A retry is a new
update with a new generation. In the governed post-turn refresh and the
other updates that run `brain index --json` through the host's brain client
(the credentialed vector refresh, the owner's index request), a run that exits
0 but leaves no readable index (no success envelope carrying every documented
`brain index --json` counter as a number, or no published
`.brain-index/brain.db` that is a regular file which opens read-only and
passes the content read check) is run once more within the same update, then
reports `failed`. Every index receipt's `cause`, on every path, is composed
from structured facts only: the failed check, the exit code, the raw output
byte lengths, and at most one error code from a fixed allowlist (any other
code reads `unknown`), or the error's type and first-party failure class. No
exception text and no CLI output enters a receipt or an index warning log. A
nonzero exit is recorded the same way. `index_capacity` follows only from a
structured code or class: a capacity code (`SQLITE_FULL`, `ENOSPC`, `EDQUOT`)
the run or its maintenance worker reported, or the `worker_state_busy` /
`worker_state_exceeded` class of an admission or allowance refusal. A
published index must pass the host's internal version check and answer a
read of up to one document's content. The host distinguishes `index_missing`,
`index_not_regular_file`, `index_empty` and `index_unreadable`. A lock that
outlasts the bounded wait reports `index_busy`. An application
batch succeeds only when its worker exits 0 within its deadline, answers `ok`,
and the published index is readable; otherwise it reports `failed` the same
way, with the worker's exit code and byte lengths, without the retry
(additive in 0.45.0, #5086, #5088).
The owner's own `POST /brain/index` still returns a failed run's stderr in its
error body. Revert and Undo updates use their own journal turn IDs. Shutdown records a cancelled generation for queued refreshes that never start. Tool child spans carry the causing session and retain receipts that arrive before the backend root span. Owner API/stream records retain the receipt spans and events; `query_activity` omits host receipt spans and lifecycle diagnostics from its model-facing projection. These host receipts never enter provider history.

An ordinary governed writer keeps direct in-worker `brain index`. Each
observation also measures current index-family and publication-copy size from
sealed metadata, without reading content or creating history rows. Past the
independent 4 GiB bound, scope pauses with optional receipt
`result: "index_capacity"` under the existing `turn_bytes` dimension. Optional
scope fields `indexBytes` (nullable while unconfirmed) and `indexLimitBytes`
disclose that independent size and ceiling. The existing one-time finite
continuation doubles only the index ceiling; the prompt names that ceiling and preserves the content allowance. Independent pending content and index pauses must both be answered before workers resume. Unknown measurement has no grant. Optional receipt and scope-event `measurement: "unknown"` names that state; numeric count/observed and overshoot are zero compatibility placeholders, not measurements. UI and voice say the size is unknown. Operational backups retain admitted conflict state with exact schema validation and accept earlier images without those tables. Only the newest open pause offers Continue; earlier open cards keep Stop available, and regain their eligible Continue after newer pauses are answered. Refused continuation leaves Stop available. Expanded facts label unknown overshoot as unknown. The index scope event has optional `result: "index_capacity"` and `source: "default"` even under a custom policy. Strict and masked/private-index turns cannot write this live index and do not receive its cap. Admitted permanent conflict-table guards apply to already-open connections and are preserved/validated in backups. History serves stored pre-upgrade conflict lists unchanged, including empty lists and their order. New rows expose the released per-row optional `conflict` field, computed from the once-per-path durable relation. Clients continue reading the selected row's field. The repeated response size is preserved for compatibility.
The closed dimension enum is unchanged, and old parsers accept the records.
The bound matches the former default byte scope; checks occur at observations,
so writes may overshoot between them. The free-space floor remains binding.

Host index writers remain independently bounded by maintenance temporary storage
and output staging (256 MiB per command by default, with their existing
configured aggregate budgets). Writes beyond a worker allowance return
`ENOSPC`; unavailable admission returns `worker_state_busy`. An update that
reports either condition, as its structured code or class, has the named
receipt outcome `index_capacity`.
Committed Markdown remains authoritative, and pending application paths stay
queued for the next retry. This restriction supersedes new index-version
listing under #2873, with the maintainer's approval on #4302 (2026-11-20).

### User history restoration (additive, #1653)

The four authenticated human `/revert` operations are specified in
[the HTTP inventory](../http-api.md#retained-turn-journal). `createBrainApi`
adds `turnRevertPlan`, `turnRevertLatest`, `turnRevert`, and `turnRevertReceipt`.
Only `turnRevert` POSTs; receipt readback never repeats execution. The caller's
operation ID is bound to principal/session/source/selection. Stale raw state
conflicts, unavailable detail, unknown outcomes and partial work remain explicit;
voice, agent and autonomous execution do not gain a history action. This is
additive in 0.42.0; no existing read or CLI/MCP shape changes.

<a id="native-intent-recovery-additive-3816"></a>

### Native intent recovery (additive, #3816)

Authenticated `GET /api/status` adds optional `nativeRecovery`:
`{ quarantinedIntents: number, stagingChargedBytes: number | null,
diagnosticsPath: string }`, also declared by `SystemStatus`. It reports the
manager's boot quarantine and conservative staging charge. Invalid UUIDs and
confirmed absent stage directories charge zero; surviving stages retain their
independently recorded historical tmpfs allowance. The charge includes known
stage reservations at boot. `null` means no safe bound is proven, never zero:
`healthy` is false and staging refuses with a recovery diagnostic rather than
claiming a temporary busy slot. Other operations remain available. The private
diagnostics path and causes are never exposed by unauthenticated `/api/health`.
This optional reporting is additive in 0.45.0; no CLI/MCP shape changes.

### Staging refusal and unresolved journal recovery (additive, #3826)

Authenticated `GET /api/status` extends `nativeRecovery` with optional
`stagingRefusal: string`. It describes the recovery needed when a quarantined
charge is unknown or when quarantine alone leaves too little budget for the
configured per-stage allowance. In either case `healthy` is false. Individual
stage requests use their actual requested allowance: a smaller request may fit;
only pressure that can clear when active stages finish returns temporary busy.
The refusal tells the owner to inspect private diagnostics, then either repair
the stage's receipt or confirm its storage is removed (bounded quarantine) or
restore the allowance record from proof of the original size (unknown bound),
and to restart the native manager and the server: `nativeRecovery` is read when
the server boots. No unknown or surviving storage charge is released.

The response also adds optional `journalRecovery`, declared by `SystemStatus`:
`{ unresolvedRecords: number, firstCause: null | { reservationId: string,
hash: string, at: number, errorClass: string, message: string, site: string } }`.
This is the journal worker's latest recovery summary, refreshed at startup and
by idle maintenance: the count is unresolved reservations, including multiple
reservations of the same hash and temporary reservations without a content
identity. A temporary reservation carries `hash: ""`. The value can change
without a restart, and `healthy` is recomputed from the refreshed result.
For either kind of reservation,
`firstCause` is the earliest recorded I/O refusal among them (`at` is Unix
milliseconds). The first cause stays on its charged reservation across restarts;
a successful later recovery removes both. Zero unresolved records means
`firstCause: null`. Any unresolved records make `healthy` false without refusing
boot or unrelated work. If persisting a cause fails, the current recovery pass still
reports it and logs the diagnostic-write failure; the existing reservation
remains durable and charged. Neither summary is exposed by unauthenticated
`/api/status` or public `/api/health`. Additive in 0.45.0.

<a id="degraded-backend-availability-and-unknown-expiry-additive-3817"></a>

### Degraded backend availability and unknown expiry (additive, #3817)

A failed secondary backend leaves public `GET /api/health` live (HTTP 200),
with `status: "degraded"` and `reasons: ["backend_unavailable"]`; uptime and
timestamp stay present. Raw causes and backend identities remain protected.
Authenticated `GET /api/status` adds `backendAvailability` with this boot's
`unavailable` array and durable `lastFailures` (latest per backend). Records
carry `backendId`, `phase`, `site`, `errorClass`, `message`, and ISO `at` as specified
in [the HTTP reference](../http-api.md#liveness-and-operational-status).
`healthy` is false while any secondary backend is excluded. The default
backend still must pass; no version-incompatible backend executes.

An invalid subscription mint date adds `subscription.expiryWarning` with
`reason: "invalid_mint_date"`, `message`, `errorClass`, and ISO `at` while
`mintedAt` and `expiresAt` remain null. Serving and authentication continue.
The missing-date and valid-date shapes are unchanged. These additions ship
in 0.45.0; no CLI/MCP envelope or provider history changes. The exported
`assertBackendResolvable` now returns the excluded secondary backends as
`BackendBootFailure[]`; callers that ignored its former void return continue
to work. Primary-backend and shared profile-configuration errors still throw.

<a id="published-react-health-and-sync-helpers-breaking-health-correction"></a>

### Published React health and sync helpers (breaking health correction)

`@schlessera/brain-ui-react` exports `createBrainApi` and `BrainApi`; the
embedding service `root.api` uses the same helpers. `health()` resolves to
`{ status: string; uptime: number; timestamp: string }`, matching the minimal
public route. The previously declared `version: string` never existed in that
response and is removed under the [maintainer's #693 ruling](https://github.com/schlessera/brain-kit/issues/693#issuecomment-5961143224).
This is an approved pre-1.0 breaking correction shipping in a minor. Migrate
`health().version` reads to authenticated `status()` when software identity is
needed; health never fabricates identity or requests protected status.

`brainSync()` POSTs through its configured base getter/request transport and
consumes complete SSE events. A valid terminal `done` maps `success` and `text`
to the existing `{ success: boolean; message: string }` result; terminal false
resolves as a completed unsuccessful sync. Progress and keepalive comments
are not completion. Missing/malformed terminal data, premature EOF and
transport failure reject as incomplete; non-2xx responses retain
`ApiRequestError`. No automatic POST retry or stream resumption is added.
Disconnect does not establish cancellation: the server continues draining and
reserves the canonical repository until its child exits, as specified in
[the HTTP sync contract](../http-api.md#corpus-queries-capture-and-sync).

<a id="bounded-ui-sync-additive-4257"></a>

### Bounded UI sync start, hold duration and Activity run (additive, #4257)

`POST /api/brain/sync` keeps its admission, SSE frames and disconnect rules.
Three additions ([HTTP reference](../http-api.md#corpus-queries-capture-and-sync)):

- A concurrent attempt's 409 body is `{ error, heldMs }`, where `heldMs` is how
  long the admitted sync has held the canonical root.
- The time from admission until the sync's first worker starts (on a hosted
  install, after the mirror lock, startup view and origin probe) is bounded at
  120 seconds. Past it the stream ends with `{ type: "done", success: false,
  reason: "launch_timeout", text }`, the reservation is released and nothing
  has run. `reason` is present only on this refusal. `brainSync()` keeps
  mapping it to `{ success: false, message }`.
- Each admitted UI sync is an Activity run with root span kind and origin
  `cron` and `jobName: "ui-sync"`, attributed to the requesting principal. Its
  terminal outcome carries the exit status and last output lines, and its
  `job_output` event carries the output tail.

<a id="sync-incoming-policy-review-additive-4256"></a>

### A sync's incoming policy change is reviewed, not failed (additive, #4256)

`POST /api/brain/sync` may send one new frame,
`{ type: "policy_review", turn_id, request_id, review: PolicyChangeReview }`,
followed by `{ type: "done", success: false, reason: "policy_review", text }`,
when a hosted pull's only tier A change is `context/policies/governance.md`
([HTTP reference](../http-api.md#corpus-queries-capture-and-sync)). Nothing is
published. The internal `POST /api/brain/sync/policy/:turnId/:requestId`
takes `{ approve }` from the owner whose sync opened the review and returns the
recorded `PolicyChangeReview`; only an approval writes, through the existing
policy writer. `brainSync()` keeps mapping the terminal frame to
`{ success: false, message }`, and clients that ignore unknown frame types are
unaffected. No agent runtime proposes or answers these reviews.

<a id="typed-status-software-identity-additive-598"></a>

### Typed status software identity (additive, #598)

`SystemStatus` in `@schlessera/brain-ui-sdk/protocol` declares
`software: { release: string; sourceCommit: string }`, the object authenticated
`GET /api/status` already returns ([HTTP reference](../http-api.md)). `release` is
the installed `@schlessera/brain-ui-server` package version and `sourceCommit`
the configured source commit, equal to `version`. `version` stays the source
commit: it is never a release and clients must not parse it as one. The served
response is unchanged; this only types it. The Activity bug report prints
`server: {release}` and `server commit: {sourceCommit}` only when this read
succeeded, and no server line otherwise.

<a id="worker-host-status-additive-1632"></a>

### Worker host status (additive, #1632)

Authenticated `GET /api/status` gains `runtime.workerHost`, typed as
`SystemStatus.runtime.workerHost` (`WorkerHostStatus`) in
`@schlessera/brain-ui-sdk/protocol`. It is the latest real probe of the agent
worker boundary per mode: `ordinary` for chat, voice and handoff turns,
`restricted` for autonomous turns. Each present mode is `{ available,
checkedAt, trigger }`, with `requirement` when `available` is false; that is
the probe's named requirement, the same text a refused turn names. Boot probes
`ordinary`, and `restricted` only while autonomous work is enabled. A failed
boot probe is logged once and never refuses the boot. Every later probe
re-records its mode: each turn's own gate (`trigger: "turn"`) and each
explicit check (`"check"`).

Authenticated `POST /api/status/worker-host` takes no body, re-runs the boot's
probes and answers 200 with the same `WorkerHostStatus` object. In
`@schlessera/brain-ui-react`, `BrainApi.status()` types `runtime.workerHost`
and `BrainApi.checkWorkerHost()` makes this request.

The status reports; it does not decide. A pass is never cached and a known
failure never short-circuits a turn: every turn runs its own probe and refuses
with `worker_host_unsupported` naming the requirement
([maintainer ruling](https://github.com/schlessera/brain-kit/issues/1632#issuecomment-6112509133)).
A requirement may end in a parenthetical detail. When a turn's separate-UID
launch times out during identity setup, its refusal names the supervisor's last
recorded setup step there. The probe's own requirement is unchanged
([additive, #3664](../integration-contract.md#setup-timeouts-name-their-step-additive-0450-3664)).
Clients must tolerate either mode being absent.

### Capability report (additive, #3135)

Authenticated `GET /api/status` gains `capabilityReport`, typed as
`CapabilityReport` in `@schlessera/brain-ui-sdk/protocol`. `WorkerHostStatus`
is unchanged. The [local development guide](../local-development.md#capabilities)
lists the ids, reasons, remedies and freshness windows; the
[decision](../decisions/local-capability-report.md) says why they are separate.

| Field | Meaning |
| --- | --- |
| `mode`, `modeReason` | `hosted`, `local_pre_trust` or `local_trusted`, and one sentence saying why. |
| `generation` | Increases within a server process whenever the reported facts change. |
| `identity` | Opaque `{ app, brain, account, authEpoch }`. Discard a report whose identity is not the current one. |
| `limited` | `{ active, capabilityIds, asOf }`, computed by the server. Clients do not derive it. `asOf` is ISO UTC when a listed capability's evidence is no longer fresh, else null. |
| `capabilities[]` | `{ id, label, group, availability, guarantee: { strength, scope }, evidence: { observedAt, source, freshness }, reason?, remedy?, affects }` |
| `limits[]` | `{ id, label, value, unit, strength, observedAt }`; `value` is null when no limit applies. |

`availability` is `available`, `unavailable`, `disabled` or `unknown`.
`strength` is `kernel`, `application`, `soft`, `configured`, `none` or
`unknown`. `freshness` is `fresh`, `stale` or `unknown`. None of the three
implies another. Clients tolerate unknown ids, reasons and remedies, and read a
missing field as unknown. A server without `capabilityReport` does not report
its capabilities; that is not a claim that everything is available.

Reading the report admits nothing. An operation runs its own live checks, then
renews the evidence it needs, and can refuse with 503
`{ error: "capability_unavailable", capabilityId, reason, message, remedy? }`
(`CapabilityRefusal`), before any effect. On a hosted server the two revert
requests can answer so for `undo`. On a hosted or a local server a refused turn
ends with the WebSocket error code `CAPABILITY_UNAVAILABLE`, and a refused
handoff summary with a failed `handoff_draft`
([wire contract](wire.md#capability-refusal-additive-0470-3136)). Each new worker check renews the entries it
decides, a turn's own check included. `POST /api/status/worker-host` also
renews this report's evidence; its response is unchanged.
`CAPABILITY_REASONS` and `CAPABILITY_REMEDIES` give the wording for each code.

<a id="missed-scheduled-jobs-additive-0460-5714"></a>

### Missed scheduled jobs (additive, 0.46.0, #5714)

`brain-ui-cron crontab` records the jobs it emitted, base and module jobs, in
the UI database it already records module discovery in, under the same rules:
each job's name and schedule, the time zone this process resolves (a crontab
without `CRON_TZ` runs in it; a `TZ` that is not an IANA name exactly as
written, such as a POSIX rule or a name in another case, is recorded as given
and leaves its jobs `unchecked`), and the emit
time. Each emit replaces the whole
set. The write fails open: the crontab is emitted either way, and a failure is
reported on stderr. A schedule the check cannot evaluate is reported there
too, once per emit.

Authenticated `GET /api/status` gains `cronScheduleCheck: { available,
emittedAt }`, typed as `SystemStatus.cronScheduleCheck`. `available` is false
until that record exists, and then no job carries a schedule state: checking is
unavailable, which never means the jobs are on schedule. A record older than
the latest emit's module discovery run (the emit could not replace it) is
treated the same way. Each `cronJobs[]`
entry of a recorded job gains `schedule: { expression, timeZone, state,
firstMissedAt?, missedCount? }` (`CronJobSchedule`), and a recorded job is
listed before its first run. `state` is:

- `missed` when at least two of the job's due times fall after its baseline
  and at least an hour before now, with no run started since. The baseline is
  the later of its last `cron_runs` start (a run still `running` counts) and
  the emit time, so due times that passed while the container was down never
  count. `firstMissedAt` is the first such due time and `missedCount` how
  many there are.
- `unchecked` when the schedule is outside the numeric five-field grammar,
  the zone is not an IANA name as written, or two crontab lines run the job name on
  different schedules (`expression` then lists them, separated by `; `), or
  its own run history cannot be evaluated. It is never missed and never on
  schedule.
- `on_schedule` otherwise.

A job with runs that is not in the record (disabled, removed or renamed) keeps
its entry as before, without `schedule`, and is never missed. A job added to a
module after the container started is not in the crontab, nor in the record,
until the next start.

A missed job raises one Activity inbox item, `kind: "failure"` with the tag
`missed:<job>` and that tag as its `runId`, on the cadence of a failing job's
item ([decision](../decisions/failing-job-notifications.md)): a push when it is
created, at the third missed due time unless acknowledged, then weekly, all
counted in due times. Its body names the job, its schedule and zone, the first
missed due time and the count; its push names only the job, the count and the
age, never error text. It clears as soon as the job starts again, and when the
job is no longer missed after a restart, becomes unchecked, or is no longer in
the record. The inbox and the push queue show it only while the current check
still finds the job missed from the same first due time: a start, a new emit
or a removal hides it at once, before the notifier resolves it, and while
checking is unavailable none is shown or pushed; once the check confirms it
again it comes back as it was, dismissal included; dismissing all leaves it
standing. A missed spell that starts
at another first due time is a new item, so an earlier dismissal never hides
it. `cronJobs` and `cronScheduleCheck` come from one evaluation of one
database snapshot, and a new crontab emit is checked on the next notifier
tick. The check
runs on every status read and every 15 minutes on the server's notifier tick
([decision](../decisions/missed-scheduled-jobs.md)).

<a id="safety-recording-status-additive-3810"></a>

### Safety recording status and owner recovery (additive, #3810, #3812)

For the host's owner, authenticated `GET /api/status` gains optional
`safetyRecording`: `{ latched, since, reason, cause, retained, lastRecovery }`.
`latched` is true while the brain-wide safety recorder is failed. `since` is
the Unix-millisecond time of the first latch; `reason` is `recording_failed`
or `capacity`, and `capacity` only when a capacity check refused the write.
`cause` is the first latch's `{ reason, site, turnId, errorClass, message,
stack, since, count, durable }`: identifiers and error text only, never
message content; later latches only increase `count`. `retained` is true when
only this process holds the loss because its durable notice could not commit;
`cause` is then the cause this process holds, with `durable: false`.
`lastRecovery` is the latest `{ trigger, actor, at, gapped, cause }`, where
`trigger` is `boot`, `automatic` or `owner`. Other principals never receive
the field.

The host's owner is the principal the host's owner rule admits
([who that is](#activity-reads-reach-the-runs-account-5933)): an owner login
in every auth mode and the operator under `none` and `tailscale`, never a
proxy user or a delegated agent login. Since #5945 (additive) the field and
the recovery route below follow that rule; before, they admitted an owner
login only, so under `none` and `tailscale` nobody could see the latch or
recover it. A request whose owner rule cannot be read is answered as one from
anyone else, and the host logs the failure by its error class.

A brain-wide latch is the exception, not the rule. A failure before delivery
refuses its one turn; lost evidence after delivery restricts its chat with a
permanent gap; only an evidence store that cannot take a scoped fact latches
the brain. While latched, new turns run under their tainted policy with a
permanent pre-delivery gap, and the host clears the latch by itself once the
gap facts are durable and every producer that predates it has ended, failed or
not
([proportionate containment](../decisions/proportionate-containment.md)).

`POST /api/status/safety-recording/recover`, for the host's owner only, takes
a JSON body (ignored), runs the same recovery and answers 200 with `{ recovery,
safetyRecording }`. Any other principal gets `403 { error: "Owner access
required" }` and nothing runs. It refuses with 409 `{ code: "producers_open",
message, retryable: true }`, changing nothing, while any safety producer or
collection is open. Each recovery is recorded with its trigger, actor, time
and the cause it cleared. Affected chats keep their gaps.

<a id="google-status"></a>

### Google availability

Since 0.46.0 (#5124, #5571), for the current Google owner, authenticated
`GET /api/status` gains optional `google`: `{ state, reason, revocation,
disconnect }`. `state` is `available` or `unavailable`, `reason` why it is
unavailable (for example `token_missing`, `revoked` or `disconnected`, or
since #5612 `home_unverified_barrier`: the home lies behind a directory the
separate worker identity may not search, on a filesystem the server cannot
verify enforces that, with no such directory on a filesystem it can verify
anywhere on the home's path, where no worker mask can be laid; the check
judges the path by the launcher's own search for a bind of `/`
(`rootBindBarrier`), so it refuses where the root bind of a full worker view
that holds the home refuses `unverified_barrier` for want of such a
directory; a path whose mask cover the launcher refuses outright, an
ancestor linked, changed or owned by another user, passes the check, as no
worker reaches the home, while the launches that hold it refuse on their
own; or, additively since #5612 item 49, `home_unverified_acl`: that search
finds no directory that denies the identity, because an access ACL may let
it search one its mode bits close (`aclDenies`), or that ACL cannot be read
(a directory's search comes from its access ACL where it has one, not from
its mode bits alone: for one in the server's own group, the ACL's own entry
for the owning group under its mask closes it, since #5612 item 88, not the
mode's group bits, which then show the mask),
and the mask widened to that directory is not safe to lay, so the root bind
lays the home's own mask through it; the check passes on that mask where
the kernel enforces that ACL on every such directory, and refuses with this
reason where one lies on a filesystem the server cannot verify enforces it
(`rootBindAclPassage`,
`packages/host-runtime/src/server/worker-private-homes.ts`); or, additively
since #5612 item 59, `home_barrier_lapsed`: a worker view still running was
built while a directory on the home's path kept the separate worker identity
out, so it lays no mask over the home and needs none while that directory
does, and that directory no longer does (the launcher's own search from that
view's bind root, against the uid that launch judged it by, that uid's own
access-ACL entry deciding first where the ACL names it, stops at the
directory that view relied on and no longer finds a
credited barrier there or above it, or, since #5612 item 66, one of the
directories from that root down to it is no longer the node its launch
recorded at that place, each compared by its device and inode:
`liveViewBarrierLapsed`, same file); the check refuses where it would
otherwise pass, until every such view has ended or its directory keeps the
identity out again, and no running worker is stopped for it),
`revocation` the `{ cause, at, kept }` of a definite revocation, or `null`, and
`disconnect` the owner's disconnect kept in the Google home, `{ phase, cause,
at, purge }`, or `null`, as `brain google status` reports them
([CLI](cli.md#google-commands-additive-0460-4208)); `purge` (additive, 0.47.0,
#5974) is `{ state, confirm }` here, without the CLI's `message`. Its `state`
is `complete`, `unfinished` or `unknown`, and `confirm` lists where to confirm
the disconnect again: `host`, the [disconnect action](#google-disconnect), or
`cli`, `brain google disconnect`. Additively since #5612 item 60, each
change of `state` and `reason` into, between or out of a `home_*` reason
other than `home_unset` is also kept as the governance event `google_availability`, once per change and
across a restart ([governance events](../http-api.md#governance-event-kinds)),
so the cause outlives its fix; the host-log WARN stays. Since #5612 item 67 a
change that could not be recorded is tried again in order, before any later
one, and the newest event outlives the 90-day retention of events in no
session, so a restart compares with it. Since #5612 items 72, 74 and 80 a
retry whose key holds another change is recorded under a fresh key, a last
change that cannot be read is read again at each try and each later change
(until then a change into a refusal is recorded with `previous: null`, and any
other change waits in order with every change behind it), and at most 32
changes stay queued, the one that cannot be recorded included: past that,
those between it and the newest are collapsed into one change from it to the
newest, with one host-log WARN until a change is recorded again, and a stop
that drops queued changes WARNs once, naming those still queued. After Google refuses the
connected grant's refresh as revoked, no Google call runs with that grant, its
data stays until the owner confirms the purge through the
[disconnect action](#google-disconnect), and reconnecting clears the
restriction. While a disconnect is kept, `reason` is `disconnected` whatever
the home still holds: `phase` is `started` (it did not reach its end) or
`ended`, `cause` the step that did not finish (`revocation_failed`,
`token_not_removed`) or `null`, and a record that cannot be read is `{ phase:
null, cause: "record_unreadable", at: null }` with a `purge` of `unknown`,
which restricts too. `null` beside a `home_*` or `probe_failed` reason says
nothing: the home's record was not read. Only a
completed connect clears it. A connect that started replacing the token and
has not published its connection marker closes Google too, whatever records
the home keeps (since #5594): `reason` is `connect_incomplete` unless another
reason already makes Google unavailable, and no Google call runs until a
connect completes. So does a marker another connect published for another
token than the file holds (since #5612). A marker that cannot be read, or
holds nothing connect writes, closes Google as `connection_marker_unreadable`
(since #5612), for that home only, until it reads again or a connect completes;
every call reads it again. Other principals never receive the field, and a
request whose owner rule cannot be read omits it, which the host logs by its
error class (since #5972); it carries no token, secret or mail.

<a id="no-google-owner-under-proxy-auth"></a>

**No Google owner under `AUTH_MODE=proxy` (#5604).** The current Google owner
is an owner login, or the ambient principal of a `tailscale` or `none` host
(`googlePrincipalKind`, `packages/ui-server/src/google/authority.ts`). A
proxy host has neither: each upstream user is its own account
([account partition](#account-partition-key-additive-1014)), whatever name the
proxy gives it, so none holds the owner's Google role, and the host has no
owner identity to bind a Google connection to. Under `AUTH_MODE=proxy`, no
route and no WebSocket frame grants an upstream user Google authority or
reaches Google. Every owner route answers 403 (Settings' Google read and
actions, the training confirmations, remembered approvals, session
allowances, read grants, undo and [disconnect](#google-disconnect)). A route
may answer 400 or 404 before its authority check, and none answers success:
`GET /api/sessions/:id/google/gmail/messages/:message/body` checks its ids and
the chat first, so it answers 400 for a malformed id, 403 for another
account's chat, 404 for a message no Gmail result in the chat returned, and
403 for the rest. `GET /api/status` carries no `google` field, and a chat's
history (`GET /api/sessions/:id`, and a resume over the WebSocket) replays no
Google read answer. The Google tools refuse every turn `policy_denied` /
`not_owner` before any request, and an answer to a Google card is ignored,
even in the upstream user's own turn. This release gives proxy mode no Google
owner; a host that connects Google runs in `password`, `tailscale` or `none`
mode.

<a id="account-bound-safety-history-additive-3952"></a>

### Host secrets

Since 0.46.0 (#5703, [decision](../decisions/host-secret-relay.md)), the owner
manages the host secret store. Only the host's owner reaches these routes: an
owner login, or the operator under `none` and `tailscale`. Every other
principal, a proxy user and a delegated agent included, gets `403`. Writes need the browser's
exact `Origin`. Responses are `private, no-store`.

- `GET /api/secrets` returns `{ status, secrets }`.
  - `status` is `{ available: true }`, or
    `{ available: false, reason, detail }`. `reason` is one of `home_unset`,
    `home_refused`, `key_unset`, `key_short`, `store_unreadable` or
    `store_key_mismatch`; `detail` names the setting, never a path.
  - `secrets[]` is `{ name, origins, placement, createdAt, updatedAt }`. A
    value is never returned.
- `PUT /api/secrets/:name` with `{ value?, origins, placement }` creates (`201`)
  or replaces (`200`) a secret and returns `{ secret, created }`.
  - `origins` holds 1 to 8 exact `https:` origins.
  - `placement` is `bearer`, `token`, `x-api-key`, `api-key`, `x-auth-token`,
    `x-access-token` or `private-token`.
  - Without `value`, only an existing secret's origins may shrink, with its
    placement kept. Anything else is `409` `value_required`.
  - Other refusals are `400`: `value_line_break`, `value_too_long`,
    `value_too_short`, `value_characters`, `name_invalid` and
    `binding_invalid`. A full store is `409` `store_full`, and an unusable
    store is `503` with the status reason.
- `DELETE /api/secrets/:name` returns `204`, or `404` `not_found`.

### Secret capture answers

Since 0.46.0 (#5703), one open [`secret_request`](wire.md#secret-requests) is
answered over HTTP, never on the socket. Both routes need the request's own
principal, its exact `turnId` query parameter and the browser's exact
`Origin`, and both answer `private, no-store`. An unknown or foreign request
is `404` `secret_request_not_found`.

- `POST /api/secret-requests/:requestId` with `{ "value" }` stores the value
  under the request's name, origins and placement, and returns
  `{ stored: true, name, created }`.
  - Only the host's owner may store. Any other principal, a proxy user
    included, gets `403`.
  - A refused value leaves the request open. The refusals are the
    [host secret routes'](#host-secrets) value and store refusals, plus `409`
    `secret_request_busy` while a store of the same request is in progress.
- `POST /api/secret-requests/:requestId/decline` settles the request as
  declined and returns `{ declined: true }`.

### A chat's safety history belongs to its account (additive, #3952)

A turn, a safety read (`GET /api/sessions/:id/safety`, WS `safety_read`) and
an owner review of a chat now accept any principal of the chat's account, not
only the principal that started it. A principal id always matches itself.
Two different ids match only when both resolve to the same account partition,
which today means two owner logins, so an agent, ambient or system principal
matches only itself; a missing or unresolvable principal matches no other id.
Another account's principal is refused exactly as before. Read
snapshots, review handles, receipts and the verdict's `principalId` stay bound
to the exact principal. Nothing previously accepted is refused, and stored
rows are not rewritten ([decision](../decisions/session-safety-reviews.md#a-chats-safety-history-belongs-to-its-account-3952)).

<a id="durable-safety-account-additive-3962"></a>

### A chat's safety history outlives the login that started it (additive, #3962)

The same turn, safety read and owner review keep accepting another owner
login after the login that wrote the history has been pruned. The host stores
each safety record's account beside its principal when it writes it, from the
principal's own row, so a pruned owner login's record still names the owner
account. That stored account is never a credential: the caller is still a
current, authorized login, and a pruned, expired or revoked principal gains
nothing. A record written before this change, whose principal is already
gone, stays unknown and refused. Stored evidence that is corrupt, or that a
live principal row contradicts, matches no principal at all, its own
included. Nothing previously accepted is refused except a record whose stored
evidence is contradictory, which no released host writes, and attribution,
records, verdicts, gaps and generations are not rewritten
([decision](../decisions/session-safety-reviews.md#a-chats-safety-history-outlives-its-login-3962)).

<a id="retained-conversations-account-additive-3963"></a>

### Retained conversations list the account's histories (additive, #3963)

`GET /api/sessions?includeRetainedConversations=true` lists, in
`retainedConversations`, the host-only histories of the caller's account: its
own, and those another owner login started, including one whose login has
since been pruned. An agent, ambient or system principal still lists only its
own. A history whose stored ownership evidence is corrupt or contradictory is
listed for nobody. A page scans up to 200 rows at a time, skipping fully retired
batches internally. Only a visible ID can be the exclusive `retainedAfter`
cursor. With `retainedOnly=true`, the server skips native discovery and returns
`sessions: []` without backend warnings. This requires
`includeRetainedConversations=true` (otherwise HTTP 400). Clients keep the
first page’s sessions and warnings even if an older server repeats them
([wire](wire.md#retained-voice-history-belongs-to-its-account-additive-0450-3963)).

### Current generation in the opted-in session list (additive, #3231)

With `includeRetainedConversations=true`, both native sessions and retained
conversations can include `generation`, the current positive integer used
by deletion review. A native session without a dialogue owner starts at 1.
Restore advances existing generations. Refresh the list for review and again
before submission. A change requires new consent. Older hosts may omit the
field. The unqualified list is unchanged.

The browser client accepts an optional abort signal as the second argument
to `sessions(retainedAfter?, signal?)`. Revalidation bounds a complete list
read, including its cursor pages, to ten seconds. The first check after the
host names the login, and Check again, each start one fresh read for every
pending chat and ignore superseded replies. A list the page read earlier
answers neither, however recent it is. A missing row or a
timeout alone proves neither retirement nor ownership. The browser client
also accepts `principals(signal?)`. Each deletion review, including the final
check before submission, allows ten seconds for both reads together. An
expired or dismissed review cannot submit a deletion.

<a id="session-reads-answer-only-the-chats-account-additive-5939"></a>

### Session reads answer only the chat's account (additive, #5939)

`GET /api/sessions`, `GET /api/sessions/:id` and
`GET /api/sessions/:id/recovery` admit a chat only for the caller's account,
by the rule every WebSocket message that acts on a session follows
(`mayActOnSession`, `packages/ui-server/src/ws/session-recovery.ts`; the
[wire contract](wire.md#server--client-frames)): every ownership record of
the chat is the caller's login or another login of its account. Another
account's chat is answered exactly as one no backend holds, and nothing of it
is read: the list omits it, and a listed chat whose handoff source it is
names that source with `title: null` and no `backendId`; the history read
answers 200 `{ id, messages: [], googleReadAnswers: [] }`, as for an unknown
id, without reading the chat's backend history, local exchanges or Google
answers; the recovery read answers its 404 `SESSION_NOT_FOUND`, after the
principal check that answers a revoked caller 401 first. Two owner logins are
one account; a proxy user, an agent login and a tailscale device are each
their own. A chat with no ownership record is still read and listed for every
signed-in caller, and one whose ownership cannot be read is answered as
another account's, with a WARN in the host log. No shape changes.

<a id="every-session-route-answers-only-the-chats-account-additive-5939"></a>

### Every session route answers only the chat's account (additive, #5939)

The other HTTP routes that name a session admit it by the same rule
(`mayActOnSession`), after their own principal checks. Another account's chat
gets exactly what an id the host does not know gets on that route (status,
headers and body), and nothing of it is read, written or started:

- `GET /api/sessions/:id/attachment-reads`: 200 `{ sessionId, reads: [] }`.
- `GET` and `PUT /api/sessions/:id/profile`: 404
  `{ error: "This chat is not known to the host." }`; nothing is saved.
- `GET /api/sessions/:id/network-grants` and
  `DELETE /api/sessions/:id/network-grants/:grantId`: 404
  `{ error: "Session not found" }`. Another account was answered 403 before;
  a chat whose recorded owners are not all the caller's account is now 404
  too. Nothing is listed, revoked or recorded.
- `GET /api/sessions/:sessionId/turns/:turnId/journal`, its `:sequence/preview`
  and its `:sequence/:side`: as a turn the journal does not hold, 404 for a
  human owner or ambient caller and 403 for a delegated one.
- `GET .../journal/code/preview`: 409; `GET .../journal/code/revert/:id`: 404;
  `POST .../journal/code/revert`: 409, with no effect started.
- `GET .../revert/plan` and `POST .../revert`: their 409 for a turn with no
  retained history (a replayed operation identity: its "belongs to another
  request" 409); `GET .../revert`: `{ receipt: null }`;
  `GET .../revert/:operationId`: 404. Nothing is reverted.

The session safety read and reviews, the code-change preference, and the
GitHub and Google routes under `/api/sessions/:id` already answered only the
chat's account, and another account's chat as an unknown one; they are
unchanged. A chat with no ownership record keeps the admission the session
reads give it. No shape changes.

<a id="governance-reads-and-a-turns-apify-spend-answer-only-the-callers-account-additive-5946"></a>

### Governance reads and a turn's Apify spend answer only the caller's account (additive, #5946)

`GET /api/governance/events`, `GET /api/governance/roadblocks`, and the turn
scope and unresolved runs of `GET /api/apify` answer only what the caller's
account may read. No shape changes; a caller no longer receives another
account's records.

- **Governance events.** An event of a chat reaches the chat's account, by the
  rule the session routes follow (`mayActOnSession`,
  `packages/ui-server/src/ws/session-recovery.ts`). An event no chat holds
  (`sessionId: null`) is host material and reaches the host's owner only, by
  the host's owner rule ([Activity reads](#activity-reads-reach-the-runs-account-5933)).
  Both are decided per event before `limit`: a page holds `limit` events
  whenever that many the caller may read follow `after`, `nextAfter` is a
  cursor over what the caller may read, and a short page is still the end.
  `?session=` naming another account's chat answers exactly as an id the host
  does not know (200 `{ events: [], nextAfter: null }`, `Cache-Control:
  no-store`), and none of its events are read.
- **Roadblocks.** An episode is counted only when the caller may read its
  turn's run, as the caller's own `query_activity` `roadblocks` scope counts
  it ([MCP](mcp.md#chat-ui-in-process-tools-mcp__brain-ui__)): a run reaches
  its account, and an episode no turn names, or whose turn no record places,
  is host material. Totals, rankings and example turn ids come from those
  episodes only.
- **A turn's Apify spend.** `?session=&turn=` naming another account's chat
  answers exactly as an unknown session: a turn scope with nothing spent and
  no unresolved run. The human-owner gate, the provider state, the policy and
  the account-wide and brain scopes are unchanged.
- **Unresolved Apify runs.** Without `?session=&turn=`, `spend.unresolved`
  lists only the runs of chats the caller may act on, by the same rule
  (#5951). They are chosen before the list's cap of 50, so another account's
  runs never crowd the caller's out. `day`, `brain_day` and `coverage` describe
  the brain's one shared budget and still count every run; `?refresh=1` still
  settles every open run.

A chat ownership that cannot be read hides that chat's events and answers its
`?session=` as unknown, with the WARN `mayActOnSession` logs; a run placement
or audience that cannot be read hides that episode; a host-owner check that
fails hides host material from that request; a reader that cannot be built
reads an empty report. The last three are each recorded once per request
as a WARN in the host log, naming the failed check (`governance.check`:
`run_placement`, `run_audience`, `host_owner` or `reader`) and the failure's
class (`error.class`), never a chat, a turn or a payload. A chat with no
ownership record keeps the admission the session reads give it: every
signed-in caller reads its events, its turns' spend and its unresolved runs.

<a id="root-server-warning-additive-1638"></a>

### Root server warning (additive, #1638)

`WorkerHostStatus` gains `rootServer: { warning }`, present only while the
server runs as uid 0 (real or effective). Its workers then run as uid 0 too
and keep what root can do without writing: they can read root-owned files and
connect to root-owned and abstract Unix sockets. `warning` is the sentence the
boot log emits once, as a `WARN`, and names exactly that. It appears on
`GET /api/status` as `runtime.workerHost.rootServer` and in the answer of
`POST /api/status/worker-host`, and stays for the life of the process. The
server is not refused for running as root
([maintainer ruling](https://github.com/schlessera/brain-kit/issues/1638)).
The app shows a standing notice above the composer while it is present.
Clients must tolerate it being absent.

<a id="unreadable-brain-subtrees-additive-5700"></a>

### Unreadable brain subtrees (additive, 0.46.0, #5700)

`WorkerHostStatus` gains optional `unreadableSubtrees: { checkedAt, paths,
more }`. Every maintenance launch collects the brain's `.gitattributes` files
by walking its startup view. A directory below the brain root that the
server's user cannot list or search (`EACCES` or `EPERM`) is skipped instead of
failing the launch, and its subtree contributes no attributes: Git in the
worker reads them only from the frozen attribute tree. The root itself, and
any other error, still refuse the launch. Each launch in the server process
whose walk runs replaces the entry with the subtrees it skipped: `paths` names
at most 20, in walk order, as `{ path, code }` with `path` relative to the
brain root and `code` `EACCES` or `EPERM`, and `more` counts the rest.
`checkedAt` is the ISO time of that walk. A walk that skips nothing removes the
entry. A launch that walks nothing leaves it unchanged: one whose Git inputs
are collected privately under a separate worker identity, or one for a brain
without Git metadata. It is held in memory only: after a restart the next
walk reports it again.
Each launch that skips anything also logs one `WARN` naming every skipped
path and its code; launches from the cron process log that `WARN` only. It
appears on `GET /api/status` as `runtime.workerHost.unreadableSubtrees` and in
the answer of `POST /api/status/worker-host`. No governance event is recorded
([maintainer ruling](https://github.com/schlessera/brain-kit/issues/5700)).
The app shows a standing notice above the composer while it is present.
Clients must tolerate it being absent.

### Verified worker identity (additive, #1677)

Successful worker-host checks may include `identity: "separate_uid"` and
`workerUid`, the actual nonzero outside UID verified by that execution's host
probe. `GovernedStatus.identity` additionally accepts `"separate_uid"` with
the same optional `workerUid`. With no identity helper configured the governed
status retains `"shared_uid"`. A configured but unqualified helper does not
produce a separate-UID receipt or silently fall back to shared identity.
Clients tolerate omitted identity/UID fields and new named qualification
requirements. See the [host protocol](../hosting/agent-workers.md#separate-worker-identity).

The optional host input `BRAIN_UI_WORKER_IDENTITY_HELPER` is one absolute
root-owned executable path, never a shell prefix. Its versioned descriptor
protocol, required group access and best-effort recovery limitations are
documented with the host boundary. Production helper installation belongs to
the public hosting template; the packages ship no production setuid binary.
Version 1 gains an additive `view` operation and launch field in 0.44.0
(#2696). A governed launch that retains provider folders requires it, and a
helper without it refuses those launches before payload start.

<a id="session-network-grants-additive-0450-3595"></a>

### Session network grants (additive, 0.45.0, #3595)

`GET /api/sessions/:id/network-grants` returns `{ sessionId, grants }`
(`SessionNetworkGrantsResponse`, each entry a `NetworkGrantView` with
`suspended: boolean`, set whenever new taint classes arrived or session safety
coverage is incomplete) for the authenticated owner's live session, omitting
revoked grants and grants from an older history generation.
`DELETE /api/sessions/:id/network-grants/:grantId` revokes one active standing
grant, records `network_grant_revoked`, notifies subscribed connections with
`network_grants`, and answers `{ revoked: true, grantId }`; revocation affects
later connections only. Both routes return `Cache-Control: no-store` and enforce
session account ownership (`401`/`400`/`404`; another account's session is the
unknown session's `404`, #5939). See
[the HTTP reference](../http-api.md#session-network-grants-3595).

<a id="governance-events-additive-1651"></a>

### Governance events (additive, #1651)

Authenticated `GET /api/governance/events` reads the governance events the
server keeps with session history: one machine-readable record per sandbox or
governance intervention in a turn. It filters by `session`, `turn` and `kind`
and pages with `after` and `limit`, answering `{ events, nextAfter }` in id
order. Each event is `{ id, sessionId, turnId, at, kind, schemaVersion, actor,
model, profile, payload }`. The [HTTP specification](../http-api.md#governance-events-additive-1651)
holds the parameters, the errors, the attribution values and every kind's
payload fields.

Each read answers only the caller's account's events and, for the host's
owner, host material (additive, #5946;
[account scope](#governance-reads-and-a-turns-apify-spend-answer-only-the-callers-account-additive-5946)).

Additively (#4211), version 1 `outward_action` accepts `google_write`, requiring
strict irreversible Google metadata. New version 1 `google_reversible_action`
records reversible decisions and their inverse reference. `google_call` gains
optional `callId`, `effect`, `target`, `decision`, `admission` and
`decisionEventId` metadata. Additively (#5604 item 67), a `google_call`
`approvals` entry for a card answer that never left names the card it marked
(`toolUseId`), which `session_resume` replays the mark from
([wire](wire.md#tool-resolution-receipts-additive-957)). Every line of a call, its corrections included, is
filed under the chat the call started in, the one its card was shown in, even when the turn's chat changes while
the card waits (#5604 item 75). The separate audit remains best-effort and is
never safety evidence; neither are Google action receipts. Only the decision
and inverse commit is required before dispatch. No mail body, snapshot or
serialized message belongs in these governance payloads.

The additive `egress_connection` kind records the concrete turn proxy's host,
port, visible HTTP method/path, bytes, accounting scope, duration and outcome.
Additively (#3595), `egress_connection` may carry `approvalScope`
(`once | origin | session | legacy`), `safety_admission_expired.reason` accepts
`operation_cancelled` (#4966), and two governance event kinds are added:
`network_grant` (v1) and `network_grant_revoked` (v1).
CONNECT records opaque bytes without a path or content claim; the inference
tag comes only from the actual relay. Inference records may carry monotonic
millisecond offsets from the operation start: `admitMs` (first admission returned after its final synchronous commit check), `bodyMs` (body read), `credentialMs` (credential resolved),
`dispatchMs` (immediately before upstream fetch), `headersMs` (fetch resolved)
and `firstChunkMs` (first upstream read resolved, including EOF). Its mark is
attempted once: a failed first mark remains absent and is never retried on a
later read. Reached offsets are
nonnegative, ordered and bounded by `durationMs`. Unreached marks are absent,
including on refused/failed attempts. `loopLagMaxMs` is independently the
maximum nonnegative drift of a 50 ms timer before dispatch (also sampled at
dispatch before a delayed callback can run); it is not a provider latency.
These optional host fields never alter request or response bytes. Timing and
per-request usage callbacks are best-effort: a failed callback leaves its mark
absent and cannot prevent dispatch or interrupt a response. A refused
first admission carries `admitMs` at the completed refusal decision, including
session-binding waits before proxy admission. A denied audit is submitted
synchronously at that boundary, so turn stop and settlement cannot outrun it.

Inference records also optionally carry provider-reported `inputTokens`,
`cacheReadTokens` and `cacheCreationTokens` per request. The relay inspects the
initial Messages SSE `message_start.message.usage` block, mapping
`input_tokens`, `cache_read_input_tokens` and `cache_creation_input_tokens`.
Only nonnegative safe integers actually reported by the provider are kept;
missing or provider-null fields are not inferred as zero. A missing, malformed, unsupported or
unreadable initial block leaves these fields absent. LF, CRLF and bare CR
line endings are accepted across chunk boundaries. Comment and ping frames
may precede the start; content, errors or another substantive frame end the
initial-usage window. The last `event:` field in a frame supplies its effective label. Parsing
consumes each retained character once, without rescanning the prefix after
each chunk. The event label (when supplied) and JSON type must both
identify `message_start`. Inspection is bounded to
the first 64 KiB, deferred outside the forwarding stack and never awaited; it
reads only chunks already forwarded and never alters or delays a chunk. The
record stores no stream text, and terminal observation never waits for parsing.
Existing `egress_denial` remains named
and versioned as before (version 1); additively since #5709 it carries optional
`taintReason` (`taint_not_allowed`, `taint_not_approved`,
`network_approval_expired` or `network_approval_unconfirmed`) only when `reason`
is `taint_allowlist`, leaving historical rows without the field valid and
non-taint denials unchanged. Header values, query strings and bodies are excluded.

The additive `provider_mask_refusal` kind (#2690) records a host bridge tool
that refused a path the turn's provider folder masks hide: the tool as the
agent called it, the brain-relative path, the `providers` rule and the policy
hash. One event is written per refused call.

**Durable session safety collection (breaking before 1.0, #3600).**
The version 1 governance taint payload optionally adds strict host occurrence
metadata; the source enum adds `legacy_unknown`. Every input/output/path/mark
signal is independent, including later signals from the same source. Exact
host-key retries deduplicate; changed identity/payload retries refuse. Admission
records the host admission decision. Unmatched input retains `trusted:false` and the policy hash (or `null`) and trust revision from the same live projection snapshot used for matching. Since #3609, verified exact-origin/tunnel matches retain `trusted:true`, `ruleId`, exact trust policy hash, `trustRevision` and `collectionRevision`; these immutable facts survive rule removal and detail pruning. The wire validator discriminates `trusted:true` (all evidence fields required, non-null hash) from `trusted:false` (no rule ID or collection revision); malformed trusted evidence is refused rather than shown as trusted. The existing v1 detector field continues accepting any valid ID; admission negotiation does not narrow it. Trusted admissions remain inspectable and do not contribute unresolved triggers. Unknown or independent signals stay restrictive. Verified proxy provenance records
only the actual web origin or opaque tunnel authority; worker tool arguments
never establish transport or repository provenance. The proxy's optional
`connectionId` relates its admission and receipt, without guessing a tool call.

An immutable occurrence starts open. The separate `taint_exposure` event records
host-proven bounded HTTP/tool delivery completion, or interrupted/unknown
completion. Each external result segment and later connection has independent
evidence. A CONNECT close or shell completion cannot prove bounded input ended.
Claude pre/post hooks and the Pi worker's awaited result RPC commit detection
before execution/result delivery. The host provider relay also refuses
unsettled/failed recording, independently of runtime hook cancellation, and
rechecks recording health and cancellation after awaiting budget admission.
Shared recording loss in another turn therefore fences the pending dispatch.
Claude reserves resumed input synchronously so immediate follow-ups remain
accepted while collector readiness is pending. Readiness must complete before
worker or SDK startup; failure releases the input reservation for retry.
Unsupported or metadata-free collectors retain
an incomplete epoch. The version 1 detector manifest explicitly excludes
proxied-shell local file reads and opaque tunnel inner protocols.

Pi's outer Agent hooks collect curated tool results before continuation.
Managed workers refuse all loaded external extensions and extension loading
errors before session creation, and recheck the live loader/runner before Agent
provider dispatch. No extension path, name or package identity is exempt. This
includes web/MCP/subagent extensions and handlers registered during execution:
live result/message mutation and independent custom-message injection make a
handler blacklist insufficient. No arbitrary extension delivery is qualified.

Refusal awaits the existing optional internal
`BackendBridge.inputSafety.unavailable()` notice and stops the worker. The host
owns durable failure retention; callback rejection alone cannot establish it.
Startup collector loss uses a typed one-way worker error, without awaiting an
RPC answer behind initialization. The host awaits its loss notice before
acquisition settles; only successful initialization acknowledges the detector
epoch. Ordinary cancellation, busy-session and caller refusals preserve their
existing outcomes and do not fail recording across the app. A
refused configuration must retain incomplete coverage through recovery. The
notice cannot grant authority or clear evidence, and transformed history is
never rewritten to recover coverage.

Failure to commit a collector-loss notice retains a bounded connection-local
loss marker and immediately refuses new collection/provider dispatch through
every facade. Producer completion must durably retain that loss before sealing
the epoch; failure leaves it open for restart classification. Explicit recovery
commits affected historical gaps before clearing local state, even if the
original notice rolled back. Unknown/capacity-overflow loss correlation retains
conservative gaps for all epochs.

No external extension receives nested `ctx.executeTool()` access; curated tools
contain no nested calls. The prior inline nested gate is removed, and no nested
execution capability is advertised. Managed workers pin the installed
`SettingsManager.getCacheWarmingMode()` method to `off`, including across
settings reloads and mode writes. This disables the installed CacheWarmer's
separate direct `ModelRuntime.streamSimple()` dispatch, which the Agent stream
fence does not wrap. Both provider-history guards and supported-host/selected
hosted proof remain required qualification; focused in-memory SQLite loopback
captures are not FULL write-worker/restart or namespace proof.
Search paths and explicit marks remain independent signals when the same line
also indicates truncation or contains ordinary excerpt words such as omitted.

**Turn-written search hits (additive, 0.46.0, #6026).** A `brain_search`
result in mode `grep` or `semantic-grep` shows canonical brain data only and
raises no occurrence for it, with one exception: a hit in a document the same
turn wrote carries the review state of the occurrences the chat held when the
turn wrote it. When each of those has a safe verdict, or there were none, the
hit raises nothing. Otherwise it raises one occurrence per source among those
still unresolved, with that source and the `tool_search_output` detector, so
it is reviewed with them and never reads as clean. A write is attributed to
the paths its call names: a file tool's path, `brain_update`'s, and
`brain_archive`'s source with the destination it reports, and the path
`brain_add` returns; a host application result's `changes` list every path
it wrote, even when empty. Any other call not known to be read-only, such as a shell
or an unknown tool, or a `brain_add` or `brain_archive` whose result names no
path, counts as a write of every document, so the occurrences held then apply
to every later hit of the turn; so does any call that may write from its
start until its result says what it wrote. A result shows a document by the paths of its
matches and passages, never by their text. A document an earlier turn wrote
is canonical.

The host retains an independent durable ledger, decimal uint64 revision,
once-only provisional-to-SessionKey binding and bounded coverage epochs. Every
pre-upgrade session is incomplete, including those with no old taint row; an
old row migrates as one known occurrence. Imported/discovered histories remain
unknown, including provisional owners discovered after migration. Canonical
aliases and actual history generations bind that evidence, including when
the catalog announcement precedes retained-dialogue adoption. A later typed
dialogue reuses the already-bound host owner; neither opening nor resuming it
rewrites the original binding. Resumes/backend
changes retain prior epochs, and forks inherit
unresolved evidence and unknown coverage only on their first unresumed turn.
Queued continuations retain that snapshot without recopying source evidence or
importing later source activity. Actual catalog creator, principal,
history owner, aliases and generation govern binding. Retired session/owner/turn
identities refuse late callbacks even after private detail is removed.
The principal binds as its account
([additive, #3952](#account-bound-safety-history-additive-3952)).

A fetch proved refused before execution remains an audited attempt and contributes
zero unresolved inputs (#4514). This also applies to the first unresolved ID
and handoff selection. When both the `tool_web_input` occurrence and its result
obligation committed, the backend's sole-admission denial appends
`not_delivered` and discharges the obligation in one transaction, and a later
result supersedes that fact. When the occurrence committed but the obligation
insert failed (a partial write), `endSafetyCollection`
(`packages/ui-server/src/governance/safety-store.ts`) makes one durable,
ordered decision inside the `ended = 1` transaction (isolated in a savepoint so
a capacity refusal fails closed on `not_delivered` alone without rolling back
`ended = 1` or owed-result gaps) after explicit admission-hook synchronization
completes with zero contradictions on the synchronous per-ID latch (covering
losses reported while `begin()` is queued, finalized results queued behind
denial, lost reference reads waiting for observation commit, reused IDs,
non-denial refusals, retired turns or chats, stale generations, and unhealthy
recorders); because it commits atomically with `ended = 1`, no later result can
land behind it. Delivery uncertainty and earlier records without proof
remain restricted. On the session safety history route, `nonDelivery=1`
requests the terminal exposure state `not_delivered`. Without this option
the attempt has the conservative v1 terminal representation `interrupted_unknown`.
The host's aggregate excludes proven non-delivery for both readers.

Effective admission is restricted for any unresolved occurrence, incomplete or
unknown coverage, pending recording, failure or exhausted capacity. Only a
proven new session with acknowledged mandatory collectors and zero unresolved
records can be normal. This deliberately changes the former no-row-means-clean
G6 default under the [dated ruling](../decisions/session-safety-reviews.md).
Existing provider history remains byte-identical. No review/clearing route,
trust enforcement or safety capability is enabled; the reviewed
public safety-history DTOs remain prospective. Older clients continue under host
restrictions without new mutation controls.

**Live admission supersession (breaking before 1.0, #3602).** Proxy dispatch,
both first-party backend gates, outward policy allowances and new journal
attribution use the current effective aggregate. The host reads
`(evidenceRevision, trustRevision, authorityEpoch)` with the exact turn/session
generation and frozen ordinary policy hash after its last asynchronous wait,
in the continuation that dispatches. Pi also rechecks after its post-permission
RTK and lock waits, with an exact-input, one-use final worker admission. New/pending input, recording loss and
unknown coverage remain restrictive; pending/failed verdicts never clear them.
A proxy may exclude only its own newly retained input from that request's
first-byte test when it was otherwise normal. A concurrent connection cannot
borrow that authority. Contacted-host legacy grants begin only at dispatch;
validated provider relays remain excluded from those grants.

A completed per-use outward approval is distinct from standing policy authority.
An earlier standing allowance is recomputed at dispatch; a stale pending card
is claimed/withdrawn through the coordinator, with a durable
`safety_admission_expired` governance event before the backend wait settles.
Its existing tool-resolution outcome is `expired`. No denied or interrupted
operation replays automatically. Direct host permission callers have the same
host-owned snapshot and withdrawal behavior. An answer claimed by a handler
stays under coordinator ownership while its legacy grant write waits; safety
invalidation, cancellation and grant-write failure settle it exactly once and
cannot dispatch a stale grant. Terminal event reasons are `safety_changed`,
`turn_ended` and `grant_storage_failed`. A successfully persisted legacy grant
remains its independent historical fact and cannot revive the expired call.
Receipt-storage failure stops the turn and emits an explicit failed terminal
outcome, without claiming durable withdrawal. Ordinary budgets, commands, profiles,
egress configuration, credential routing and outward/voice controls keep their
existing independent, turn-bound meanings. No persistent source matching,
Settings publication, scoped-network capability or owner review route is enabled
by this admission slice. Historical journal/egress/approval facts and provider
prefixes are unchanged; only later decisions and new journal attribution use
the live state.

**Individual verdict persistence (breaking before 1.0, #3601).** The host-only
writer now prepares one selected finalized occurrence and atomically commits
its immutable `safe` decision, revision and terminal request receipt on the FULL
SQLite write worker. This implements the dated
[G6 ruling](../decisions/session-safety-reviews.md); owner-authenticated HTTP/wire operations remain a separate implementation slice.
No endpoint or capability is added by this persistence layer. Host identity
arguments do not establish human authorization.

The authoritative projection reduces all retained compact identities and
committed decisions, independently of any history page. Resolving A leaves B
and later same-source C unresolved. Only complete detector coverage, zero
unresolved/pending occurrences and no recording/capacity latch permit normal.
Open/interrupted exposures refuse review; original occurrences, transitions,
decisions and historical policy facts remain immutable. Pruning removes display
detail only; selected IDs, verdict references, counts and revision survive.

Internal preparation accepts a strict version-1 single-occurrence body bound to
the exact SessionKey and expected evidence revision. Ranges, source-wide clears,
session-wide clears and caller authority fields refuse. Trust publication is not
part of this operation. A host-minted request binds canonical body digest,
principal, channel and generation, and expires after 900000 ms.
Time is sampled inside the acquired write transaction, after writer-queue and
SQLite lock waits. Issuance starts the full handle lifetime; decision and replay
expiry use execution time, and receipt retention starts at terminal storage.
New committed evidence stales a prepared review; pending input restricts immediately, and a
pending verdict never decrements the aggregate. Failed verdict COMMIT rolls back
decision, revision and receipt together without reporting success.
Recording-loss refusals remain `recording_failed`, distinct from input that is
still `recording_pending`, including loss retained only by the app connection.

Same-body retries retain their exact original receipt, including its historical
projection, for 86400000 ms after terminal commit; admission always reads the
current projection separately. Changed-body reuse returns `request_conflict`;
already-resolved, nonfinal, stale, expired and unavailable requests have explicit
refused outcomes. Refusals carry no normal projection. Receipts are reserved
before handle issuance: 32 outstanding per principal, maximum 256 per brain,
10000 retained receipts and 16777216 reserved bytes. The implementation reserves
262144 bytes per receipt, so the effective brain ceiling is 64 retained handles.
Capacity refuses new preparation without evicting live receipts or consuming the
verdict space prepaid by retained occurrences. Unknown/pruned handles can never
become fresh requests. Restart preserves prepared and terminal receipts; open
collection epochs still degrade under the existing restart rule. Retirement
precedes successful replay and returns `retired` for the owning identity even
after private request/decision detail is removed. Permanent lifecycle fences
remain; no request TTL recreates a retired session. Provider history is unchanged.

The ledger enforces the design's 8192-byte occurrence, 100000-row/67108864-byte
session and 1000000-row/536870912-byte brain ceilings, counting reserved verdict
and terminal slots. Durable pending ceilings are 256 rows/1048576 bytes per
session and 4096 rows/16777216 bytes per brain, shared across writers. Unbound
collection is capped at 1024 bindings/8388608 bytes, with 128 epochs per session.
Collection metadata and permanent retirement-fence capacity are reserved too.
Catalog and collection admission atomically include all outstanding durable row
and byte reservations in the same ceilings. Binding unbound collections also
atomically checks their combined pending count and serialized pending bytes.
Before accepting input, failure/capacity restrictions use preallocated durable
emergency cells. Outstanding terminal evidence uses its existing reserve.
Restart retains pending failure and unknown exposure; explicit internal recovery
requires stopped producers, settled connection-local writes and available
capacity. Only a committed recovery clears the shared local failure latch;
existing and new facades retain historical gaps and unresolved evidence. Ended
failure facts remain in epoch coverage but, after that recovery, no longer
represent an active outage preventing a new restricted turn on that session.
Detail pruning preserves IDs, counts and compact audit/reserved capacity;
unbound safety evidence has no eviction TTL. Revision exhaustion refuses before
wrap. These foundations supply the later verdict slice's projection without
publishing a mutation surface.

<a id="managed-reference-acquisition-additive-3613"></a>

**Managed reference acquisition audit (additive, #3613).** Version 1
`egress_connection` may carry `managedReference: true` for the host's fixed
GitHub acquisition wire. Worker headers cannot select this tag. Its TLS bytes
share the turn's existing byte counter, and its recipient retains ordinary
egress policy and restricted-recipient checks. These records never add the
destination to the session's contacted hosts, in memory or after reload.
Acquisition alone has delivered no source content to the model and records no
input occurrence; an immutable read needs its own independently bound evidence.
No repository trust capability or worker-facing authenticated relay is added.

<a id="shell-taint-behind-the-egress-proxy-breaking-3429"></a>

**Shell taint behind the egress proxy (breaking before 1.0, #3429).** On a
turn behind the turn egress proxy, `taint` is no longer recorded with
`source: "fetching_command"` or `"unclassified_command"`; the proxy's
`egress_connection` source covers shell network access there. A turn without
the proxy still records both. The payload shape and version are unchanged, and
stored events keep their recorded sources.

<a id="tainted-destinations-ask-additive-3430"></a>

**Tainted destinations ask (additive, #3430).** In a tainted interactive turn
behind the proxy, a connection to a host outside `taint.egress.allow` and the
session's contacted hosts now raises the existing tool-permission request
before it is refused: `toolName: "Network"`, `kind: "command"`, `input` of
`{ host, port, method, protocol, managedReference, target }` with `target` as
`host:port` (bracketed for IPv6), and a
`description` naming what tainted the session and what allowing does. No
new card kind or variant is added. An allowed connection records
`egress_connection` as any admitted one does; a declined one records
`egress_connection` with `reason: "taint_not_approved"` and the existing
`egress_denial` with `reason: "taint_allowlist"` and (additively since #5709,
version 1 unchanged) `taintReason: "taint_not_approved"`. On a turn with a permanent
recording gap no card is raised: the connection records `egress_connection`
with `reason: "recording_gap"` (#4351). A turn stopped while the card
is pending records the connection as `cancelled` with `turn_cancelled`, as any
connection its turn stops. Voice turns refuse without a request, as before,
with `reason: "taint_not_allowed"`.

When a Network card expires as `safety_changed` (#5685), the host does not
silently raise an unlinked replacement card; the waiting connection settles
promptly. A recording gap, recording unavailability, or authority withdrawal
settles as 403 `recording_gap`, 503 `egress_unavailable`, or 403
`safety_changed` respectively (with no `egress_denial` event). Otherwise (for
example, a current-revision click racing a new taint class), the connection
settles with 403 `network_approval_expired` (naming the cause and that a retry
can ask again) and records `network_approval_expired` on
`egress_connection.reason` and `egress_denial.taintReason`. Late replies to the
withdrawn ID retain their expired outcome. A turn deadline closes the transport
as `turn_cancelled` and retains “Turn timed out” on the expired card. A missing
outcome records `network_approval_unconfirmed`. An explicit owner denial still
records `taint_not_approved`. When `taintReason` is present, roadblock detail
formats it as `egress taint_allowlist (<taintReason>)`; stored records without
`taintReason` retain `egress taint_allowlist`.

A shell call's tool result names the Network cards it raised (additive,
0.46.0, #5710). When a Claude `Bash` or Pi `bash` call's result returns,
successful or not, the host appends one fixed note to it if Network cards were
delivered while that call ran: from its `PreToolUse` (Pi: its final dispatch
admission) to its result. When it was the only shell call running for that
whole window, the note names each card's host (canonicalised to lower-case
punycode, at most 64 characters, at most five entries and then `and N more`)
with its state at that moment: `still pending`, `withdrawn` or `answered`.
When another shell call overlapped it, including a second admission of the
same call id, the note only counts the cards raised.
Cards raised outside every shell call's window are never reported, and a call
the backend refused gets no note. The note is new text at the end of that one
result, with no ids, receipts or times, so identical card states give the same
bytes. It is host-authored, so it is not recorded as the tool's input, and
roadblock classification reads the command's output without it.

The `outward_action` kind's `action` gains `compute_run` and the `taint`
kind's `source` gains `compute_output` (both additive, #3108): a hosted
external compute run's approval decision, its target the instance id, and a
collected job's output. Version 1 is unchanged otherwise.

<a id="hosted-compute-abandonment"></a>

**Hosted compute abandonment.** Only an authenticated host owner can
`POST /api/compute/jobs/:id/abandon` (#3347). This includes a current owner
login and the operator admitted by Tailscale authentication. The host
refuses unauthenticated `none` mode, proxy users and delegated agents.
Use the host origin policy and
`application/json` with `{ reason: string, acceptLostRecord?: true }` and no
other field. The reason is trimmed, 1–500 characters, and the body at most
4096 bytes. The host supplies the original job identity.
Under the job lock it records the owner's decision in governance as
`compute_abandon` v1, actor `user`, payload `{ jobId, principalId, reason }`,
plus `lostRecord: true` when the owner accepted a lost record.
Credential-shaped text in the reason is redacted. Before accepting the
outcome or releasing a sandbox, the host verifies the persisted actor,
job, owner and redacted reason. A missing or changed decision aborts the
write and leaves the job uncertain. This is a host decision
outside any session or turn. Activity reports the subsequent outcome.

A job whose own record is permanently gone needs a separate decision. It
qualifies once `computeRecovery` has reported it and the host confirms that
the job file does not exist. The request must then carry
`acceptLostRecord: true`. The host records that decision, calls no provider
and claims no release: the run ends `error` with cleanup `unknown` and unknown
cost, and the reserved amount keeps counting. A sandbox that still runs is the
owner's to check with the provider. A price or outcome that committed before
the loss stands. Unfinished local writes retry, including after a restart,
under the same decision. If the record returns first, the host withdraws the
decision and the record decides again. The flag changes nothing for a job
whose record exists.

If only the host's own row is missing, the owner can still accept an uncertain
outcome from the job's record. The host has no admission to call the provider
under, so `brain compute reconcile` on the same state directory releases a
known sandbox. The host then settles by itself.

Refusals are `{ error }`. A job the host does not know is 404
`COMPUTE_JOB_UNKNOWN`. The rest are 409 unless noted:
`COMPUTE_JOB_RECORD_LOST` for a lost record without the flag,
`COMPUTE_JOB_RECORD_UNUSABLE` for a record that is damaged or does not match
its admission, `COMPUTE_JOB_CONFLICT` for a job that is not waiting for this
decision, and 503 `COMPUTE_ABANDON_UNAVAILABLE` when the host cannot act.

A 200 response is `{ jobId, state, cleanup, settled }`. State and cleanup are
the [compute job](cli.md#external-compute-additive-0450-3107) state and cleanup
state. Only an uncertain job can be abandoned. The host still releases a
known sandbox and retries unfinished cleanup. A known sandbox requires
a recorded release or confirmed retention. Missing or contradictory cleanup
keeps the reservation and Activity run open, including on replay. The host
rechecks the evidence after repair. The ledger records unknown
actual cost and preserves any reserved amount for budgeting. The host reports
`settled: true` only after cleanup, a matching budget settlement, Activity
closure and the host's own settlement record have committed. A missing
reservation, a changed reserved amount (including zero in place of unknown)
or a conflicting price cannot prove settlement. The host retries
incomplete writes, including after restart. No further owner decision is needed.
The admission records the charge once for the original turn, session and UTC
day. A missing, reduced or moved reservation cannot free that allowance.
Settlement verifies the original admission time and the UTC day it determines.
Only a verified complete price replaces the admitted amount. Hosted
abandonment always keeps the price unknown, including when an older CLI
reconciles the shared pool and publishes a provider reading. A provider
price supplied by an older core peer before the result arrives is subject to
the same rule. When an earlier peer omits the reservation on an unknown
price, the host verifies the retry against the charge recorded at admission,
including a null reservation. Hosted run, status, cancel and collect results keep
`settled: false` until the host commits its own settlement. If the optional
core package cannot load during recovery, the host keeps the job open and
retries cleanup when core becomes available. A missing or unreadable job
record keeps the hosted job open. If the admission configuration is damaged,
the host can end a run at unknown cost only when the current record confirms
the same unfinished job and state with no uncertainty, decision, release or
settlement underway. An uncertain command or allocation stays open for
reconciliation or an authenticated owner decision after repair.
A stale observation cannot hide an outstanding release.
After waiting for the job lock, hosted operations verify the current
record before acting. A failed read cannot authorize a provider action
from an earlier snapshot.

Abandonment ends the Activity run and its rollup with `error`. A retry
checks the retained reason, cleanup, stuck flag, cost coverage and price
against the terminal job. A verified provider charge appears only as a direct
cost. Compute has no inference billing mode or pricing estimate. Its rollup
keeps `effectiveCostUsd` null, including after a sweep or pruning. Both
costs remain null for abandonment. The host checks these facts on replay
and when committing settlement. Conflicting history stays intact and keeps the
job open. If a stale writer sweep already closed the run as `interrupted`,
that historical outcome stands. While detail is retained, Activity appends
a `compute_settlement` event with
`{ outcome: "error", state: "abandoned", cleanup, actualUsd: null }`
in the same transaction as the host's settlement record. The host verifies
that exactly one complete, matching event is stored. After detail pruning
the interrupted rollup stands alone. The interruption itself stays unpriced,
even when the later event reports a known price for another kind of job.
The host never recreates pruned detail. The hard retention ceiling can mark
a pruned success or cancellation with `digest coverage gap`. That marker
preserves the job outcome and allows the pending host write to finish.

The usual authentication, origin and body guards apply (401, 403, 413, 415).
The route answers `{ error }` with 400 `INVALID_COMPUTE_ABANDON` for invalid
input, 404 `COMPUTE_JOB_UNKNOWN` for an unknown or foreign job, 409
`COMPUTE_JOB_CONFLICT` for a busy or ineligible job and 503
`COMPUTE_ABANDON_UNAVAILABLE` when the service or recording is unavailable.
The latter includes a job whose own credential name would reach a worker.
Another binding's forwarded name does not block the decision.
After an interruption check Activity before retrying. No agent tool can
perform this operation.

Authenticated `GET /api/status` gains `runtime.compute` (additive, #3108):
`{ enabled, reason, core, stateDir, stateMasked, bindings, instances,
openJobs }`. `reason` says why hosted compute refuses every run, or is `null`.
`core` is `present`, `missing` or `unknown`. `missing` covers every unusable
core. `reason` then names the required entry and range, the failed check and
any installed version. Each binding is `{ provider,
package, remoteExpiry, defaultKeyEnv, credentials }`, with each credential `{
name, implicit, present, leakedToWorkers }` (names only, never a value).
`instances` is the last configuration a turn read, each `{ id, provider,
builtin, credential, bound, present, refusal }`, or `null` before any read.
Later calls and job visits retry a missing built-in package. When it loads,
readiness reflects the recovered default credential name. Only a listed
provider can use that default, subject to the same worker isolation checks.
No vendor is called to produce readiness.

The host owner also receives `computeRecovery` on `GET /api/status` (#3347).
It contains `{ unresolvedJobs, firstCause }` for open jobs and orphaned
reservations that entered slow reconciliation after repeated failures.
A reservation left without a host record at boot uses its job ID. The
host remembers unfinished jobs separately until host settlement commits.
Losing the original binding keeps that job in recovery even after the
budget has settled. Restoring it lets a later visit finish Activity and
host settlement without a restart. Restoring it is not needed once the job's
own record proves the end: a terminal state, a verified release or retention,
a completed reservation settlement, and the turn, conversation and amount of
the admission charge. The host then settles by itself from that record, at its
price, without a provider call. `brain compute reconcile` can bring a record to
that point. A damaged admission recovers the same way. Only a reservation with no unfinished
job, job file or Activity evidence can settle locally at unknown cost.
A failed ledger write uses the `budget` site. If Activity
still records the run or the host cannot establish that the job file is
absent, the reservation stays active. The host reports the failed `visit`
and makes no provider call without the binding. Restoring that binding
lets normal reconciliation resume. The reservation keeps counting against
its original limits and retries automatically. It does not add a hosted job
to `runtime.compute.openJobs`.
With nothing in slow reconciliation the count is zero and `firstCause` is
null. Otherwise the earliest recorded cause
is `{ jobId, at, site, errorClass, errorCode, message }`. The timestamp is epoch
milliseconds. The site identifies the failed step. It is `budget`, `activity`, `host`,
`publication` (saving the job after ledger commit), `observation` (saving the
state seen by the host) or `visit` for other failed visits. A blocked
provider or an unconfirmed failed release counts as a failed visit even
when the host can read the job. A running command or an uncertain outcome
awaiting a decision alone does not. The message names the failed operation.
`errorClass` and `errorCode` say what kind of failure it was, each from a fixed
set. The class is the caught error's, such as `SQLiteError`, `Error` or
`ComputeVerificationError` for a write whose stored result was missing or
different, or one of the host's own findings: `AdmissionMissing`,
`AdmissionUnreadable`, `CleanupUnverified`, `CoreUnavailable`,
`JobRecordMissing`, `JobRefused`, `ProviderBlocked` or `ReleaseFailed`. The
code is a system or primary SQLite code such as `EACCES` or `SQLITE_BUSY`, or
null. A class outside the set, or a cause recorded before the host kept it, is
`unknown`. New values can be added. The recovery event and stuck span use the same message. The host excludes
raw exception text from these diagnostics, logs and ledger failure receipts.
The field is absent if the
owner check or diagnostic read fails.

A `running` or `uncertain` job leaves the count when a later visit reaches
it. The visit must hold the job's lock and read its credential. For a
running job the provider must also report the command running. For a lost
allocation the provider must answer the search for it. A visit that proves
none of this is neither a success nor a failure. It keeps the cause and
the slow retries. Recovery clears the cause and the open run's stuck flag
in one transaction, or neither. An `uncertain` job's run stays stuck with
its own reason until the uncertainty ends. Repeated failures after recovery
record a new cause and a new event, and `firstCause` never returns a
resolved one. The host keeps resolved causes in its database. A `releasing`
or ended job leaves the count when its host settlement commits. An orphan
leaves when its ledger settlement commits. This also applies after a restart. The read does not depend on
Activity detail retention.

The kinds and each kind's payload are versioned separately. A payload change
that is not purely additive bumps that kind's `schemaVersion`, and stored
events keep the version they were written with, so a new version or a new
kind is an additive change. Clients must ignore unknown kinds and unknown
payload fields. A kind no release emits yet may still change its version 1
payload before its emitter ships.

The server emits `roadblock` from #1671 on, so its version 1 payload is now
extended additively by #2034 with remedy `abandoned`; existing values and stored
version-1 evidence retain their meaning and are never rewritten. Unresolved
waste now stops at the first success starting strictly after the last failure
was known, without inventing semantic resolution. A single such failure with
no retry is abandoned; repeated unresolved failures remain capability.
The report's optional `remedy` filter matches `query_activity`: `actionable`
(default, excludes abandoned before aggregation), `all`, or one of `guidance`,
`capability`, `abandoned`. Counts add `abandoned`. This is an approved breaking meaning/default change before 1.0, shipped in a
minor under the recorded #2034 maintainer ruling. Its `signature` is a grouping key whose format the HTTP specification
defines, so readers such as a roadblock report can group episodes across
sessions by comparing signatures for equality.

The events are host operational state in the server's own database. They are
never written to `brain.db` or the brain, never authoritative for anything,
and never shown to the user. They survive the Activity span-detail prune and
are deleted with their session.

<a id="worker-resource-limits-additive-1660"></a>

### Worker resource limits (additive, #1660)

`WorkerHostStatus` gains `limits: { enforced, absent }`
(`WorkerLimitsStatus` in `@schlessera/brain-ui-sdk/protocol`), re-read with
every probe. Each `enforced` entry is `{ limit, source, value }`; each
`absent` entry is `{ limit, source, reason }`. `limit` is one of `processes`,
`data`, `file_size`, `open_files` (`source: "rlimit"`, per process) or
`memory`, `pids`, `cpu` (`source: "cgroup"`, for the whole worker). `value` is
bytes for `data`, `file_size` and `memory`, CPUs for `cpu`, and a count
otherwise. `reason` says why a limit is not enforced: no delegated cgroup, no
`prlimit`, no `nsdelegate` on the cgroup2 mount, uid 0 for `processes`, a
malformed `BRAIN_UI_WORKER_LIMITS`, or the host turned it off.
It appears on `GET /api/status` as `runtime.workerHost.limits` and in the
answer of `POST /api/status/worker-host`. Clients must tolerate it being
absent and must not assume the list of limit names is closed.

<a id="governed-availability-additive-1648"></a>

### Governed availability and host execution (additive, #1648)

`WorkerHostStatus` gains `governed`, typed as `GovernedStatus` in
`@schlessera/brain-ui-sdk/protocol`: whether the `governed` worker profile can
run on this server, and where the server evaluates the brain's own code.

- `{ available: true, hostExecution: "worker" }`: governed can run, so every
  evaluation of the brain's config and its imports, every server-spawned
  `brain` command, every cron job and every git invocation against the brain
  runs in a maintenance worker, never in a host process.
- `{ available: false, reason, detail, hostExecution }`: governed cannot run,
  and interactive and voice turns run under `strict` except when private-state
  verification is incomplete, which refuses turn admission as described below.
  `reason` is
  `server_cwd_in_brain` (the server was started inside the brain, so Bun
  already loaded the brain's `bunfig.toml` and `.env` into it),
  `database_in_brain`, `worker_host_unavailable` (with the probe's
  requirement as `detail`), or `local_mode` (#3136: the server was started in
  local development mode, which has no worker boundary). `hostExecution` stays `"worker"` once a governed
  turn has ever run on this brain or a real probe has proven the worker
  boundary in this process; otherwise it is `"host"`.

Boot records it, and `POST /api/status/worker-host` re-records it in its
answer. Each change is logged once: a warning, except for
`worker_host_unavailable`, which the worker host entry already warns about.
Clients must tolerate it being absent.

### Local development mode (additive, #3136)

`BRAIN_UI_MODE=local` starts the interface without managed native storage
([guide](../local-development.md)). The default, `hosted`, and its refusal to
start without a native manager are unchanged, and nothing selects local mode by
itself. In local mode every route keeps its shape. A route that needs something
the server does not have answers 503 with a `CapabilityRefusal`, before it reads
a body or has an effect:

| Refused | When | `capabilityId`, `reason` |
| --- | --- | --- |
| Queue, share, schedule changes and the internal Queue poke | Always | `unattended`, `disabled_in_local_mode` |
| Undo, code restoration, attachment removal, Keep in brain, and policy edits, all of which need the turn journal | Always | `undo`, `snapshot_unavailable` |
| Every route that is not known to work on data alone | Repository not trusted | `repository_code`, `pre_trust` |
| `POST /api/google/endpoints/check`, `POST /api/google/training-confirmations/confirm`, `GET /api/sessions/:id/google/gmail/messages/:message/body`, and `GET /api/apify` and `POST /api/apify/actors/revoke`, which act in an account as the repository's policy directs | Repository not trusted | `repository_code`, `pre_trust` |
| Every route the two rows above name | Brain directory replaced since the server started | `repository_code`, `identity_changed` |

A refused read never answers as an empty success. Accounts, settings, status,
recorded sessions, activity and file reads need no trust, except the reads the
table names. Over the WebSocket a
refused message gets the refused form of the answer its sender waits for, or else
`error` with code `CAPABILITY_UNAVAILABLE`, the reason's `message` and the
message's `requestId` and `sessionId` when it has them
([wire contract](wire.md#capability-refusal-additive-0470-3136)).

In a trusted repository (#3137), `agent_turns` and `voice_tasks` are `available`
in the [capability report](#capability-report-additive-3135). `worker_isolation`,
`network_control` and `credential_separation` follow the live worker check: they
are `unavailable` when this machine cannot isolate an agent.

<a id="internal-queue-poke-additive"></a>

### Internal Queue poke (additive)

The supported `POST /api/internal/inbox/poke` operation uses an independent
boot-minted bearer token and the actual loopback socket, before general API
authentication in every auth mode. Forwarding headers never authorize it.
Its runtime-file configuration, rotation, exact success/error shapes and
bounded stopped-interval recovery are specified in [inbox-runtime.md](../inbox-runtime.md).
The generated host consumes this operation; its `/internal` path does not
exclude it from HTTP compatibility. The shipped app wiring performs recovery
and heartbeat work with no production dispatcher. An unavailable or closed
runtime never grants access to ordinary APIs or enables autonomous execution.

### File previews and raw downloads (additive, #5855 and #5856)

The supported [file content route](../http-api.md#file-content) returns binary
metadata at any size and previews up to 25 MiB of text. Raw GET and HEAD have
no file-size limit. Raw GET can serve single byte ranges, including media
seeks past the preview limit. A raw request with `download=1` sets attachment
disposition with the requested filename. Oversized JSON text responses
include the file size and modification time. Each transfer uses bounded
server memory.

A composer original's path (`.brain-ui/attachments/<fileId>/<name>`) reads on
the file routes only to whom `GET /api/attachments/:fileId` reads it (#5948),
by its spelling and by where links lead; anyone else, and every caller asking
for the area or an original's directory, gets a missing file's answer. See
[the file content route](../http-api.md#file-content).

<a id="interactive-html-preview-additive-1084"></a>

### Interactive HTML preview (additive, #1084)

`GET /api/files/html?path=…` is an internal UI transport for the file
viewer's script-running preview and its "Open in new tab" link. Its raw path
is not an independent API. Its isolation is a security property that a
consumer and a reviewer may rely on: it serves `.html`/`.htm` files under the
raw route's path and auth rules, a 25 MiB preview limit, and a CSP `sandbox allow-scripts`
directive (an opaque origin), `connect-src 'none'`, `form-action 'none'` and
`frame-ancestors 'self'`. It is the only response sent with
`X-Frame-Options: SAMEORIGIN`; every other response keeps `DENY`. The
[HTTP specification](../http-api.md#interactive-html-preview-additive-1084) has
the full header set and the residual risks accepted in #1084. Removing a
sandbox restriction or widening a source list is a reviewed change, and the
real-Chrome test fails on it. `GET /api/files/content?raw=1` and its CSP are
unchanged. The SDK's default service-worker policy never answers an `/api`
navigation from the app shell.

For HTML, the JSON content response adds `FileContentResponse.htmlSha256?: string`
(#6256), the lowercase SHA-256 hex digest of the original bytes. Files uses
it to pin preview requests and publication to the same file version.
[Public HTML links](../http-api.md#public-html-links) use an opt-in, separate
handler for the public copy and retain the same script and network isolation.
The host owner manages links through internal Files routes. A recipient can
read only the selected snapshot, including after the original changes, until
the owner revokes the link. A detected checksum mismatch stops delivery and
the owner's list reports the failure time in place of the public URL.
The owner's capability request distinguishes an invalid configured origin
or a temporary database from an unconfigured host without disclosing
configuration values.
If the private and public hostnames coincide, the owner can still list
and revoke copies. The app withholds URLs and refuses new publications.

<a id="account-partition-key-additive-1014"></a>

### Account partition key (additive, #1014)

```
GET /api/vpn-check → 200 { vpn: true, accountKey?: string }
```

The authenticated connectivity probe now also names the account the caller
is signed in as, for device-local partitions. `accountKey` is an opaque
22-character base64url digest. It is the same for every sign-in as the same
account on the same host and root, and differs between hosts (each UI
database has its own random seed) and between brain roots. It is a partition
name, not a credential: holding it grants nothing on the host. A client must
not parse it, and must not use `server_hello.principalKey` in its place,
because that one changes at every sign-in.

The same-origin client can opt in to a login comparison on
authenticated GETs of `/api/vpn-check` and `/api/sessions` with
`X-Brain-Startup: 1`. These responses carry `Cache-Control: private, no-store`
and `X-Brain-Principal`, the opaque login key from `server_hello`. It grants
no access. The client matches each pending read and socket against the probe
in the same root and authentication epoch. Only the probe's `accountKey`
can open the partition. Hosts without login evidence on the probe keep
ordinary startup. After a probe establishes a login, the session list checks
it again for each refresh, each check of whether kept chats still exist, and
each retained page with `X-Brain-Login: 1`. That
opt-in applies to `/api/sessions` only. It adds the same `X-Brain-Principal`
but keeps the list's `private, no-cache` revalidation, and the weak validator
then covers the login too, so a 304 never confirms a list stored for another
login. The check applies to every such read, including a refresh queued
behind an earlier read. An answer that names another login, or a complete
answer that names none, locks that login. A 2xx answer whose body cannot be
read as that route's JSON, and which names no other login, neither locks the
login nor confirms it: the client keeps its last state and asks again. A probe
that fails or is refused with 403 names no other account, so it does not end
the login either. List reads and socket frames continue and still prove it. The
response bodies are unchanged.

| Auth mode | Who gets a key | Same key across sign-out and sign-in |
| --- | --- | --- |
| `password`, with a password or a passkey | every owner login, one key | yes: every owner login is the one owner |
| `tailscale` | every admitted client, the owner's key | yes: the mode has no sign-in |
| `proxy` | each upstream user, its own key | yes, per upstream user |
| `none` | every client, the owner's key | yes: the mode has no sign-in |
| any mode, an agent principal | nobody: the field is absent | — |

A refused probe (401, 403) carries no key. A host older than this field
sends none, and the client then keeps nothing in an account partition.

`@schlessera/brain-ui-react` uses the key to keep the composer's work
context (drafts, images, voice review text, selection, focus and transcript
position) in IndexedDB, in a partition it opens only while it holds the same
key. That storage layout is client behaviour, not wire contract. It is a
boundary inside the client, not encryption, and not protection against
someone with access to the device.

<a id="corpus-stats-history-get-apibrainstatshistory-additive-in-0400"></a>

### Corpus stats history (`GET /api/brain/stats/history`, additive in 0.40.0)

Passes `brain stats --history --json` through untouched, behind the auth
guard with the other `/api/brain/*` routes; the shape is under "Stats
history" above. A brain CLI older than 0.40.0 rejects the flag, and the route
answers `500` with `{ error }`. A consumer treats that, and a 404 from an
older server, as no history.

<a id="index-reads-wait-for-applications-2835"></a>

### Index reads wait for applications (0.44.0, #2835)

Hosted applications index their Markdown after they return (see the
[application contract](mcp.md)). `GET /api/brain/search`, `/api/brain/list`,
`/api/brain/stats`, `/api/brain/stats/history`, `/api/brain/briefing` and every
`/api/graph/*` route first wait for the index update covering every
application committed before the request. When that update fails, the route
answers `503` with `{ error, code: "index_stale" }` instead of a stale result;
the error names the committed paths and the index failure, and a retry tries
the update again. Shapes are otherwise unchanged; the status and code are additive.

### Batched startup reads

[`GET /api/bootstrap` and the detail options](../http-api.md#startup-and-bounded-details)
preserve each route's authorization, filters and request effects. Bootstrap
is always private and uncached. Only an explicit digest read records a visit.
The default draft and run list envelopes remain unchanged. `include=body`
on drafts and `include=spans` on runs add whole matching records up to ten
attempts and 256 KiB per detail array, naming omissions separately. A draft
list is still host-wide for authorized logins. A run's lifecycle still has
its own audience and sequence floor.

### Activity reads reach the run's account (#5933)

The `/api/activity/*` routes sit behind the auth guard, and each run reaches
only its account, by the rule the Activity stream follows
([Activity stream](wire.md#activity-stream-rev-3-additive)): a principal in
the account of the run's principal, and for host material (a run no record
attributes to a principal, or a system principal's) the host's owner only. A
run's root span or rollup that names nobody leaves the run to the principal
its turn was accepted for. No response changes shape.

The host's owner is the principal the host's owner rule admits, the rule the
Google tools use (`googlePrincipalKind`,
`packages/ui-server/src/google/authority.ts`;
[no Google owner under proxy auth](#no-google-owner-under-proxy-auth)), and
only while that principal is neither revoked nor expired:

| Auth mode | The host's owner |
| --- | --- |
| `password` | An owner login. |
| `none` | The operator: the one ambient principal every request is. |
| `tailscale` | Each tailnet device, each its own ambient principal. |
| `proxy` | No upstream user: each is its own account. |

An owner login is the host's owner under every auth mode. A delegated agent
login and a system principal never are.

- `GET /api/activity/runs` lists, in `live`, `history` and `lifecycles`, only
  the runs and lifecycles the caller may read, chosen before `limit`, so
  another account's runs never crowd the caller's out of a page. Each row is
  placed by its own records: a lifecycle whose kind no record kept reaches
  its own principal only, and hides none of that principal's other rows. A
  listed run's `lifecycle` is omitted when that lifecycle is another
  account's, as on the run read.
- `GET /api/activity/runs/:runId` answers a run the caller may not read
  exactly as a run that never existed: `404 { error: "Unknown run" }`. A
  readable run's `lifecycle` is omitted when that lifecycle is another
  account's.
- `GET /api/activity/rollups` counts only the runs the caller may read, in
  every day, job and session group.
- `GET /api/activity/stats`, `GET /api/activity/inbox`,
  `POST /api/activity/inbox/ack-all`, `POST /api/activity/inbox/:id/ack` and
  `POST /api/activity/digest/generate` answer the host's owner only; any
  other principal gets `403 { error: "Owner access required" }`, as does a
  request whose owner rule cannot be read, which the host logs by its error
  class (since #5972). The stats
  read the whole session catalog and database, and the inbox is one
  acknowledgement per notification shared by every reader, so neither can be
  cut to one account.
- `GET /api/activity/digest` returns the stored digest, its `dismissedAt`, and
  records the app visit only for the host's owner; any other principal gets
  `digest: null` and `dismissedAt: 0`, and its own `actions`.
  `POST /api/activity/digest/dismiss` dismisses the stored digest only for
  the host's owner, and the caller's own `actions` for anyone. A request
  whose owner rule cannot be read gets the same 403 from both, records no
  visit and dismisses nothing (since #5972).
- `GET /api/activity/turn-timings/summary` answers the host's owner only
  (#5945); any other principal gets `403 { error: "Owner access required" }`,
  as does a request whose owner rule cannot be read, which the host logs by
  its error class.

<a id="runtime-stats-get-apiactivitystats-additive-in-0370"></a>

### Runtime stats (`GET /api/activity/stats`, additive in 0.37.0)

The runtime half of a stats surface. `GET /api/brain/stats` passes
`brain stats --json` through and stays the corpus channel; this route reports
what the **server's own** database holds — sessions, runs, tokens, cost — and
never reads brain.db. A consumer calls both and merges. It sits behind the
auth guard and answers the host's owner only
([#5933](#activity-reads-reach-the-runs-account-5933)). `?days=N` picks the
window (default 30, clamped to 1–90). The shape is `ActivityRuntimeStats` in
`@schlessera/brain-ui-sdk/protocol`; timestamps are ms epoch:

```
{
  generatedAt,
  lifetime: { scope: "lifetime", sessions, turns, costUsd,
              firstActivityAt | null, lastActivityAt | null, elapsedDays,
              averages: { costUsdPerSession, turnsPerSession,
                          costUsdPerDay, costUsdPerMonth } },
  window:   { scope: "window", days, since, until,
              recordedSince | null, coveredDays,
              detailRetention: { days, cutoffAt, insideWindow },
              detailPrunedRuns,
              runs, failures, costUsd, effectiveCostUsd,
              unpricedRuns, unpricedListCostRuns,
              inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens,
              averages: { runsPerDay, costUsdPerDay, costUsdPerMonth,
                          effectiveCostUsdPerDay, effectiveCostUsdPerMonth } },
  database: { sizeBytes }
}
```

Rules a consumer may rely on:

- **Every figure is labelled with what it covers.** `lifetime` is read from
  the never-pruned session catalog; `window` from the run rollups, over
  exactly `[since, until]` — a closed interval whose upper end is enforced, so
  a run dated after `until` (a clock corrected backwards leaves such rows) is
  not summed. The two do not agree and are not meant to: the catalog predates
  the activity record, and the two count different things.
- **The window says how much of itself it can vouch for.** Rollup rows
  outlive detail pruning, so the sums are complete back to `recordedSince`
  (the oldest run in the record at or before `until`) — and no further;
  `coveredDays` is the span the per-day averages divide by.
  `detailRetention.cutoffAt` is where drill-in detail stops, `insideWindow`
  says whether that boundary falls inside the window, and `detailPrunedRuns`
  counts the runs in it that are already rollup-only. Say "detail older than
  N days is pruned"; do not present a window as a total.
- **Unknown never reads as $0, on EITHER cost axis.** Each cost sum is a sum
  of known values, and each carries **its own** excluded count, because the
  two columns are independently nullable: `costUsd` (list price) excludes
  `unpricedListCostRuns`, `effectiveCostUsd` excludes `unpricedRuns`. A
  subscription-billed run with no backend-reported cost is in the first
  counter and not the second — its effective cost is a known $0 while its
  list price is unknown. Render both the same way: "≥ $X · N unpriced" when
  the counter is nonzero, and wholly unknown when it equals `runs` — never as
  the `0` that a sum of no known values carries.
- **An average is `null` rather than a fabricated rate.** Every average is
  `null` when its denominator is zero, `costUsdPerDay`/`PerMonth` are `null`
  whenever `unpricedListCostRuns > 0`, and `effectiveCostUsdPerDay`/`PerMonth`
  whenever `unpricedRuns > 0` — a rate over a partial sum would hide the hole
  the sum shows. `lifetime.elapsedDays` is `0`, and its per-day and per-month
  figures `null`, when the catalog is empty *or* its oldest session is dated
  after `generatedAt`; the lifetime totals still include such a session, since
  it happened.
- **The route does no rounding or formatting**, while
  `GET /api/activity/rollups` rounds each completed day/job/session sum on
  both cost axes to 4 decimal places, only at the response boundary; stored
  costs retain their original precision. Over the same window the two therefore
  report `0.299997` and `0.3` for one quantity. Round at render time, identically for both, rather than treating
  either as pre-formatted. This channel stays raw on purpose: rounding a sum
  to 4 dp turns a real sub-$0.0001 cost into a `0` that reads as free.
- **`lifetime.costUsd` is a floor, and cannot be better than one.** The
  session catalog folds an unreported cost into `0` at write time, so no
  unpriced counter is recoverable at read time; `window` is the channel that
  separates unknown from zero. `lifetime.turns` has the same shape.
- `database.sizeBytes` is the logical size of the server database (pages ×
  page size, the WAL sidecar aside). It is a rebuild-cost figure for a
  disposable store, not a claim that the file holds authoritative state.

### Scratch overage events (additive, #1656)

`GET /api/governance/events` also accepts and returns kind `scratch_overage`,
version 1, with `{bytes, pinnedFiles, pinnedBytes, overageBytes}`. Periodic scratch
pruning records it with actor `server`, null session/turn/model/profile, and the
existing unbound-event retention. A failed event write falls back to the overage
log; pinned files remain protected. The closed kind/payload specification is in
[the HTTP reference](../http-api.md#governance-events-additive-1651).

## Governed profile status (additive, 0.42.0, #1649)

`runtime.workerHost.governed` adds optional `profile` (`governed` or `strict`),
`protectedPaths` (objects with `path`, `mode` and `reason`), `profileFallback`,
`identity` (`shared_uid`) and `configurationView` (`live` or `startup`). A mode
is `read_only`, `mask_file`, `mask_directory` or `absent`. These describe the
current ordinary-turn default; each turn resolves its protections again.
The existing availability and host-execution fields keep their meaning.

`runtime.workerHost.governed.egress` (additive, 0.44.0, #1665) is
`{ active, detail }`: whether governed and strict turns run on their own turn
egress proxy. The server boots only on managed native storage (#1793), so it is
`active: true` on every running server, and `detail` says which turns are
routed. The field is not removed: `active: false` remains for a brain that is
not on managed native storage, where `detail` says that every governed and
strict turn is refused rather than run without the proxy (#3314).

### Checkout capture containment (additive, #4486)

`TurnJournal.restrictedCheckouts(turnId)` returns checkout paths with recorded
capture failures for that turn, including before a new session is bound. Only
a checkout-local refusal with a durable cause and an enforceable mask admits
the remaining turn. The host masks that checkout before worker
launch and retains its cause in journal detail `missing` entries. Shared
capacity, object-store, maintenance-input, checkpoint and retained-pack failures
refuse admission with their original cause. A completed turn with a checkout
capture gap remains partial. Non-repository `.git` entries stay under ordinary
file observation.

### Operational-state layout refusal (additive, #1649)

The host boundary status reason adds `private_state_in_brain` alongside
`database_in_brain`, with the same migration detail the boot refusal uses.
Every hosted profile refuses boot as `OperationalStateInBrainError` when
`DB_PATH` or private poke-token state resolves inside the brain. The error
carries the unavailable diagnostic as `status`; no HTTP listener is created.
The hosting guide documents migration and the retained directory masks.

The additive `private_state_unverified` reason means the operational-state alias
check could not finish within three complete attempts per path (for example,
concurrent journal quarantine renames or an I/O error). Its detail begins with
`OperationalStateAliasVerificationUnavailable` and retains the underlying cause.
At boot, the host refuses before opening operational state or evaluating brain
code, through the same path as a confirmed exposure. The thrown error is named
`OperationalStateAliasVerificationUnavailable`, retains the original scan error
in `cause`, and carries the unavailable diagnostic as `status`; no HTTP listener
is created. A confirmed exposure on any configured path takes precedence over an
incomplete scan on another path and refuses as `OperationalStateInBrainError`.
After boot, status and turn admission retry the check. An incomplete check
refuses that governed or strict turn with `PRIVATE_STATE_UNVERIFIED` and failure
class `private_state_unverified`; status advertises no strict fallback. The next
check recovers automatically once verification succeeds. Direct host reads and
native checkpoint operations retain their existing checks.
The additive `private_state_exposed` reason (#4301) means a launched worker's
own mount table made host private state reachable: a state root, a directory
above one or part of one is live at a name the launch's UID can open. The host
reads that table while the sandbox's start gate is closed, so the payload never
runs; the launch function throws a typed refusal with that reason. Agent
workers and asynchronous maintenance and transport launches are qualified;
synchronous maintenance (`runMaintenanceWorkerSync`) is not: it runs the
brain's registered alias walk itself before it spawns, and refuses with the
walk's own typed reason. Within one loaded SDK, a warm admission walks each registered layout once;
a retried, repeated or refreshed launch walks again (the admission's first
synchronous launch redeems a one-shot receipt the admission's passing walk
left on its startup view, for the same brain and layouts only) (its qualification is
tracked separately). A qualification refuses
only that launch, and the turn whose admission probe it was, for governed and
strict alike; status advertises no strict fallback for it. Nothing is stored:
the next launch is qualified again, so removing or masking the alias clears it
with no restart. Owner-only state that the sandbox's UIDs do not own is reported,
not refused. An exposure never refuses boot.
The authenticated `governed` status carries an optional `stateBoundary` object
(#4301): `{ mode: "boundary" | "walk", reason?, checkedAt, lastRefusal?: { at,
reason, path? }, ownershipOnly?: string[] }`. `mode: "boundary"` means turn
admission qualified each declared state root on a supported filesystem or
sibling Btrfs subvolume distinct from the verified native brain subvolume,
without mount aliases under either root, and reuses that proof after one
passing full walk while the root identities, mount topology and state paths
keep the same fingerprint (still checking symlink and lexical containment on
every admission). `mode: "walk"` means turn admission runs the full alias walk,
with `reason` naming why boundary proof was unavailable (`unsupported_platform`,
`brain_boundary`, `shared_volume`, `unsupported_filesystem`, `mount_alias`,
`state_paths_changed`, `identity_read_failed`); `checkedAt` is the last
admission check in epoch milliseconds, or `null` before the first. When
admission runs in `mode: "boundary"` without walking, no admission walk receipt
is minted, so synchronous maintenance launches still run the full walk before
spawning.
`lastRefusal` is the last launch this process refused for private state, with
the live name in `path`; `ownershipOnly` lists live names reported but
released because the sandbox's UIDs cannot open them. Both are diagnostics read
by nothing but status. The optional authenticated status field
`runtime.privateStateLastExposure` retains the last refused launch across
restart: `{ at, reason: "private_state_exposed", setting, path, row, scope:
"launch" }`, where `path` is the live name and `row` the mount row. It is
written off the launch path; a failed write never changes a launch.
`runtime.operationalStateLastFailure` keeps its type and meaning: an exposure is
never written to it. The optional authenticated status field
`runtime.unqualifiedLaunches` counts launches that ran without launch
qualification: masked launches whose brain has no private-state layout
registered in this process (a backend or library used on its own), and every
synchronous maintenance launch whose brain has a layout or that masks
(`site: "synchronous-maintenance"`), which walks instead: `{ count, last?: { at, site: "agent" | "maintenance" | "transport" |
"synchronous-maintenance", brain } }`. It is absent while there are none. The
host's diagnostic log gets a WARN line naming the launch site and brain the
first time each site and brain is seen in a process; with no host log, one JSON
line goes to stderr instead. A skip is never silent.
The authenticated status field `runtime.operationalStateLastFailure` retains
the last incomplete check across recovery and restart: `{ at,
errorClass: "OperationalStateAliasVerificationUnavailable", callSite:
"operationalStateRefusal", scope: "governed", detail }`. It is a diagnostic,
not a cached availability verdict.



<a id="session-worker-profile-additive-1663"></a>

## Session worker profile (additive, #1663)

Authenticated hosts advertising `capabilities.sessionProfiles` support
`GET` and `PUT /api/sessions/:id/profile` for a catalogued chat, and
`GET` and `PUT /api/drafts/:id/profile` for the existing unbound composer
identity. The draft route keeps only a preference; it creates no session,
reservation or dummy text. A PUT body is `{ preference: "governed" | "strict" }`.
Requests and responses are not cached. JSON bodies are bounded to 4 KiB.

Successful responses carry `SessionWorkerProfile`: confirmed `preference`,
current lower-bound `policyProfile`, nullable `policyHash`, `origin`
(`interactive` or `voice`), optional `actualProfile` of the latest admitted
worker, and `limits` (`{ name, value, onHit? }[]`). Draft responses additionally
carry `draftPreferenceStored`, true only after a successful durable save.
Unknown enforcement facts are explicitly `Unknown`; parsed future budgets
and scope caps are not represented as active enforcement. The actual worker
may be stricter than the preference because of policy or launcher fallback.

Unknown catalog sessions return 404; invalid values/identities return 400;
revoked/expired principals return 401. The store revalidates durable authority
inside each save transaction after reading the body. A governed save below a
strict policy, or any voice save, returns 409. Failed saves preserve the
confirmed preference. A change affects subsequent interactive admission,
never the authority already frozen for a running turn.

Draft preferences are principal-bound and capped by the existing host draft
count. At capacity the host refuses a new preference with 507 instead of
evicting a live confirmed choice. Expired-principal rows are removed on save;
a successful first-session binding consumes that draft preference into the
session catalog. Another principal or draft cannot borrow it.

## Policy review reads (additive, #1662)

The internal authenticated `GET /api/policy-proposals/:turnId/:requestId`
returns only the existing principal-owned `PolicyChangeReview`; an optional
`session` must match its bound session. Reads never approve, write or revive
execution. `GET /api/agent-policy` reads the admission policy cache and recorded
worker-limit facts, without an editor or another policy cache. Their shapes,
refusal states and recovery behavior are specified in the
[HTTP reference](../http-api.md#policy-proposal-receipts-additive-1662).
The governance event API additionally accepts/returns `policy_change` with
request id, exact base/proposed hashes, changed sections and updated outcome,
with actor `user`.


### Steering observations (additive, #1658)

Journal details may add `tainted: true` and an optional `taintSourceEventId` to a steering
change. New observations capture effective restriction, including unknown
coverage without an attributable source. An available ID names the current
unresolved event. Older rows retain their original attribution; replay never
derives it from later events or verdicts. A missing flag is not a claim that untrusted-input coverage
is complete. Policy changes remain class `policy`, with user attribution, and
are excluded from `steeringFiles`.

The governance event API accepts/returns `steering_change`, version 1, with
`path`, journal `sequence`, nullable `beforeHash`/`afterHash`, nullable
`taintSourceEventId`, `overlappingTurnIds` and optional `tainted: true`. New observations retain effective restriction even when unknown coverage has no attributable source; older rows and events are unchanged. Served to an account (additive, #5948), the event's and each journal change's `overlappingTurnIds` name only that account's turns, by the account rule over each turn's chat, and an optional `otherAccountOverlaps` counts the others (absent when there are none; a turn with no chat, or one whose chat cannot be read, is counted); the stored record is unchanged. It records an observation, not
an exclusive writer or per-write interception. Configuration inventory that
cannot identify a retained local input is named in journal `missing` with
`configuration_inputs_not_fully_identified`; raw-version availability remains
independent of that classification limitation.


### Observed shared-window conflicts (additive, #1659)

`TurnJournalChange.conflict` may contain `versions` and `latest`, each an
explicit retained `{ turnId, sequence, side: "after" }` observation reference.
The host marks a conflict only after two distinct after-version identities were
observed in a shared window. A single version with overlap remains shared
attribution, not a conflict or an exclusive writer claim. Raw versions
superseded between observations remain unrecoverable.

Existing user `/revert` POST and `createBrainApi.turnRevert` additionally accept
`keep_version` or `keep_both`, `path`, `version`, `expected`, and (for keep both)
`otherVersion`. All references must belong to that path's original retained
turn; `expected` names its reviewed latest observation. At application the
actual raw state must still match; later work is skipped. The durable operation
identity includes the selected references. Receipt `resolution` preserves them;
Check again never repeats an effect or revives authority.

Keep both creates the other regular-file version with exclusive creation beside
the selected file, using sync-style `-remote.md`, `-remote-2.md` naming (for other
suffixes, `-remote` follows the whole name). Existing names are never overwritten.
The generated sibling receives explicit journal coverage and index refresh.
Both effects remain user journal entries, with existing conflict-safe Undo.
Partial writes or unavailable storage remain partial/unknown, not an atomic
merge guarantee. Existing owner/ambient, voice, expired-detail, protected-path
and cross-session restrictions remain binding.

### Human-only Storage inventory (additive, #2010)

The six [Storage inventory operations](../http-api.md#storage-inventory) and
SDK `StorageStatus`, `StorageSnapshot`, `StoragePage`, `StorageFileEntry`,
`StorageReferenceEvidence`, `StorageTreePage`, `StorageTreeNode` and related types are additive contracts. They bind
authorization, configured-root scope, bounded output/lifetime, opaque cursors,
object/capacity deduplication and explicit partial/unknown semantics. This
transport foundation does not register a pane or authorize cleanup.

Storage pages distinguish `fileLogicalTotal` (logical bytes per matching regular-file
entry, including aliases) from `totals` (the deduplicated physical-object union).
Empty unavailable ownership views carry null bytes, not zero. Capacity `kind`
identifies `tmpfs` as memory-backed; `filesystem` does not promise exclusive disk
ownership and `unknown` cannot be drawn as healthy capacity.

Hierarchy pages separate per-subtree object-union `totals` from disjoint sibling
`area`, preserve alias names and unknown coverage, and bind cursors to the tree
operation and its search/order/ownership criteria. Projection uses retained scan
evidence only. Entry search/order is additive; absent options preserve ordering.

### Recoverable attachment removal (additive, #2012)

The six [attachment removal operations](../http-api.md#recoverable-attachment-removal-additive-2012)
and SDK `StorageRemoval*` review/capability/receipt types are additive contracts.
They bind current human-owner authority, exact versioned selections and durable
identities to charged retained originals. Unknown outcomes never authorize
replay. Undo is separately reviewed, cannot overwrite a replacement, and expires
with actual journal detail. Existing Markdown application semantics are unchanged.

### Storage maintenance pack headroom (additive, #4540)

On `GET /api/storage/maintenance` rows and on every SDK `StorageMaintenanceReceipt`
of the [maintenance operations](../http-api.md#storage-maintenance-additive-2011),
`headroom` gains `packingRequiredBytes: number | null`. `headroom.requiredBytes`
keeps its historical `null` on every kind; nothing in this contract makes it
non-null, and nothing is reserved.

`packingRequiredBytes` mirrors the CLI pack result's
[`headroom.packingRequiredBytes`](cli.md#storage-packing-additive-0440-2011) (#4287/#4288): core's conservative
preflight need for packing, in bytes, measured by core against the brain's
current Git objects. It is non-null only on a `pack-git` receipt whose own core
run reported a figure, which it carries unchanged. It is `null`, never `0`, for
`prune-scratch` and `cleanup-staging`, before core reports, when core reported no
headroom or a malformed one, and on a receipt recorded before this field existed.
A row's own `headroom` is the operation's static disclosure and always carries
`null`; the figure from the most recent run is on the row's `latest` receipt, so
before any run there is none. The figure describes that run, not a current
preflight. Each kind has its own `note`; only `pack-git`'s describes packs. A
`note` describes the kind, not the run: every receipt of another kind, including
one recorded before #4540, reads back with that kind's current note.

### Storage history and pressure guidance (additive, #2058)

The two [history/guidance operations](../http-api.md#storage-history-and-pressure-guidance)
and SDK `StorageHistoryResponse`, `StorageGuidanceResponse`, named observation,
pressure, rate and scenario types are version 1 additive contracts. They retain
current human-owner authorization, nullable unknown quantities, actual endpoint
and window times, independent causes, explicit stale/scope gaps and transport
uncertainty. Public types do not expose compact persistence tuples or host paths.
The next compatible server/SDK minor includes these endpoints; clients must
retain an unavailable state when an older host does not provide them. No core
CLI, MCP, frontmatter, config or content-index contract changes.

### Storage events timeline (additive, 0.45.0, #4541)

The [storage events operation](../http-api.md#storage-events-timeline),
`GET /api/storage/events?identity=&since=`, and SDK `StorageEventsResponse`,
`StorageEvent`, `StorageEventKind` and the four `Storage*Event` types are
version 1 additive contracts. They keep current human-owner authorization and
the per-principal boundary of maintenance receipts. Events carry the time of
the evidence, report or receipt that caused them; `seq` is the recording order
and the `since` continuation, so equal `at` values stay distinct. A maintenance
event matches its receipt by `receipt` and `phase`, never by time. Each kind is
bounded (256 pressure, 128 refusal, 64 scope, 512 maintenance) so the worst case
fits the 262,144-byte cap; a full kind, or one paused because more than 512
owner reports reached one history write, reports `paused` and keeps every earlier
event. Episodes, refusals and receipts open before recording began are omitted,
and no event closes one whose opening was not recorded. `StorageHistoryResponse`
and the other storage shapes are unchanged; a client keeps an unavailable state
when an older host returns 404.

### Activity host timing envelopes (additive)

`GET /api/activity/runs` adds `lifecycles: ActivityTurnLifecycle[]`, bounded by
its list limit and filtered by session when supplied. Backend live/history
summaries add optional `lifecycle`; existing list membership, filtering,
backend durations and costs remain unchanged. Envelope-only attempts are in
`lifecycles`, never disguised as backend runs. `GET /api/activity/runs/:runId`
adds optional `lifecycle` plus its `lifecycleSeq` high-water, also on its rollup, and resolves an envelope-only
turn with no spans/rollup and `detailPruned: false`. Historical records omit
it. The agent Activity query returns the same envelope on run/recent reads.
See [host turn lifecycle](wire.md#host-turn-lifecycle-additive) for timestamp,
terminal, missing-phase and historical semantics. No inference aggregation
includes envelope records.

What `GET /api/activity/runs/:runId` answers for a run the caller may read
depends on the records the host still holds
([retention](../configuration.md#activity-chat-ui-observability)). A `compute:`
run also needs `activityCompute=1`.

- Spans: the retained detail, with `detailPruned: false`.
- No spans, but a rollup: `200` with `detailPruned: true` and the `rollup`.
  Pruned detail is not a missing run.
- No spans and no rollup, but a lifecycle: the envelope-only answer above.
- None of the three: `404 { error: "Unknown run" }`, as for a run that never
  existed. A run of maintenance receipts that belong to no turn, such as
  `native-stage:<stage>`, has neither a rollup nor a lifecycle, so its id
  answers this once retention removes its receipts (#5924).

### Prompt-cache diagnostics (additive, #2050)

With `include=payloads`, `GET /api/activity/runs/:runId` accepts an optional
`payloadSpanId`. Only tool input and output for that span are included.
All other event types, spans and visibility rules are unchanged. Without
`include=payloads`, the selector has no effect.

Retained `GET /api/activity/runs/:runId` detail adds optional `cacheDiagnostics`:

- `firstRequest`: nullable `{ inputTokens, cacheReadTokens, cacheCreationTokens,
  source, coverage }`. Each counter is a nonnegative integer or `null` when unreported;
  `source` is `claude_root_stream` or `pi_main_message`. Claude selects the first
  root `message_start`; Pi selects the first completed non-error assistant
  `message_end`. `coverage` is `provider_reported` for Claude and
  `runtime_normalized` for Pi. Installed Pi normalization fills absent provider
  cache-read/write fields with zero; a Pi zero is a normalized runtime value,
  not evidence that the provider explicitly reported zero. Later responses, child channels and title-helper evidence
  cannot replace it, including when helper and main use the same model.
- `prefix`: nullable `{ tools, system, model, thinking, gitStatusIncluded,
  coverage: "assembled_inputs" }`. Each component is a lowercase 64-character
  SHA-256 digest or `null` when unavailable. `gitStatusIncluded` is boolean or
  `null` when unknown. No prompt, tool description, schema or message text is
  retained in these diagnostics.
- `resumed`: nullable boolean; `suspectedBreak`: true only for a known resumed
  turn with first cache-read zero and creation positive, false for a fresh
  turn or a known nonmatching split, otherwise `null`.
- `changed`: an array of changed component names (`tools`, `system`, `model`,
  `thinking`, `gitStatusIncluded`), `unchanged`, or `unknown` when a comparison
  baseline or required component is unavailable. This compares assembled
  inputs against the preceding retained conversation turn, excluding auxiliary
  accounting runs. A pruned baseline is unknown.

Fingerprints cover backend assembly, not complete provider wire bytes. Claude's
roster digest includes the ordered assembled brain-ui schemas and explicit SDK
built-in selection/exclusions; CLI-owned built-in schemas and project MCP
configuration remain opaque. Its system digest includes the preset and exact
append passed to the SDK; runtime/model defaults are unknown when unspecified.
Pi computes its ordered active tool schemas, system prompt, model and effort
inside the actual worker before prompting. Subsequent runtime extensions may
still alter provider assembly. Neither backend's digest establishes a provider
cache key, cache eligibility, first-party request equality or savings.

`GET /api/activity/stats` adds optional `window.cacheDiagnostics` with
`scope: "retained_detail"`, `observedRuns`, `runtimeNormalizedRuns`, `unknownRuns`, sums of first-request
`inputTokens`, `cacheReadTokens`, `cacheCreationTokens`, `suspectedBreaks` and
`unknownBreakRuns`. Token sums include only runs with all three reported
counters; old, auxiliary, uninstrumented and pruned runs count as unknown,
not zero cache usage. `runtimeNormalizedRuns` counts included Pi records so
normalized zeros remain distinguishable from provider-reported evidence. Detail pruning removes these diagnostics with the root
span; existing lifetime/window accounting and turn totals retain their meaning.
No historical rows are backfilled, and these fields do not assert a live cache
hit. Existing root attributes also expose the hash-only records to Activity's
span/query consumers.

### Host-context records (additive, 0.46.0, #6505)

Retained `GET /api/activity/runs/:runId` detail adds optional `hostContext`:
`{ facts: Array<{ key, bytes }>, missed }` for an interactive turn whose
prompt was released. `facts` lists, in wire order, each host fact the turn's
host-context block carried, with the UTF-8 byte length of the text the block
carried for it (only its changed lines when only those were sent); it is
empty when the turn carried no block. `missed` is `null` once the turn's facts
were acknowledged, else why they were not, so the chat's next turn resends
every key: `no_transcript`, `text_differs`, `worker_finish_failed` or
`transcript_refused` (see
[the activity event](package-api.md#prompt-cache-diagnostic-events-additive-2050)).
No fact text, path or value is retained. Runs recorded before 0.46.0,
autonomous runs and turns whose prompt was never released have no
`hostContext`.

`GET /api/activity/stats` adds optional `window.hostContext`:
`{ scope: "retained_detail", observedRuns, missed, facts }`, over the window's
runs whose detail still holds a record. `missed` counts runs per reason (all
four keys, zero included); `facts` lists each key with the number of turns
that resent it and their summed bytes, most bytes first. Detail pruning
removes a run's record, as it removes its cache diagnostics. The root span's
`brain.host_context.resend` attribute carries the same record to Activity's
owner span consumers. None of these is part of the `query_activity` tool's
answers.

<a id="reference-source-grants-additive-2429"></a>

### Reference-source grants (additive, #2429)

`GET`, `POST /api/auth/principals/:id/reference-grants` and
`DELETE /api/auth/principals/:id/reference-grants/:grantId` are specified in
[the HTTP inventory](../http-api.md#reference-source-grants). A grant binds the served brain, one live
owner or agent principal, a canonical repository prefix and one named existing
host credential from a fixed list, or none. Private reference source is fetched
only while a live grant covers the requesting principal and repository; a
configured host credential never grants access by itself. Revoking the grant or
its principal applies to the next authority check, including in-flight private
refreshes. The routes add no credential storage and return no credential value.
The [grant decision](../decisions/reference-source-grants.md) records the ruling.

Additive #3613: grant creation also accepts optional
`metadataCredentialRecipient: "https://api.github.com" | null`. Only an owner
may give this separate fixed metadata credential-recipient permission on a
GitHub HTTPS grant with a named credential. Other recipients and
credentialless/non-GitHub grants are refused. Existing and omitted/null grants
have no additional permission. Explicit permission persists through the shared
FULL writer and is returned as optional
`metadata_credential_recipient: "https://api.github.com"` in create/list
receipts; legacy receipt shapes remain unchanged. It shares the live grant's
brain/principal/repository scope and revocation. The field establishes no
transport or source-trust qualification and exposes no generic API relay.
Changing recipient permission uses revoke/recreate; an existing grant with
the same principal/prefix/credential remains a duplicate.

GitHub HTTPS owner/repository prefixes use lowercase canonical paths. Existing
mixed-case stored prefixes match the same canonical identity and count as
duplicates; the longest canonical prefix still selects the grant and its
independent API credential permission. Paths on other hosts and local file
paths retain their case-sensitive comparison. Receipt fields and credential
recipient permissions are unchanged.

## Content renderer bootstrap declarations (additive, #2087)

Authenticated `GET /api/status` includes optional `contentRenderers`, an array of
`{ module, version, name, fences, extensions }`. `module` is the manifest name,
`version` is the installed package version or `null` when unknown, `name` is the
renderer contribution key, and `fences`/`extensions` are arrays of declared
strings. Only active configured modules contribute. An empty array means the
server knows there are no declarations; absence means its CLI cannot report
metadata or the lookup failed. Clients retain code fallback in either case.

The payload contains no client/static entry specifier and authorizes no imports.
The build registers trusted client packs. Missing packs retain source with a
“Renderer not bundled.” note. Explicit development mode warns once per root and
known differing version pair; unknown versions do not imply a mismatch.

## Session safety history read (additive, #3604)

Owner review is separately available through the two-phase
[individual review API](../http-api.md#individual-safety-review)
(#3603). Both supported method/path entries belong to the classified HTTP
inventory, with matching mounted-handler and lifetime coverage. Its exact
request, immutable historical receipt, fresh aggregate, password-mode human
authority, strict Origin/JSON checks, refusal envelopes and
lifetime/capacity bounds are authoritative there. Reviewing A never resolves
later B/C, unknown coverage or failed recording. Prepared authority is checked
on the acquired FULL transaction and final response boundary, including replay.
Migration 084 retains finalized-only SQLite enforcement while accepting the
aggregate's durable canonical/adopted membership; no old decision is rewritten.
This additive transport implements the already approved individual-verdict
semantics and ships with a minor changeset under the pre-1.0 ruling.

`GET /api/sessions/:id/safety` adds the bounded authenticated `SafetyPage`
read defined by [the HTTP specification](../http-api.md#session-safety-sidecars)
and [wire sidecars](wire.md#session-safety-history-additive-3604). Queries never
execute a review or policy change. Principal, generation, retirement and cursor
expiry are rechecked at delivery after settlement. `snapshotComplete` and
detector completeness are separate; neither omitted details nor a review receipt
replace the aggregate. Route absence and refused reads are explicitly
unavailable. Existing history visibility and mutation authority remain intact.

Additively for #3605, `entries=1` requests explicit bounded tool-entry
correlation on this read. No other value or duplicate parameter is accepted.
The cursor and subsequent subscription retain that choice. Omitting it keeps
the original strict version-1 record shape. This metadata grants no authority
and never infers attribution for opaque transport.

Additively for #3615, `repositories=1` requests `github_read` provenance and
the trusted admission of an immutable repository read, as
[the wire contract](wire.md#historical-admission-evidence-additive-3609)
describes. No other value or duplicate parameter is accepted; without it those
records carry null provenance and no admission.

Additively for #4513, `attribution=1` requests the host's attribution
verdicts. The host decides attribution: its collector notes every tool name it
observes under each tool-use ID of a turn (from any hook, result or loss
report, nested calls included; an empty or `unknown` fallback name is not a
name). An opted-in projection then carries
`attributionUnknown: [{bindingId, toolUseIds}]`: under each listed tool-use ID
the host saw differently named calls, so every input of that binding joined to
it has unknown attribution. `toolUseIds: null` means the host could not check
every ID of that turn (more than 8 reused or 2,000 tracked IDs), so every
input of the binding has unknown attribution. These limits apply to each
binding on its own; one binding's findings never widen another's. An open
turn reports what its collector has seen so far; the collection's own end
stores it. A stored finding that cannot be read keeps its binding turn-wide
unknown. A turn never checked (one that predates this field, or ended any
other way, such as a restart) reads as before: nothing is reported for it. A
change to the field alone reaches an existing subscription as an update at the
same revision, never as a gap. A subscription whose final page was answered
more than once with differing values first receives the current field that
way. Each page computes the field when it is
delivered; a retained snapshot never holds it, so the snapshot limits count
evidence only. A name first observed
after the turn's end is not reported (#5004). A client shows no tool as the
proven source of a flagged input and never infers attribution from its own
transcript. The field is display-only: it changes no count, restriction,
revision, verdict or review authority, and the enforcement projection never
reads it. No other value or duplicate parameter is accepted; the cursor and
subscription retain the choice. Readers that omit it keep their shape.

### Selectable dictation providers (additive, #3707)

The [dictation routes](../http-api.md#selectable-dictation-providers) add
read-only `/api/voice/providers` discovery and revisioned
`/api/voice/dictation/settings` GET/PUT. The registered set is fixed; a removed
saved choice blocks dictation. Only human owners/ambient accounts write settings.
`POST /api/voice/session` accepts optional `{ providerId, smart }`; an explicit
id is exact or 409 `speech_provider_unavailable`, never a fallback. Bodyless
clients and `/voice/capabilities` retain their shapes. Discovery never mints.
Saved-audio PUT binds `Speech-Provider` before claim/body consumption; absent
headers preserve effective-provider resolution. Retry provider changes return
409 `transcription_provider_mismatch` with the receipt. Settings revisions,
error codes, response schemas and operation binding are supported HTTP promises.


### Live-conversation service default (additive, #3616)

[`GET`/`PUT /api/settings/voice`](../http-api.md#live-conversation-service-default)
read and save the brain-wide default live-conversation service as the top-level
`VoiceLiveSettings` pair `{ defaultProvider: string | null, revision: number }`,
beside the persona selection (#3617) with its own revision.
Reading needs a human session (owner or ambient); writing has its own
owner-only guard: the owner's password or passkey session, or the ambient human,
and 403 with an empty body for anyone else, before the body is read. Unknown
ids are 400 `LIVE_PROVIDER_UNKNOWN`, malformed bodies 400 `LIVE_SETTINGS_INVALID`,
stale revisions 409 `LIVE_SETTINGS_CHANGED` with `current`. A save sends
[`live_settings`](wire.md#live-service-selection-additive-3616) and applies from
the next explicit Start. It is independent of `/api/models/default` and
`/api/voice/dictation/settings`. The route shapes, error codes and the guard are
supported HTTP promises.

### Live-conversation personas (additive, 0.45.0, #3617)

The [persona routes](../http-api.md#live-conversation-personas) read and write
`_voice/personas/<id>.md` and the selection. Every route requires a human
session of the brain (an owner, or an ambient-auth account); delegated agent,
worker and system principals receive `403` with an empty body. Writes replace
the file atomically inside the brain and never follow a link out of
`_voice/personas`. Revisions are the sha-256 of the file bytes; `PUT` and
`DELETE` must name the current one or receive `409 PERSONA_CHANGED`. Error
bodies are fixed codes, never persona text. Route paths, request and response
schemas, revision semantics and error codes are supported HTTP promises.

### Checkpoint cleanup diagnostics (additive, #3815)

Authenticated `GET /api/status` adds `journalCleanup`: `retained` contains
`pending`, `failed` and `retainedBytes` for this process's superseded checkpoints;
`lastFailure` is null or the durable historical failure with `kind`,
`checkpointId`, `at` (epoch milliseconds), `scope`, `errorClass`, `cause` and
`retrying: true` at the time it was recorded. The historical cause survives
recovery and restart; it does not assert a currently blocked turn. Current
charges remain separate in `retained`. No field changes public `/health`.

A native stage's retained deletion that fails (additive, #5612) records
`kind: "native_stage_deletion_retry"` and `scope: "native_stage"`. Its
`checkpointId` is the checkpoint the stage was prepared on, never null; its
`errorClass` and `cause` name the failure's class, and its code where the host
knows one, never its message. It adds `stage` (the stage's id), `errorCode`
where known, `keeps` (`native_stage`, `output_staging`,
`checkpoint_reference`) and `outputStagingBytes`. A later failure of the same
cause on the same stage does not record it again. Each such failure, and the
deletion that succeeds after one, is also a `native_stage_deletion` Activity
event in the run `native-stage:<stage>` with `stage`, `checkpointId`,
`attempt`, `outcome` (`retry` or `deleted`), `at`, `durationMs`, `errorClass`
and `errorCode` where known, `keeps` and `outputStagingBytes`. A recovery never
clears `lastFailure`, which also outlasts the receipts: once Activity retention
removes them, `lastFailure` can still name a stage whose run id
[answers `404`](#activity-host-timing-envelopes-additive) (#5924).


### Prospective origin enforcement (breaking before 1.0, #3609)

The composed host enables incoming-source and explicit restricted-recipient
rules for verified exact web origins and explicitly selected opaque tunnel
authorities. Repository enforcement stays unavailable pending its independent
read qualification. A CONNECT authority never asserts HTTPS or a Git path.
Redirects and concurrent traffic receive independent decisions; scheme, port
and subdomain cannot borrow another selector's permission. Since 0.46.0
(additive, #5980) a `host` rule is enforced on the same admission for both
capabilities: it matches a verified web origin over either scheme and a
verified opaque tunnel whose canonical host equals its own, on any port, and
never a subdomain, parent domain or longer name
([ruling](../decisions/host-any-port-trust-rule.md)). Since 0.46.0 (additive,
#5976) a `domain` rule is enforced on the same admission over the same
transports for its stored domain and every name under it on a label boundary,
and never a sibling, a longer name ending in the same characters, the bare
suffix or an IP literal. Admission reads the stored domain only; while the
Public Suffix List the host ships calls that domain a public suffix, the rule
matches nothing ([ruling](../decisions/domain-trust-rule.md)).

Standing recipient permission bypasses only the taint-network card. Source-only
trust grants no recipient permission after unrelated input restricts a chat.
Egress evidence retains `trustedSource` and/or `standingRecipient` markers; a standing recipient decision also records `recipientAdmission` with its rule ID, exact policy hash, trust revision and collection revision. A standing capability alone creates no legacy hostname grant. An explicit
Network card approval independently records `recipientApproved:true` and
retains its legacy session grant, including when source trust also matched.
Transport receipt hosts use lowercase DNS or canonical bare IP literals.
Deny/allowlists, byte ceilings, provider credentials and outward-action approval
remain independent. Removing a standing capability affects future admissions;
source streams revalidate their admitted incoming-content rule when trust changes.
They stop before later bytes if that same rule no longer matches; unrelated
recipient edits alone do not revoke that source decision. Historical admission
facts remain unchanged, and independent recipient/approval fences still apply.
Approval and recording waits recheck live authority and recipient permission at
final dispatch. No earlier trigger, verdict or provider message is rewritten.


Origin admission also fences a valid disk/projection mismatch while publication
is being durably projected. The other protected policy publisher joins the same
trust refresh before reporting its update; each qualified proxy turn refreshes
this slice before starting. Invalid policy retains last-valid rules and an
honest error. No ordinary admitted governance setting reloads live.

Both taint-network and outward cards bind committed evidence, independent
pending/coverage state, trust and authority through later writes and connection
setup. Only the exact connection's own immutable occurrence may be excluded
from its marker; another signal never borrows that exclusion. Cancellation
destroys both tunnel sockets before a delayed connect callback can return 200.
Managed HTTPS reference traffic carries a host-only verified transport tag for
recipient matching and audit, independently of its opaque wire accounting; it
cannot borrow a raw CONNECT selector or grant source/private/write authority.

Pending network cards coalesce only for the same destination and immutable live
approval context; later evidence cannot join an earlier card. Fork reconstruction
copies unresolved untrusted occurrences only, with identical admission handling
before and after detail pruning. CONNECT and relay rechecks revalidate every time
but notify the host's committed observer exactly once per operation.

Mixed history groups count trusted admissions and human safe verdicts separately.
An unresolved group names an actually unresolved input for review; a trusted or
reviewed row cannot supply that label. Historical source trust is not relabelled
as a human decision, and a human verdict is not relabelled as source trust.


## Egress charge failures

Egress charge refusals retain their cause. Before response headers, a changed
safety/authority decision reports 403 (including `safety_changed`), and unavailable
recording/admission reports 503 with `egress_unavailable`. These never claim a
network byte limit was exhausted. A byte ceiling retains its existing refusal.
A stream which already began terminates; its relay error and connection evidence
retain the corresponding safety, unavailable or budget classification.


Source trust revocation uses one path whether a publication notification or a
send fence or post-write admission check observes it first: connection evidence records `source_trust_changed`
and subsequent charge results classify it as safety, never turn cancellation
or unavailable recording. The turn and unrelated connections remain active.

Active trusted inputs retain a durable source-rule instance (rule ID plus its
creation revision). Removing, disabling or retargeting that source retires the
instance even if another publisher restores the same ID before the next chunk.
Recipient-only edits preserve the source instance. Instance metadata stays out
of Settings responses and never grants trust independently of policy files.

New egress records carry optional `dispatched` evidence. Charged preparation
with `dispatched:false` never grants contacted-host permission in later turns;
older records without the field retain their existing interpretation. Historical
contacted hosts use the same canonical comparison key as current destinations,
including legacy bracketed IPv6 literals. This operation's recording
unavailability is 503 `egress_unavailable`, including initial admission.
Another recorder's loss or an independent pending input is a safety change,
403 `safety_changed`.

A shared Network card excludes every occurrence admitted under that exact
card from its approval-evidence marker, including completed peers, their
initial collection metadata, and their exact in-flight write reservation IDs.
The host tracks reservation ownership through occurrence IDs; both local
overlays and durable pending rows are excluded from only that group's pending
count, recording-pending reason and recording-availability send fence. Global
projection/history reads, failures and capacity are unchanged. Host-only read
arguments are additive and optional; callers that omit them retain the global
view. Independent inputs, cards, human decisions and
authority or trust changes still invalidate the pending approval. These host
exclusions never remove occurrences from safety history or effective taint.
Inference refusal wire messages keep their fixed text (including
`Inference network admission refused`) as a prefix; the specific cause stays in
the host's `denialReason`. Since #5612 (item 63) each message is that fixed
text followed by ` (brain-refusal-<32 lowercase hex digits>)`, the refusal's
opaque identity, which names no cause: a reader that matched the whole
message must match its prefix. Since #5612 (item 78) each refusal answer also
carries that identity as its `request-id` header. Brain-kit's own runtime
classification and stored-history readers read every refusal message with or
without the identity. A forwarded answer whose stream the relay ends itself
still ends as a broken stream, with no refusal body (#5612 item 77).

Egress audit records add optional `failureReason` with the stored terminal
category: `budget`, `safety_changed`, `policy_denied`, `unavailable` or
`cancelled`. This category is captured before abort listeners run and is shared
by every caller; reading it never retries admission or recomputes a cause.
Outward approval markers include the active call-classification generation,
so a covering call ending or an opaque call starting withdraws its exemption
even across a durable occurrence write.

Malformed proxy destination fields return HTTP 400 before recording input
evidence. They cannot poison a safety-history page or stop later valid
requests in the turn. Authority loss while settling a binding reports 403
`safety_changed`; an aborted wait reports 499/cancelled. A request refused
because its turn had already ended (the host stopped it or the owner cancelled
it) records `cancelled` with `turn_cancelled` and answers 499 `Inference
request cancelled`, never `safety_changed`; a real change of safety,
authority, policy or scope during a live turn still records `safety_changed`
(0.46.0, #5690). Only pending, failed
or missing session binding reports 503 `egress_unavailable`, on both initial
and repeated inference admission. A cancelled cleanup cannot
send its credentialed DELETE, and cancellation interrupts an in-flight DELETE.

A credential resolver or upstream transport failure is a failed attempt, not
cancellation caused by the proxy closing its own signal. Before response
headers it reports 502; cancellation reports 499 and existing admission
refusals retain their typed cause. Provider receipts keep 0 when no upstream
HTTP status was observed, or the observed status for interrupted responses.

`egress_connection.accounting: "http_wire_bound"` counts received headers before
hop-by-hop filtering. The Node proxy meters `rawHeaders`, its actual HTTP start
line and framing; Fetch relays meter all unfiltered header pairs exposed by
Fetch with a runtime framing allowance. The bound is not an exact TLS/wire-byte
measurement and does not reconstruct formatting that Fetch does not expose.

<a id="google-routes-are-private-5604"></a>

## Google routes are private (additive, #5604)

Every answer under `/api/google/` and `/api/sessions/:id/google/` carries
`Cache-Control: private, no-store`, a refusal the app gives before any route
runs included: the origin policy's 403 to another site's request and the
authentication guard's refusal (401, or 403 on a `tailscale` host), and the
503 a host gives while it shuts down. Each Google route sets the header on its
own answers too. The sections below name their
routes' own refusals. A file or `index.html` fallback that an embedder's
static serving answers under one of these paths is no route's answer: it keeps
its own static `Cache-Control` (#5604 item 74).

<a id="private-routes-5604"></a>

## Other routes documented private (additive, #5604)

These routes promise `Cache-Control: private, no-store` on every answer, and
so do the app's own refusals before any of them runs, as on the
[Google routes](#google-routes-are-private-5604): the origin policy's 403 to
another site's request, the authentication guard's refusal (401, or 403 on a
`tailscale` host) and the 503 a host gives while it shuts down.

- Every route under `/api/storage`: inventory, maintenance, attachment
  removal, history, pressure guidance and events
  ([HTTP inventory](../http-api.md#storage-inventory)).
- The user history restoration routes under
  `/api/sessions/:sessionId/turns/:turnId/revert`
  ([HTTP inventory](../http-api.md#retained-turn-journal)).
- `GET /api/journal/configuration-coverage`
  ([configuration coverage](#brain-wide-configuration-coverage-additive-3257)).
- Every route under `/api/trust-settings`, its receipts included
  ([HTTP inventory](../http-api.md#human-trust-settings-publication)).

Each of these routes sets the header on its own answers too. A file or
`index.html` fallback that an embedder's static serving answers under one of
these paths keeps its own static `Cache-Control`, as under the Google paths
(#5604 item 74).

## Google read grants (additive, #4207)

Both routes are internal UI transport for the chat's read-grant list (#5215):
the [HTTP inventory](../http-api.md) classes them `I`, so their raw paths and
payloads carry no compatibility guarantee, while the authority rules below are
security properties. Both require the current Google owner and ownership of the session.
Every answer is `Cache-Control: private, no-store`, the app's refusals before
the route included ([Google routes are private](#google-routes-are-private-5604));
missing authentication is 401,
non-owner is 403, unavailable or unowned session is 404, and a storage failure
is a scoped 503. They never create authority.

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /api/sessions/:id/google/read-grants` | none | `{ grants: [{ id, operation, grantedAt, expiresAt, answeredCount, limit: 100 }] }` |
| `POST /api/sessions/:id/google/read-grants/end` | strict JSON `{ id: string }` | `{ ended: boolean }`; ends that one grant (the same read allowed on another running host is that host's own grant); malformed input is 400 |

Times are epoch milliseconds. Only live grants are listed. Calendar grants
use the [read operations](wire.md#google-read-approvals-additive-4207).
A grant for busy intervals cannot authorize event content. A grant binds the
session, principal, brain, account identity, operation and the host that
issued it: the same grant on another running host on the same UI database is
that host's own, and neither host's replaces the other's (#5604). It expires after
24 hours or 100 automatic answers, at host restart, policy-hash change,
disconnect, reconnection or authority loss. A policy-hash change any host on
the same UI database sees ends every grant issued before it, another running
host's included; each host compares the hash with the one it saw last itself,
and a host's first look, with none of its own, with the one each other host saw
last, where any that differs is a change (#5604). An answer a grant already chose is not sent when such a change is
seen before its request to Google leaves, or when the host cannot read whether
one was (#5604). A credential that becomes unavailable or names another
account ends every host's grants, a running host's included (#5604). Taint
does not end a read grant.
A grant is created only by an on-screen read card, before its `ALLOW_ONCE`
answer is dispatched; the initial card answer does not consume an automatic
answer. A grant for reading emails (`gmail.message.get`) also answers Google
for the chat's display-only message-body route (#5278,
[the route](../http-api.md#gmail-message-body-internal-0460-4207)), one
automatic answer each, under the same checks as a turn's read; that route
raises no card, so without such a grant it refuses `approval_denied`
(`no_session_grant`) and Google gets no answer; when the chat's grants cannot
be read it refuses `approval_denied` (`approval`) instead, or `not_found`
while any label is hidden (#5542).
Concurrent requests reserve from the 100-answer limit atomically.
A failed/uncertain dispatch is not refunded. Deletion scrubs grants, and
handoff, fork and import carry none.

`GET /api/sessions/:id` additionally returns `googleReadAnswers`, a separate
array of `GoogleReadAnswered` records (see [wire](wire.md#google-read-approvals-additive-4207)).
Only the current Google owner who owns the chat receives the records;
other callers receive an empty array. They never join `messages` or provider
history. WebSocket session resume replays the corresponding frames by stable id.

<a id="gmail-undo-additive-4217"></a>

## Gmail undo (additive, #4217)

Both routes are internal UI transport for the turn journal's Undo: the
[HTTP inventory](../http-api.md#gmail-undo-internal-4217) classes them `I`, so
their raw paths and payloads carry no compatibility guarantee, while the
authority rules below are security properties. Both require the current Google
owner and ownership of a live chat; every answer is `Cache-Control: private,
no-store`, the app's refusals before the route included
([Google routes are private](#google-routes-are-private-5604)); missing
authentication is 401, a non-owner 403, an unavailable or
unowned chat 404, and a host without Gmail write state or a storage failure a
scoped 503.

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /api/sessions/:id/google/inverses` | none | `{ inverses: [{ inverseId, callId, turnId, operation, createdAt, expiresAt, undo: { available, reason }, compensation?, reads? }], truncated, unknown: { count, changes: [{ inverseId, callId, turnId, operation, cause, expired, messageIds, draftIds, unnamedDraft, count, setAside?, reads? }] }, withheld? }` |
| `POST /api/sessions/:id/google/inverses/undo` | strict JSON `{ inverseId: string }` | `{ ok: true, inverseId, operation, restored, reads? }` or `{ ok: false, inverseId, error: { code, reason, message }, partial?: { restored, unchanged }, mayHaveChanged?: <an unknown change>, reads? }`, HTTP 200 either way; malformed input is 400 |

`@schlessera/brain-ui-sdk/protocol` names the two responses `GoogleUndoListing`
and `GoogleUndoResult`, and `@schlessera/brain-ui-react`'s `BrainApi` calls the
routes ([package API](package-api.md#gmail-undo-in-the-turn-journal-additive-4217)).

`callId` joins an inverse to its journal row (`googleActions[].callId`, or the
`google.callId` of a `google_write` outward row: an update of a draft brain-kit
did not create is irreversible on its card, and keeps its snapshot). Times are
epoch milliseconds. `undo.reason` is null exactly when `available` is true,
and otherwise one of `undo_running`, `undone`, `undone_partly`,
`outcome_unknown` (the write's own outcome is unknown), `undo_outcome_unknown`
(an undo of it may have run), `expired`, `write_in_progress`,
`draft_cannot_be_deleted`, `undo_would_clear`, `snapshot_not_restorable`,
`nothing_to_undo` and `record_unreadable`. `inverses` lists the newest 1,000,
oldest first, and `truncated` says more remain. `unknown` lists every change
of the chat whose outcome is unknown, expired ones included, until the chat's
deletion or disconnect removes it: `cause` is `write` or `undo`, `messageIds`
and `draftIds` what it may have touched, `unnamedDraft` a new draft Google may
hold whose id never came back, and `count` their total; `unknown.count` is the
sum. While Google is disconnected on the host, or whether it is cannot
be read (its Google home fails its placement check, for example), `inverses`
leaves out every change whose undo it would otherwise offer (since #5974):
running one would refuse, and one still stored is what an unfinished purge
left. A Calendar change whose [separate review](#calendar-compensation-additive-4226)
it would offer stays listed as confirmed, with `compensation: false`. Used and
unknown changes stay listed. `withheld: true` (additive, 0.47.0, #5974) is
present only while an undo or a review is held back this way; a later read
offers it again once Google can be checked and is not disconnected. It speaks
for the listing, never for one change: a disconnect deletes only its own
account's changes, so a change missing beside it may be held back or deleted. Additively since #5604, `setAside: { reason, at }` is present only on a
change host start set aside: the record a stopped host left could not be read
or settled, so the row became unknown with its record kept as stored.
`reason` is `write_record_unreadable` (the write's record) or
`undo_record_unreadable` (an undo's claim on it), and `at` when, in epoch
milliseconds; both stay with the row, and a later start keeps them. Such a
change names only what its unreadable record still shows, often nothing.
The journal displays a non-text operation as `"unknown"`, offers no Undo
and counts it as one change if its outcome is unknown. The stored bytes
remain intact.

Additively since #5774, `reads` names each Google read request an undo
answered, in order (`GoogleUndoAnsweredRead`): `{ tool, target, answer,
reason, withheld? }`. `tool` is Google's read tool (`get_message`,
`get_thread` or `get_draft` for the undo's own reads), `target` the message,
thread or draft id from the approval's arguments (null when it named none),
`answer` `allowed_once` (the Undo click chose Allow once) or `declined` (it
answered nothing, so Google ran no read), `reason` the host's reason token
(why it was declined, or what withheld it; null for an answer that was sent),
and `withheld: true` an Allow once chosen that never left. The undo's result
carries them on either answer whenever Google asked; the used inverse keeps
them with its undo record (`inverse_json.undo.reads`, at most 100), so the
listing returns them on its entry and, for an undo whose outcome is unknown,
on its unknown change. An inverse an undo gave back unused lists none. The
field is absent when there are none. It holds ids and host tokens only, never
Google's dialog text.

An undo runs, in order, past the owner check, the inverse's state (only
`confirmed`, unexpired and unused runs; one call claims it, so of two
concurrent requests exactly one runs), the credential the model's writes use
(it refuses a connection without Gmail's write scope), the inverse's own
account, and the current policy's write scope for the inverse's operation,
decided as the write it is: a policy `deny` refuses, while an `ask` mode or a
class a card would show is met by the owner's own request. It then reads the
precondition through the host's Gmail transport and refuses, with nothing
written, when it fails: a modify's messages must still carry every label the
modify added and none it removed, and be in neither Trash nor Spam; a trash's messages must each still be in
Trash and not in Spam (#6003); an updated
draft's fingerprint must equal the one the update left. It runs the inverse
once: the opposite label delta on exactly the messages that changed, or `update_draft` with the snapshot's fields, read back. For a trash it takes
each message in turn: `untrash_message`, a re-read, then one
`update_message_labels` adding the recorded labels the untrash left missing,
`INBOX` among them, and none when nothing is missing. A label the message
gained since the trash is kept. A re-read that names the message and, by a
valid id, the same thread as the first read, but carries no `labelIds`, counts
as no labels when there is a recorded label to put back: the label write goes
and its answer decides. In any other case a re-read without `labelIds` leaves
the undo `unknown` with no label written, and it is never itself the
confirmation. Once a message's untrash went, anything short
of every recorded label confirmed leaves the undo `unknown`. The precondition is read
for the whole batch before any write, and Google offers no conditional write,
so each label write's answer must be the state its inverse restores: every
label it puts back, none it takes away, and neither Trash nor Spam unless it
puts one back. A target that changed between its read and its write (moved to
Trash while another target's inverse ran) leaves the undo `unknown`, never
undone (#5599). An undo of a draft update also honours the draft's send lock,
as a draft save does (#5604): as its request leaves, and again as it answers
Google's confirmation, a send card on any host holding the draft refuses it
`draft_locked/draft_locked`, and a lock that cannot be read refuses it
`unavailable/state_unavailable`; nothing is written, and the undo stays
offered. Its last lock check before its request reserves the draft until that
request settles, so no send card on any host sharing the UI database takes the
draft meanwhile; a reservation that cannot be written refuses the undo
`unavailable/state_unavailable` the same way. A refusal's `reason`
names the guard or the precondition (`not_owner`, `no_such_undo`, an
availability reason, the credential's own reason, `account_changed`, the
policy's refusal cause, `draft_locked`, `precondition_failed`, `already_restored`,
`undo_target_missing`, `undo_target_unreadable`, `undo_read_not_approved`),
and its `message` says what changed and that nothing was changed.

An undo is an owner action: no approval card and no training gate. The
[disconnect](#google-disconnect) fence holds it as it holds a model's call
(#5756): while Google is disconnected on the host an undo refuses
`unavailable/disconnected` with nothing sent or recorded, and a disconnect
during an undo ends its reads, writes and waits; one it stops before its write
can have left refuses `disconnected`, one whose write may have left keeps its
own answer, and neither records a `google_call` line. The
owner's Undo click is the consent for exactly that undo. When Google asks to
confirm the undo's own write (the same tool and arguments the undo sent for
that request), the host answers Allow once, once for that request; any other
confirmation, or one that offers no Allow once, is declined
(`undo_confirmation_declined`) and the write does not run. When Google asks to
approve a precondition read of the undo's own targets (each message the
inverse names, the updated draft, and, while the policy hides labels, a
target's own thread as that target's read names it), the host answers Allow
once, once each, while the undo reads its precondition. Additively since
#5599, when Google asks to approve a draft update's undo's read-back of its own
draft after the write, the host answers Allow once, once, while the undo runs,
and likewise, since #6003, a trash's undo's re-read of each of its messages.
Any other read Google asks about during the undo is declined (a precondition
read so declined refuses `undo_read_not_approved`; a read-back so declined
leaves the undo `unknown`).
Nothing read this way reaches a model. Every request the undo sends (each
read, each answer to Google, each write) passes the undo's live checks (the
owner, write readiness, the inverse's expiry, the policy) immediately before it
leaves, after every wait, the token's included: once they fail, nothing
further is sent. A read they stop ends the undo before its write with that
check's refusal (`not_owner`, for example); after its write, the draft's
read-back is not sent, and the undo is recorded `unknown`. An undo that sent
nothing that can have run leaves the inverse offered as it was. One Google confirmed is recorded used (`undone`; a partial one keeps
which targets were restored), without its snapshot. One whose request may have
run but whose answer was lost is recorded `unknown`, never done, and listed
with what may have changed. Each request records a `google_call` audit event
(`tool` `gmail_undo`), whose `confirmations` and `approvals` entries record each
answer the Undo click sent (`answeredBy` `undo`). An answer decided but
never sent is withheld (`undo` with `withheld: true`, a null `choice` and why
it did not leave) under
[the rule for an answer that never left](mcp.md#host-gmail-tools-additive-0460-4207):
an approval's and a confirmation's since #5599.

## Calendar compensation (additive, #4226)

The same owner, chat, JSON origin and private response rules apply.
Calendar entries never offer direct Undo. Posting one to the Undo route
records an irreversible refusal. An unknown outcome directs the owner to
check Calendar, including after an uncertain compensating change.
A confirmed, eligible create or
edit can have `compensation: true` and `undo.reason: "separate_approval"`
for seven days. Guest changes, events with other attendees, changes involving
public visibility, deletion, RSVP and edits whose restoration would lose a
named time zone have
`compensation: false` and `undo.reason: "snapshot_not_restorable"`.
`compensation: false` beside `separate_approval` (since #5974) is a confirmed,
eligible change whose review is held back while the listing is `withheld`.
A removal preview includes the account when Google recorded it as an
attendee on creation. The current invitation list must cover that account
and the locked read must confirm that membership.
Missing verification of the returned event, a confirmed state with a
compensation claim, or a completed compensation without a successful
outcome counts as unknown. A dispatch marker or a recorded compensation
reply identifies a possible compensating change even if the outcome is lost.
The journal reports `cause: "undo"` and `undo.reason: "undo_outcome_unknown"`.
Recovery preserves conflicting evidence and never offers the change again.
The journal keeps that evidence when it expires the event text.
Unknown Calendar changes count as one per entry, with
no mail ids. When the stored operation is unreadable or names another
service but the inverse or precondition identifies Calendar, the journal
reports `calendar.unknown`. This label grants neither Undo nor compensation.
Use `POST /api/sessions/:id/google/inverses/compensation`
in two steps.

1. Send `{ inverseId }` for `{ ok: true, approvalId, card }`. This previews
   the proposed removal or field restoration without dispatching it.
2. After the owner approves, send `{ inverseId, approvalId, channel: "card",
   card }` with the exact [card](wire.md#calendar-write-approval-additive-4226).
   The single-use approval belongs to the login that requested the preview.
   After signing in again, the chat owner can request a fresh preview.
   The first submission to the compensation handler consumes the approval,
   including a refusal after a policy change. An unused approval expires
   in five minutes or on host restart.
   Success returns `{ ok: true, operation }`.

Malformed input returns 400. A refused step returns `{ ok: false, error }`
with the Google error shape. The host rechecks ownership, policy, account,
connection and the recorded post-write event under the account lock.
An ambiguous target or any unresolved change to that event blocks the
change even if Google still shows the earlier snapshot. A confirmed
compensation takes its place in the sequence at its own approval. The journal checks
the stored identifiers, the approved snapshot and a separate digest of
the edit target. A damaged operation or missing event ID cannot hide
an uncertain edit that the remaining evidence identifies. The full result
fingerprint can also identify an uncertain compensating deletion if the
create receipt lost its event ID. If the compensation reply names a
different event, both targets remain blocked. The journal keeps the
returned identifier and fingerprint as evidence of the uncertainty.
If local settlement fails, the host blocks the returned event during
recovery and tries to save its target digest separately. If storage refuses
both writes, only the running host has that additional evidence until
the local retry succeeds.
A definite HTTP refusal, including 400, 404, 422 or 429, consumes the
approval but leaves the entry eligible for a fresh preview. A timeout
or server error after dispatch still leaves the outcome uncertain.
If Google asks permission for the read, only a separate, valid event-read
grant in the same chat can answer. Without one the request refuses. The owner
can approve an event read for the session and request another preview.
If the account lock times out, the host returns `unavailable/account_busy`
and records the refusal. Request a fresh preview to try again.
An uncertain dispatch consumes the entry. Only local journal cleanup can
be retried. No notification can be recalled. Disconnect accounts for a
dispatched compensation under the same rule as a Calendar write. Even
during the final audit, a disconnect withholds the result and returns
`outcome_unknown/cancelled` without dispatching again.

<a id="google-disconnect"></a>

## Google disconnect

Since 0.46.0 (#5124), the owner disconnects the host's Google account through
one server action in two steps (`createGoogleDisconnect`,
`packages/ui-server/src/google/disconnect.ts`). Both routes require the
current Google owner (a proxy host has none:
[no Google owner under proxy auth](#no-google-owner-under-proxy-auth)). Every
answer either route gives is `Cache-Control: private, no-store`, the POST's
415 for a body that is not JSON and the app's refusals before the route runs
([Google routes are private](#google-routes-are-private-5604)) included.
Missing authentication is 401, any other principal is 403, and a failure the host
cannot place is a scoped 503 that asks for a new preview.

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /api/google/disconnect` | none | `{ credential, chats, unfinished, purges, unreachable }` |
| `POST /api/google/disconnect` | strict JSON `{ reviewed: string[], keep: string[] }` | `{ status, account, revocation, token, intent, home, stores, chats, unreachable }` |

The preview's `credential` is `{ state, reason, account, revocation }`, as
[`/api/status`](#google-status) reports it. `chats` lists every live chat
marked as holding Google data, oldest mark first: `{ sessionId, title,
markedAt }`. A chat is marked, content-free, before its first Google tool
result of either view reaches the turn, a subagent's included; a result whose
chat cannot be marked is withheld (`recording_unavailable` /
`chat_not_marked`). Since #5547 a chat has one mark per Google account whose
data it holds (the address as the training gate normalizes it; a chat that
received a result before the mark existed has one with an account the host
did not record), and `markedAt` is its first. A handoff copies the source's
marks to its destination with the handoff link, and a turn's inference or a
voice provider receives the chat's history only under a training confirmation
for each account its marks name
([mcp](mcp.md#host-gmail-tools-additive-0460-4207), step 4). Chat deletion
removes the marks with the chat. `unfinished` lists every chat an earlier
disconnect deleted whose cleanup has not finished, `{ sessionId, operationId,
cleanup }` with `cleanup` `pending`, `partial` or `unknown`; confirm continues
each under its own operation, which needs no new review. `purges` lists what
confirm empties, in order:
`google_home` (the token file and the rest of the home's Google files), then
`google_calendar_handles` (including kept chats), `google_read_grants`,
`google_read_answers` (read and Calendar write dialogs), `google_read_items`,
`google_read_item_gaps`, `google_note_prints` (the note rule's record, #5126),
`google_call_events`, since #5793 `google_write_receipts` (the Gmail and Calendar
write receipts in the governance log) and, since #5547, `google_training_confirmations`, then,
since #5128, the Google write stores: `google_inverses` (each inverse with its
snapshot, the undo state it keeps and its `unknown` list),
`google_session_allowances`, `google_send_locks`, and in the host's Google
ledger `google_remembered_approvals` and `google_sent_digests`.
`unreachable` is
`provider_copies`, `backups`, `exports`, `note_history` and, additively
since #5604, as the [hosting guide](../hosting/google.md#what-disconnect-cannot-reach)
discloses them: `activity_records` (Activity's records of other tools, whose
input a model may have written from mail), `gmail_write_receipts` (the stable
key for Gmail and Calendar write receipts in the governance log of chats
the owner keeps), `turn_journals`, `offline_devices` (a device that holds a deleted
chat's text until it reconnects) and `google_always_choices` (an **Always**
approval choice saved on the Google account). Each is a stable value, and the
list may grow: a client shows a value it has no words for as itself. A kept
chat is listed in the answer's
`chats.kept`, and a grant that may still stand at Google in `revocation`.

Confirm names the chats the preview listed (`reviewed`) and those of them the
owner keeps (`keep`). A `keep` entry not in `reviewed` is 400 `reason:
"invalid"`, and a chat marked since the preview is 409 `reason: "stale"`; a
disconnect already running is 409 `reason: "busy"`. Each changes nothing.
Otherwise confirm, in order:

1. closes Google admission on the host, in the same step as the check above.
   Every new Gmail or Calendar call and message-body read refuses `unavailable` /
   `disconnected`, sends Google nothing and records nothing, its audit line
   included. Every call already running is cancelled, a read or training card
   it waits on is withdrawn, and its result is withheld: from then on it
   records no mark, taint, named item, cursor or audit line, and returns no
   result, however long one of its writes was held (each write and each answer
   checks the fence first, #5571), and a mark it was already writing is
   reported in step 5. A Gmail or Calendar write cancelled once its request may have
   reached Google is the exception to "returns no result" (#5756): it answers
   `outcome_unknown/cancelled`, never `disconnected`, and records one
   content-free `google_call` line, unless the purge (step 4) already began,
   when the answer's `unrecordedWrites` counts it instead. An owner's
   [undo](#gmail-undo-additive-4217) is cancelled and waited for in the same
   way, so its release or settlement of the inverse it claimed lands before
   the purge; one still running once the purge began (#5604) writes neither,
   now or on a retry, and leaves its claim to the purge (host start settles a
   claim the purge did not remove: offered again if the undo never reached its
   request, `unknown` if it may have). Confirm waits for those calls to end
   (at most 30 seconds). In the same step it keeps the disconnect in the Google home
   (`disconnect.json`, holding no token, #5571; since #5775 it names the
   account the purge is for and whether the host's purge completed,
   [cli](cli.md#google-disconnect-completion-5775)): from then on, a restart included,
   every call refuses `disconnected` and no Google request is sent, until a
   connect completes and removes it: last, once the new token and connection
   marker are in place, so a connect that fails part-way leaves Google
   closed. Admission reopens by itself only once a
   connect completed after the disconnect, which publishes a new connection
   marker; a grant put back by hand, or one that becomes readable again, never
   reopens it;
2. revokes the token file's grant at Google's OAuth revocation endpoint,
   unless Google already refused this grant's refresh (a readable kept
   record, or this process saw the refusal), which sends nothing. A kept
   record that cannot be read still restricts reads but proves nothing about
   the grant, even after a call already loaded it, so the grant is revoked.
   Without the token key the token cannot be opened, and the revocation is
   `failed` with the key's reason;
3. removes the token file and the home's other Google files whenever the home
   passes its placement check, even when the revocation failed or the key is
   missing, but never the kept disconnect, which then records how this step
   ended. It forgets what the host holds in memory from the account
   (transports, label lists, the tool catalog, search cursors, access tokens,
   refresh tokens Google issued in place of the stored one and the token
   reader's decrypted record; every refresh still running is aborted and
   stores nothing, one a reconnect displaced included, #5604). A gap marker held in memory because it could not be saved stays:
   it belongs to a marked chat, which step 5 deletes, refusing its later
   writes, or the owner keeps, whose record it still describes;
4. empties each store in `purges`. Read grants and the `google_call` audit
   events go whatever is kept; a kept chat's own answered reads, named items
   and gap marker stay with it, and so does its note rule record, so a whole
   mail it holds still asks before it enters a note. The `google_result` taint stays: it holds no
   value from the account, and a kept chat's later writes still ask. Every
   training confirmation for the disconnected account goes (#5547; every
   confirmation when the account is unknown), so a reconnect warns again and a
   kept chat's next turn asks before its model receives the chat's Google
   results; another account's confirmations stay. Since #5128 every row the
   Google write stores hold for the disconnected account goes, whatever chat
   it belongs to, a kept chat's included, since none is chat content: its
   inverses whatever their state or expiry (an `unknown` one, the record of
   what may have changed, included, so the chat's undo list no longer shows
   it), its session allowances and send locks, and its remembered approvals
   and sent-message digests in the host's ledger. They are matched by the
   address the kept disconnect names (since #5775: the token's, read before
   the token was removed, when this disconnect began over none kept; an
   earlier disconnect's otherwise, whatever token the home holds by now),
   lower-cased, as the write path keys them, and so are the training
   confirmations; when the account is unknown every row of each goes. Another
   account's rows stay. Every Gmail and Calendar write receipt in the
   governance log (`google_reversible_action` and `outward_action` with
   `action` `google_write`, including Calendar compensation) goes with every
   chat the owner does not keep, including previously deleted chats. A kept
   chat's receipts and other tools' outward actions stay unchanged. Since
   #5974 a receipt of a write or compensation admitted before this step is
   refused when it lands after it, a kept chat's too, so its write is not
   sent. The
   ledger's standalone inverses are `brain google disconnect`'s
   ([cli](cli.md#google-commands-additive-0460-4208)): a standalone write
   refuses the server's home (`host_home`), so each belongs to a standalone
   home's grant. Like every store, each
   runs after the disconnect is kept in the home, so one that did not finish
   leaves Google closed, a restart included, and the next confirm runs it
   again. A `google_call` line already being written when this step began
   cannot be recalled (#5604), and confirm neither waits for it nor empties
   `google_call_events` again (#5604): the audit store refuses it whenever it
   lands. Every line names the fence epoch its call was admitted in, and
   emptying `google_call_events` fences every earlier epoch in the same step
   (#5604), so no line of a call admitted before the disconnect is written
   after it. A model request's refusal at admission (`tool`
   `google_retained_history`), which no fence holds, names the epoch of the
   last purge, so its line is refused too when it was written before this
   step and lands after it, and kept when it was written after it (#5604);
5. deletes every marked chat the owner reviewed and did not keep through the
   [chat-deletion lifecycle](../http-api.md#explicit-chat-deletion-additive-3230), as the
   calling Google owner, each recorded as the disconnect's own before it starts
   (#5571), and continues each `unfinished` deletion under its own. Its
   operation key starts `google-disconnect:`, but that is a name only: any
   caller chooses its own key on `POST /api/chat-deletions`, and a deletion
   the disconnect did not record is never listed or continued. A kept chat's
   content is never rewritten and it keeps its mark; only its read grants and
   `google_call` audit lines go, as every chat's do. A chat marked by a call
   step 1 cancelled, after the owner's review, is not deleted: its result was
   withheld, and the next preview lists it.
   Since #5553 such a deletion takes its authority from the disconnect's own
   owner check, not from the caller's ordinary chat-deletion rights: at the
   moment of each delete, the caller must still be the host's Google owner (an
   owner login, or the ambient principal of a no-auth or Tailscale host), and
   it reaches a chat marked as holding Google data, whichever device or login
   of that owner made it. Ordinary chat deletion keeps its rule, so an ambient
   caller still cannot delete a chat outside a disconnect. Both checks run
   again when the deletion commits, so a caller whose Google ownership ended
   after the catalog's own check (a revoked owner login, a pruned ambient
   principal) deletes nothing and the chat is listed as `unauthorized`. A mark
   the commit cannot read refuses that chat as `unavailable`, as an unmarked
   one is, and records the cause as the governance event
   `google_mark_unreadable` (`read` `chat_deletion`,
   [governance events](../http-api.md#governance-event-kinds)); the next
   preview and confirm try it again.

Activity keeps no Google tool input or output (#5125), and in a chat that holds
Google data no subagent transcript, description or summary, no subagent
call's input, output or failure reason and no runtime failure text (#5537,
[Host Gmail tools](mcp.md#host-gmail-tools-additive-0460-4207)), so the purge
has nothing to remove there. Activity, like chat deletion, still keeps other
tools' input and output, which a model can write from mail.

The answer's `status` is `complete`, `revocation_failed` (every local step
finished, but the grant may still stand at Google) or `partial` (a local step
did not finish, the disconnect could not be kept in the Google home (`intent`
is `failed`), its purge's completion could not be recorded there (since
#5775), or a listed chat's deletion did not; preview and confirm
again). Since #5775, once every store in `purges` read back empty, confirm
records the host's purge complete in the kept disconnect; until it has,
`brain google connect` refuses `disconnect_unfinished` and stores nothing
([cli](cli.md#google-disconnect-completion-5775)), so nothing the purge left
becomes live again. `complete` needs every listed chat's cleanup finished. `revocation` is `{ state, reason,
manualStep }`, with `state` `revoked`, `already_invalid`, `already_revoked`,
`no_token` or `failed`; a failure names Google's account connections page in
`manualStep`. `token` is `removed`, `absent` or `failed`. `intent` is `kept`
when the disconnect is kept in the Google home, so Google stays closed after a
restart until a connect completes, or `failed` when it could not be written,
which makes the answer `partial`: then only the running host keeps Google
closed, and after a restart only the token file's removal does. `home` is `{
removed, failed }` with file names and error codes only. `stores` is `[{
store, outcome: "purged" | "failed" }]`. `unrecordedWrites` (additively,
#5756) counts cancelled Gmail and Calendar writes, including Calendar
compensations, that may have reached Google and still ran when the purge
began. Their outcomes are unknown. None keeps a `google_call` line, which
would outlive the purge. The host log names the count too. It is an upper bound (#5604): a write
counted here may later prove that its request never left, and still answers
`disconnected`. `chats` is `{ deleted, kept, failed
}`: `kept` entries are `{ sessionId, holdsGoogleData: true }`, because a kept
chat still holds its Google data, and `failed` entries are `{ sessionId,
reason }`, where `reason` is a lifecycle refusal (`unauthorized`,
`unavailable`, `busy`, `unsupported`, `stale`), an unfinished cleanup
(`partial`, `unknown`, `pending`; the next confirm continues it),
`unreviewed` (marked by a call the disconnect cancelled, after the review;
the next preview lists it), or `deletion_failed` when the lifecycle could not
run.

## Google training confirmations (additive, #5127)

The owner's "does not train on my data" confirmations (ruling 7, Nov 30 Q7:
warn and confirm per combination; [wire](wire.md#google-training-warning-additive-5127)).
The routes are internal UI transport for the Settings panel (#4218): the
[HTTP inventory](../http-api.md) classes them `I`, so their raw paths and
payloads carry no compatibility guarantee, while the authority rules below are
security properties. Each requires the brain's current Google owner. Every
answer is `Cache-Control: private, no-store`, the app's refusals before the
route included ([Google routes are private](#google-routes-are-private-5604));
missing authentication is 401, any
other principal is 403, and a storage failure is a scoped 503. HTTP creates a
confirmation in one case only (#4218): Settings gives a voice provider's,
because voice never shows the warning card. A model provider's confirmation
comes only from the owner's Proceed on a warning card.

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /api/google/training-confirmations` | none | `{ confirmations: [{ id, recipient, account, confirmedAt }] }` |
| `POST /api/google/training-confirmations/withdraw` | strict JSON `{ id: string }` | `{ withdrawn: boolean }`; malformed input is 400 |
| `POST /api/google/training-confirmations/confirm` (additive, #4218) | strict JSON `{ recipient, account }` | `{ confirmation: { id, recipient, account, confirmedAt } }`, the row as recorded and read back |

The voice confirmation is the owner's typed, on-screen confirmation in
Settings › Google, given for the account of the policy in force, and recorded
only for a verified connection: the host's credential is available and its
connected account is the policy's account, which is the account the request
names. The credential's check is asked for that account
(`GoogleCredential.status`), and the policy's account is read again after it,
so a policy that names another account by then records nothing. It records
the same row an accepted warning card records (brain, recipient, account, the
answering principal and the time), replacing an earlier one for the same
recipient and account, so withdraw and disconnect treat it the same, and the
next voice history assembly in a chat that holds Google results reads it.
Every refusal records nothing and answers `{ error, code }`; a refusal
because the credential is not available also carries `reason`, the
credential's own reason code (`GoogleUnavailableReason`):

| Status | `code` | When |
| --- | --- | --- |
| 400 | `invalid` | Not strict `{ recipient, account }`, or `recipient` is not a `GoogleTrainingRecipient` |
| 400 | `model_recipient` | `recipient.kind` is `model`: a model provider is confirmed only on the warning card |
| 409 | `account_mismatch` | `account`, as the mailbox parser normalizes it, is not the policy's account, or the policy names none, or names another by the time the credential's check answered; or the connected account is not the policy's |
| 409 | `google_restricted` | Google refused the connected grant as revoked: the account is restricted (#5124); `reason` |
| 409 | `google_disconnected` | No account is connected: the owner disconnected (#5571), or the home holds no token; `reason` |
| 409 | `google_unavailable` | The credential is not available for any other reason (for example `connect_incomplete`, `connection_marker_unreadable`, `token_unreadable`, `token_key_mismatch`, `probe_failed`); `reason` |

Authority is read again after the checks, with nothing awaited before the
write, so a principal revoked meanwhile records nothing (403). The same
request sent again after a withdrawal records the row again: the owner's
request is the consent, and nothing tells a replay from a deliberate new
confirmation.

`recipient` is `GoogleTrainingRecipient` (`@schlessera/brain-ui-sdk/tool-contracts`):
`{ kind: "model", backend, origin, billing, vendor }` or
`{ kind: "voice", provider: "gpt-live" | "gemini-live" }`. A model recipient
is identified by the backend, the exact origin the turn's host inference relay
reported forwarding to and the billing class of what that relay sent there
(`StartTurnRequest.inferenceRelayOrigin`, #5550): `subscription` or `api`, the
class of the credential its requests carried after configured header
precedence (#5573), never the owner's billing override nor a profile the turn
did not run;
`unknown` appears only on confirmations recorded before #5550. `vendor` is the provider-policy name of a
built-in first-party origin, for display only, and never part of the identity.
`account` is the Google account address as the mailbox parser normalizes it.
`confirmedAt` is epoch milliseconds. Confirmations are scoped to the brain and
listed oldest first; a stored row that no longer parses, or whose recipient no
longer matches its key, is skipped, reported in the host log and covers
nothing. A withdrawal deletes the row; the next Google call reads the table
again, so it applies to that call. An unknown id answers `{ withdrawn: false }`.
The host itself deletes a confirmation it was writing when the turn's model
recipient changed, or when the write or its read-back failed (#5573); one it
cannot delete stays listed and covers only the recipient it names. A Google
disconnect deletes every confirmation for the disconnected account (#5547;
[disconnect](#google-disconnect), step 4), so a reconnect warns again.

## Google settings (additive, #4218)

Settings › Google reads the section, checks Google's MCP endpoints and
proposes policy edits through these routes. They are internal UI transport:
the [HTTP inventory](../http-api.md) classes them `I`, so their raw paths and
payloads carry no compatibility guarantee, while the authority rules are
security properties. Each requires the brain's current Google owner: at
entry, again after the body is read and immediately before any network work
or write starts, and again before it answers. Every answer carries
`Cache-Control: private, no-store`, a refusal given before the owner check
(such as 415 for a body that is not JSON) or before the route runs
([Google routes are private](#google-routes-are-private-5604)) included;
missing authentication
is 401, any other principal is 403, and a failure is a scoped 503
`{ error, code: "unavailable" }`. The answer types are
`GoogleSettingsRead`, `GoogleEndpointCheckRead` and
`GooglePolicyProposalRead` (`@schlessera/brain-ui-sdk/protocol`).

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /api/google/status` | none | `{ account, endpoints, checking, policy, voice, refusal? }` |
| `POST /api/google/endpoints/check` | strict JSON `{}` | `{ endpoints }`; 409 `{ error, code: "google_unavailable", reason }` when it checked nothing or kept nothing |
| `POST /api/google/policy` | strict JSON `{ edit, baseHash }` | `{ turn_id, request_id, review }`, the pending review |
| `POST /api/google/policy/:turnId/:requestId` | strict JSON `{ approve: boolean }` | the review's `PolicyChangeReview` |

- **The status read never contacts Google itself.** `account` is the host's
  credential check (`GoogleCredential.status`, which reaches no network) for
  the policy's account: `{ state, reason, detail, email, connectedAt,
  scopes, write, policyWrites, revocation, disconnect }`. `scopes` lists every
  scope the grant holds or the policy needs (`{ scope, granted, needed }`):
  with Calendar on, the identity scopes and `calendar.calendarlist.readonly`,
  `calendar.events.readonly` and `calendar.events.freebusy` under
  `https://www.googleapis.com/auth/`. A broader grant accepted by that
  operation also satisfies its read requirement. Settings prefers an exact
  grant. Otherwise it lists the first covering grant under its own name,
  once even if it supplies several permissions, with `needed: true`.
  Only an uncovered read requirement produces a missing read scope row.
  Calendar also needs an explicit `calendar.events` grant if any Calendar
  write is permitted by the irreversible mode and operation overrides.
  The account's `write` and `policyWrites` fields remain Gmail-specific.
  Gmail independently needs
  the mail read and identity scopes, and Gmail's write scope when
  some write operation's mode is not `deny` (`policyWrites`); `null` when the
  token could not be opened. `write` is whether the grant holds the write
  scope (#5518). `revocation` and `disconnect` are as `/api/status` reports
  them ([Google availability](#google-availability)); `disconnect` here adds
  `manualStep` (additive, #5599): for a `cause` of `revocation_failed`, the
  same words the disconnect's answer gives for ending the grant by hand,
  otherwise `null`, and leaves out `purge`. An `ended` record means its steps in the Google home
  ended, not that the purge of the host's stores and chats did. `endpoints` lists the
  Workspace MCP endpoint of each service the policy in force turns on
  (`{ service, url, state, reason, missingTools, incompatibleTools, checkedAt }`) as the last
  check found it, `unchecked` until one ran. `checking` is whether a check is running.
  `policy` is the policy file's `google` block as Settings edits it (`{ path,
  hash, valid, enabled, account, services, modes, operations, sendTo, invite,
  hiddenLabels }`, every operation in catalog order with the class whose mode it
  follows, `base`, and its override; a trash's is `irreversible`, though a
  restorable one is reversible, #6003). `voice` is `{ account, providers }`: the policy's account as the
  voice check looks it up, and the live voice providers this host offers that
  a confirmation can name.
- **A status read starts the endpoint check by itself** (additive, #6014),
  once per change it sees since the Google owner's last read: a service the
  policy in force turned on, or the account becoming available (a connect).
  The first read in a process counts each turned-on endpoint no check has
  answered there yet. It starts the check under the reader's authority, as
  **Check again** would, never while a check runs, and does not wait for it:
  the answer is what the host knew before it, with `checking: true`. A read
  that sees no change starts nothing, a running check that lists an endpoint
  settles that endpoint's change, and a check that fails or refuses is not
  repeated until the next change.
- **In local mode nothing asks Google until the repository is trusted**
  (additive, #3136), nor once another directory took its place. The status read
  then carries `refusal`, the `CapabilityRefusal` the refused routes answer
  ([local mode](#local-development-mode-additive-3136)). `policy`, `voice.account`
  and what `account.scopes` and `account.policyWrites` say of the policy are only
  what its file says. `account` is read without comparing it with the policy's
  account, every endpoint is `unchecked` whatever an earlier check found, and the
  read starts no check. The endpoint check and the voice confirmation answer 503
  with the same refusal. Trust is read again after the body, before each request
  leaves and before the answer, so a check that was running stops, keeps nothing
  and answers the refusal. Withdrawing, revoking and the disconnect stay open. A
  hosted server never sends `refusal`.
- **The endpoint check** lists each turned-on endpoint's tool catalog once
  (`tools/list`, compared with the allow-list as `brain google status
  --catalog` compares it, `checkGoogleMcpCatalog`,
  `packages/common/src/google/mcp/client.ts`, keeping nothing), never a mail
  read and never a tool call; an endpoint the policy names twice is checked once and
  answered in one row. A policy that turns no endpoint on answers
  `{ endpoints: [] }` without reading the credential. One check runs at a
  time per host: a request while one runs joins it and gets its answer. It
  first reads the credential's own check, and while that is unavailable
  (restricted, disconnected, not connected), or when the policy names no
  account (`account_missing`), it sends nothing and refuses with the reason.
  Each `tools/list` request is sent at most twice: once, and once more after
  a transient failure (a timeout or dropped connection after it left, HTTP
  408 or 5xx, or a token Google rejected that the credential then
  refreshed): the transport's own retry for reads, unchanged. A catalog Google answers in
  pages is listed page by page, at most 33 pages, so one check sends one
  endpoint at most 2 requests per page: 2 for a one-page catalog, 66 at
  most. Each request first asks the credential for a token.
- **The check runs under the disconnect fence** ([disconnect](#google-disconnect)),
  as one of the tools host's calls: while a fence stands it refuses
  `disconnected` before it asks for a token, whatever the credential answers;
  a fence raised while it runs aborts it, so no further token is asked for
  and no further request leaves, and at most a request already on the wire
  completes. Host shutdown aborts it the same way and refuses a later one
  (`shutting_down`). It sends a request only while some owner it answers is
  still the Google owner, asked before each request's token and again as the
  request leaves. A check the fence, shutdown or lost authority stopped keeps
  nothing it found: the endpoints keep their last check.
- **Each endpoint's answer** is `answered`, `not_answered` (a connection
  failure, a timeout, a server error, or an answer that is not a catalog) or
  `refused` (the endpoint or the credential refused the request), with the
  host's own reason code (`http_403`, `transient_http`, `catalog_shape`, …);
  no Google text is copied into the answer. `missingTools` (additively,
  #5599) is, for `answered`, every allow-listed tool the catalog lacks, in
  allow-list order: absent from `tools/list`, listed twice, or listed in a
  shape the host's catalog reader drops (`catalogMissing`,
  `packages/common/src/google/mcp/tools.ts`), so no call can use it; `[]`
  when the catalog offers them all, and `null` for any other state, whose
  catalog was not listed. `incompatibleTools` (additively, #5604) is, for
  `answered`, those of `missingTools` the catalog does list, in a shape the
  host does not accept (their input schema no longer takes what the host
  sends, or the tool is listed twice), in allow-list order; the rest of
  `missingTools` are absent from `tools/list`. It is `[]` when there are none,
  and `null` for any other state. Live tools the allow-list does not name are
  never reported. The names are the allow-list's own, never Google's
  text. The status read keeps the last check's lists.
- **Policy edits** never write policy. `edit` is the complete new value of
  one key (`GOOGLE_POLICY_EDIT_SCHEMA`, `@schlessera/brain-ui-sdk/tool-contracts`):
  `{ modes }` (all three class modes), `{ operations }` (the whole override
  map with an empty map removing the key), `{ send_to }`, `{ hidden_labels }`
  or `{ invite }`, each passing the policy schema's rule for its key.
  Since #4227 the status response includes `policy.invite`, the complete
  `google.calendar.invite` list. The `invite` edit replaces that list alone
  through the same review. An empty list authorizes no invitations. `baseHash` is the policy hash
  the owner saw (`null` for no file). The host replaces only the `google`
  block's lines of `context/policies/governance.md` and hands the complete
  file to the existing policy proposals, as Settings › Apify does
  ([Apify settings](../integration-contract.md#apify-settings-policy-edits-and-spend-for-the-owner-additive-0450-3163)).
  Nothing changes until the proposing owner approves that exact review; only
  an approval writes it, inside a `user` journal window. A repeated or late
  answer reads the recorded outcome and never writes again, and a lost one is
  reconciled read-only through `GET /api/policy-proposals/:turnId/:requestId`.
  A refusal answers `{ error, code }`: 400 `invalid` for a body or an edit the
  schema refuses, 409 `stale` (the policy changed since it was read),
  `unchanged`, `busy` (too many open reviews) or `not_authorized`, 422
  `unsupported_layout` or `policy_invalid`, 404 `not_found` for an unknown
  review.
