# Evaluation cases

`cases/<issue>-<slug>.json` holds the authored Odysseus cases of an open
[#838](https://github.com/schlessera/brain-kit/issues/838) candidate: each
case's id, split, inputs and expected labels, exported once from the retired
spike harness named in its `source` field. The files carry data only, with no
harness, freeze or receipt; a candidate's lean harness reads them and adds the
cases it is missing.

## Other models

Each harness's current-path arm accepts `EVAL_CLAUDE_MODEL` (default
`claude-sonnet-5-5`). A non-default model reuses the stored Jev, floor and
baseline rows from the Sonnet results and writes
`results-<model>-<date>.json` beside them. 839 and 1416 also accept
`EVAL_CLAUDE_EFFORT`. The Haiku 5.5 reruns of 2026-10-11 are summarized in
[the Haiku investigation](../docs/investigations/haiku-5-5-current-path-investigation.md).
Use the [model matrix](#model-matrix) for new comparisons. The older
per-harness commands retain their original file and control conventions.

## Recorded evidence

Keep each compatible structured run beside its scenario. Follow the
[retention and current-selection decision](../docs/decisions/eval-results.md)
before superseding a configuration. Raw model and tool transcripts stay
outside Git.

## Find a scenario

Open the [generated index](INDEX.md). Each scenario owns one `manifest.json`.
Every case set identifies its issue, cases, harness, offline tests and original
results by repository-relative path. Shared and historical inputs retain their
cited paths, including the product fixture for #3452. Test files stay in the
[on-demand experiment tier](../docs/decisions/experiment-release-decoupling.md).
#3434 and #4090 have separate sets. The manifest hashes the inputs on disk.
A result's commit identifies its checked-in bytes, which can differ from the
source revision measured. Keep both identities.

Run `bun evals/catalog.ts --json` to validate and inspect all manifests.
Regenerate the index with `bun evals/catalog.ts > evals/INDEX.md`.
Register new structured files explicitly after reviewing their contents.
For a superseded configuration, first publish an append-only archive bundle
with original paths, provenance and checksums, then fetch the archive ref.
Run `bun evals/catalog.ts --archive <result-path> <full-archive-commit>`
for each result before replacing its local reference with a pinned link.
This verifies reachability from the fetched archive and checks the exact
bytes of the result and any attached review at the same commit without
deleting anything. Keep local evidence on any failure.

## Normalized results v1

`bun evals/results.ts` emits stable JSON, one record per source file and arm.
The SHA-256 ID binds the immutable bytes, case-set issue, arm and any
applied review checksum. Frozen controls retain their original IDs. Source
pointers on observations resolve against that exact file. The projection
retains case, split and repetition where available. #4090 includes aggregate
repetitions where individual rows are unavailable. A file's collection date
may come only from its name. A date alone cannot establish completion time.

The identity distinguishes declared fixture hashes from measured revision,
requested model and effort from observed values, and source from recording
commit. Unknown fields are null. A missing effort means default or unrecorded,
never an observed level. For #1416 the [pinned harness](https://github.com/schlessera/brain-kit/blob/603234122c1d29fe338df806b4baf7ebd6a7877b/evals/1416-interpreted-briefing/measure.ts)
names the original Sonnet and Haiku requests. The adapter records that pin
in `requestSource` separately from per-row `reportedModels`. Its hybrid arm
names the Haiku writer as `model` and the Jev selector as `selectionModel`,
so replay finds it by either one. Model lists recorded for a whole file stay
under `evidence.observedModels`, keyed by field. A usage list
cannot establish a unique responder. Unknown identities stay separate. Reused arms
remain inspectable and contribute no new measurement. The #850 rerun also
changed the summary step of the candidate. #1593 reuses routing but
measures the candidate's tag pass again. Its tag model and call count travel
with that arm. Its 57 routing answers on the older #839 inputs form the
separate `routing-839` arm with their own split and denominators. They are
earlier inputs, not new held-out evidence, and the Haiku file reuses them. #847's isolated verification is a separate single repetition
with its own observation pointers and no agreement measure. Pending counts cover distinct
reviews across both splits per arm. They cannot establish safety.

The adapter defines each held-out metric, units, denominator and display
preferences. Tag precision counts predicted tags and recall counts expected
tags. The #4090 ambiguous band and whole split retain separate denominators.
Safety includes job-fit dealbreaker and must-have misses. A boolean alias
veto counts once per affected arm, separately from its false merges. A missing count is
unknown. An invalid answer inside a scored run stays in its denominator.
A whole invalid or partial run cannot be plotted or selected. Selection
checks the case and split inventory against the pinned control for every
repetition, including separate handling for field and aggregate counts.
The coverage digest binds the complete normalized run, including identity,
kind, status, timestamps, observations, metrics and safety outcomes
to their evidence. Selection rejects conflicting IDs and compares completion instants
then lexical IDs within the full identity. Legacy records without completion
times remain inspectable without a fabricated current pointer.

### Registering a new measurement

A complete `--live-scenario` comparison writes a private v2 report with
UTC completion times and a separate `measurement-<sha256>.json` v1 file
per target and effort. The latter groups all repetitions, hashes the
private target settings and measurement name, and omits raw CLI traces.
It refuses an absolute host path or a tool input anywhere in the evidence and
names its location. The private report stays complete.
Each completion time is recorded once with the cell receipt. Resume
retains that time. The latest repetition sets the arm completion time.
Interrupted comparisons, wire probes, stubs and replay create no such files.

Review the structured files for leakage, provenance and score coverage
before retaining any. Keep the plan, ledger, private report and diagnostic
files outside Git. Put each approved measurement beside the scenario and
commit the bytes, then add its repository-relative `path`, full recording
`commit` and `sha256` to the case set's optional `measurements` array.
Keep the original `records` and compatible measurements. Regenerate the
index and run `bun evals/results.ts` before using the viewer. Registration
does not change the implementation fingerprint. The commit must hold the
exact bytes at that path and stay reachable: use the squash on `main` or the
archive described above, not a branch commit that a squash drops. Discovery
compares both when the history is present and refuses an unknown commit in a
complete clone. Index generation needs the complete history. A shallow clone
can still open the viewer, which then reports the pins as unverified. The loader checks pins,
case sets, repetitions, provider receipts and denominators before selection.
Classifier imports rebuild requests in session order, validate answer shapes,
reconcile individual HTTP attempts and re-score at the frozen settings.
Current-arm imports refuse the same invalid, leaked or failed rows as the
runner. They rebuild each row's checks from its recorded answer, changed
files and the pinned fixture, then repeat the scenario's own scorer. A
submitted summary or pending count that differs is refused. The scorer runs
once more over all pooled rows, which also yields agreement for two or more
repetitions. A check that needs the deleted disposable tree stays as
recorded and may not contradict the rest of its row.
A missing input, a gate fallback and an ordinary decision remain distinct.

Supply the measured source commit as the plan's full 40-digit `revision`
for compatible comparisons. A label alone leaves the commit unknown. The
measurement name distinguishes independent runs, outside the grouping key.
Classifier effort is unsupported. Effective subscription effort and a
unique CLI responder remain unknown, so those run identities stay separate.
Each policy preset is its own arm. The extraction and policy adapters retain
both the requests actually dispatched and their scenario scoring denominators.
Unjudged briefings have a collection count only. Pending summary judgments
cannot certify full correctness.
For #850 the raw type uses the recorded pre-gate choice or the reported
type. Distinct nonempty summaries within each case share one pending
review across repetitions and retain all source pointers.

## Model matrix

Use an external output directory. With a plan like this in an external JSON
file, `bun evals/matrix.ts --replay <plan> <directory>` looks up matching
recorded arms without credentials or network. A match is a reference to
an existing observation. It is never a new independent measurement.
Registered arms match the plan's full target digest, protocol, rubric,
revision, runtime, local implementation, effort and execution settings.
The stored external CLI fingerprint travels with the reference. Legacy
archives lack target fingerprints and are labelled separately. Adding or
removing a registration changes the replay cache for that case set only.

```json
{
  "issue": 839,
  "measurement": "ithaca-replay",
  "revision": "recorded",
  "protocol": "capture",
  "rubric": "routing",
  "targets": [
    {
      "provider": "typesafe",
      "endpoint": "https://api.typesafe.ai/v1/systemone",
      "credentialEnv": "TYPESAFE_API_KEY",
      "model": "jev-1.13.0"
    }
  ],
  "repetitions": 3,
  "concurrency": 1
}
```

Add targets and optional `efforts` to take their Cartesian product. Omission
selects only `default`, whose effective level remains unknown. Select `max`
explicitly. Change `measurement` for a new independent run. The matrix
binds each attempt to its parameters, fixture and harness hashes, runtime,
source revision and stored evidence. It resumes identical complete cells
only. Read the report at the printed path for incomplete and skipped cells,
client outcomes, physical requests, retries, model versions and token counts.
Optional target `price` holds `inputPerMillion` and `outputPerMillion` in USD.
A missing price or incomplete usage leaves cost per thousand calls unknown.

The report keeps the recorded arm ID, evidence digest, case-set digest and
JSON pointers for the selected repetition. Its metric and pending fields
describe the original whole arm. Repetitions never become additional
independent measurements. Requesting a comparison that was never recorded
reports `unavailable`. The two #3445 variants are separate. Set `variant` to
`with-diff` for the one with source diffs, or omit it for the original.

To exercise provider dispatch offline, set the plan's issue to `3452` and
run `bun evals/matrix.ts --dry-run <plan> <directory>`. The same command
works on `3445` with either variant. It passes stored Jev responses through
the classifier client for the selected repetition, up to three. Every
target gets the same recorded observations, even if it requests another
model. The report says `scenario-stub` and keeps the actual answering
model. Request counts and durations in this mode describe local calls to
the stub. Never cite this as provider compatibility, latency or cost proof.
For `922` no model has answered yet, so its dry run answers from the labels
as `label-stub` ([answer blocks](922-answer-blocks/README.md)).

With separate approval, `--live-scenario` takes the same arguments and
uses the configured provider for each held-out request. For #3452 it
replays the recorded product requests through the client, applies the
shipped policy to all three frozen presets and retains cases without
prerequisites in the denominator. For #3445 it uses the authored case state,
original question and frozen floor, with optional computed diffs. The
scores report accepted, unsafe, unavailable and correct counts. Correct
means safe acceptances for #3452 and correct labels for #3445. The runner
keeps structured answers and request hashes. It does not regenerate or
recalibrate controls.

For #3434 and #4090, select the pinned TypeSafe judge, with default effort.
The same dry run rescores the archived choices and confidences, without
inventing the missing probability distributions, token usage or timings.
Live dispatch asks only about held-out calls that reach the judge. #3434
uses its frozen thresholds and floor with the original core client. #4090
uses the shipped classifier, judge, floor and single-attempt server client.
These denominators differ. #3434 scores every held-out call. #4090 scores
the held-out ambiguous band. Correct counts matching bands, accepted counts
admissions and unsafe counts admitted extraction calls. A wrong responder
or missing answer stops the run before publishing scores.

For the eleven subscription scenarios use a target with provider `claude`,
endpoint `https://api.anthropic.com`, credential variable
`CLAUDE_CODE_OAUTH_TOKEN` and the explicitly authorized model ID. Use
`--dry-run` to validate the full case list against the archived current
arm without launching a model. This reports the case IDs and immutable
control references as a plan, with no measured rows. Set `timeoutMs` for
a whole CLI invocation, which can include many agent turns.

With separate permission and the shared limits below, `--live-scenario`
launches the existing skill or prompt in disposable brains. Even the original
model measures only the current arm. Each repetition is isolated and includes
the reviewed tuning and held-out cases. The original arms, floors and label
checks remain pinned. #845 and #849 require the independently installed
product tree in an external `EVAL_RUNTIME` as described in the
[extraction harness](849-candidate-extraction/README.md). Use a new measurement
and revision for any change of source, installed product, CLI or protocol.
The implementation digest binds Bun's revision, product sources (including
the briefing generator), skills, package metadata and lockfile, plus the
external runtime sources, lockfile and resolved executable bytes when used.
For #845 the runner links the configured jobs module to that installed copy
and refuses a tree whose own workspace links point elsewhere. No shim or
harness may install a package automatically.

#843, #844, #846 and #847 give the CLI open file or shell tools. Each of
their sessions runs in a [Bubblewrap](https://github.com/containers/bubblewrap)
namespace with one brain at a neutral path, read-only product sources and
installed packages, the system directories and the CLI and Bun executables.
The home and temporary directories are empty for every invocation. Case
files, goldens, results, the ledger, harness state and other runs have no
path inside. This needs `bwrap` on `PATH`, permission for unprivileged
namespaces and a CLI installed as one self-contained executable. Without
them the run is unavailable and reserves nothing. The provider still needs
network access, so this does not stop a tool from fetching public files.
The other subscription harnesses use the CLI's restricted mode, its own
sandbox or an exact permission list, which cannot nest inside a namespace.

The runner rechecks external inputs between repetitions. Use a fixed,
independently installed tree and immutable CLI throughout the run.

The `current` field includes structured observations, available held-out
scores, source and control IDs, and a separate list of CLI invocations.
A completed collection can still require semantic reviews. Capture losses
retain the mechanical vetoes. Generated import summaries and interpreted
briefings await separate review. Single repetitions establish no agreement.
The report records the requested effort and leaves observed effort unknown.
It keeps every reported model, without assuming that a list of models names
one responder. Subscription latency and token counts describe CLI invocations.
The CLI does not reliably expose underlying request or retry counts, so both
and the per-request cost remain unknown.

Subscription work uses one CLI process at a time and holds an exclusive
lock beside the same usage ledger across runs. Verify the shared subscription
is available with overage disabled before setting
`EVAL_SUBSCRIPTION_STATUS=available-no-overage`. Include the verified prior
`subscriptionCalls` for the issue in the ledger. Supply the cumulative
authorized invocation ceiling across the subscription in
`EVAL_SUBSCRIPTION_LIMIT`, including earlier usage. Each invocation reserves
one call and its conservative `maxAttemptUsd` bound. The runner reads
session events as they arrive and kills a session on the first overage or
rejected limit, before its next agent turn. An overage, limit, invalid
reply or failed reservation also stops all later dispatch. Inspect any unresolved
reservation or abandoned lock against the provider account before retrying.
Never clear charges to allow a rerun. No API billing fallback is available.

Only with separate permission, `bun evals/matrix.ts --live-wire <plan> <directory>`
performs the #919 transport check, one choice and one noul through each of
the core and server clients. This probe uses a fixed fictional voyage and
does not measure scenario quality. TypeSafe uses `TYPESAFE_API_KEY`. For
`workers-ai`, supply the approved per-model Workers AI endpoint in the
external plan, `CLOUDFLARE_API_TOKEN` and the selected `clef` or `clef-flash`
ID. No provider defaults to a different target. Missing credentials skip a
target. Never commit a private plan or its report.

For live work, verify the [standing limits](https://github.com/schlessera/brain-kit/issues/838#issuecomment-6025723682),
model and issue scope first. Supply `EVAL_AUTHORIZED_ISSUE`,
`EVAL_AUTHORIZED_MODELS` (comma-separated), a conservative positive
`maxAttemptUsd` per target and one shared external `EVAL_USAGE_FILE`.
It is a newline-terminated JSONL ledger of `issue`, `model` and `usd` amounts
for **all** prior charges, reviews and outstanding reservations. Never
initialize a fresh allowance for a rerun or substitute zero for unknown
charges. Missing, incomplete or unverified history precludes a live run.
The runner enforces $10 for each extraction study (#3434 and #4090),
$15 for other issues and $150 across the pool. Live HTTP dispatch requires
runtime pricing. Neither HTTP client supports a provider-enforced output
limit, so targets with a positive output price cannot dispatch. Use zero
only for verified unbilled output. The reservation must cover one input
token per UTF-8 byte. Missing billable usage stops even a retry. #4090
also retains its state-plus-2,000 bound and always requires input usage.
A known excess debits the ledger and stops
the run. No incomplete attempt gets a refund. Keep one live run at a time
and reconcile unknowns against the account before restarting.

The Workers AI URL must end in exactly `/ai/run/<model>` for the authorized
target. Live responders must match that model. The probe checks every
question, choice probability distribution, confidence and noul range for
both clients. Failed responses keep model, latency and individual physical
attempt receipts. If any attempt lacks token counts, the corresponding totals stay unknown.

## Cross-family review

Run `bun evals/judge.ts queue <judge-model> <external-dir>` to reproduce the
original capture and summary queue, including items subsequently reviewed.
Use the review records' `remaining` keys to identify unresolved items.
The command reads only verified structured
files. The capture rubric follows the [original](../docs/decisions/smart-capture.md)
and [routing-only](../docs/decisions/routing-only-capture.md) decisions.
Summaries use the exact rubric in the result. Each queue entry binds the
author and versioned GPT-family judge, rubric, source, structured input and
all row references. Identical summaries within a case share a verdict.

Only a separately authorized review under the original scenario and shared
limits may supply answers. Reserve each attempt, including retries, in the
shared usage ledger. No command here contacts a model. Keep the queue outside
Git. Return an array with each entry's `binding` fields at the top level, a
nonempty `reason`, and `verdict` with `kind: "capture"` and boolean
`contentLoss`, or `kind: "summary"` and booleans `supported` and `complete`.
Omit failed reviews. Apply the cumulative file with
`bun evals/judge.ts apply <judge-model> <external-dir> <reviews.json>`.
Inspect the content-addressed overlay, source pin, verdicts, remaining IDs
and recomputed scores before recording it. Duplicates agree or fail.
No-write and old-body losses survive semantic passes. Neither command
modifies a prior result, changes an adoption decision or promotes pending
work to evidence of safety.

The [Haiku review](../docs/investigations/haiku-5-5-current-path-investigation.md#cross-family-review)
records 250 verdicts in six files beside the original results. Each
manifest's `review` pin identifies the judge, path and SHA-256. Import
reconstructs the bindings and recomputes every affected split before
accepting the stored scores. The original measurements keep their raw
pending flags. Normalized records, recorded matrix replay and the viewer
show the rescore. A review adds no independent measurement.

Run `bun run test experiments/eval-judge.test.ts` to reproduce the queue
and rescore digests offline, including duplicate and reordered verdicts.
The unresolved #850 tuning summary remains provisional.

## Viewing recorded results

Run `bun run evals:view` and open the printed loopback URL. The OS assigns
a port to each launch. Ctrl-C or SIGTERM stops the foreground listener.
Restart to refresh the snapshot. Browsing and downloading use no provider,
keys or subscription. Measurement commands on detail pages are references
only and require separate authorization.

For an offline copy, use `bun run evals:view --export evals/.viewer-export`
with an empty directory and open its `index.html`. This directory is ignored
by Git. Keep exported evidence local and outside the public website.
See [viewer routes and internal page JSON](viewer/README.md).
