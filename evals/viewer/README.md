# Recorded evidence viewer

[Launch, stop and export locally](../README.md#viewing-recorded-results).
This read-only inspector has no public API. The browser bundle contains the
explorer and figure code. Building a page validates its referenced files and
the excerpt from its recorded decision. Restart to pick up new evidence.

## Internal page format v1

The HTML and JSON share one model. Keys in each JSON object are sorted.
The page links the equivalent document in its head and footer.

| HTML | JSON | Contents |
| --- | --- | --- |
| `/` | `/index.json` | `schemaVersion` and `scenarios` with title, purpose, decision, status, latest validated completion, veto and pending counts |
| `/<id>/` | `/<id>.json` | One scenario with all evidence and its definitions |

A detail page contains these fields.

- `id`, `title`, `purpose`, `adoption` and `decision` identify the scenario
  and quote the original record. `sets` lists the harness, tests, case files,
  invocation and requirements for each issue. Missing metadata is null.
- `runs` follows the [normalized records](../README.md) with observations
  omitted and `group` and `current` added. `groups` links run IDs to their
  selected current ID or null. Unknown identities stand alone. `exclusions`
  explains unusable and repeated evidence. An absent completion time cannot
  establish recency.
- `definitions` describes each selectable metric including its issue, unit,
  denominator, scale and preference. `safety`, `status`, `pending`, `vetoes`
  and `limits` accompany the measurements. Counts of unresolved reviews
  include tuning and held-out examples. Scores use their stated split.
- `provenance` gives the immutable commit, repo path, checksum, byte count,
  git command and a local raw JSON link per source. `/raw/<run-id>.json`
  uses the first arm's ID for the structured file. It holds the original bytes
  unless `withheld` is above zero. Then each tool input reads `[withheld]` and
  the git command and checksum still identify the original. `limits` lists every
  limitation, exclusion and isolation finding that the file records about itself.
  `observedModels` names models recorded for a whole file. Where a
  separate review applies, `review` identifies its judge, path and SHA-256.
  `/raw/<review-sha256>.json` holds its verdicts, remaining keys and rescored
  splits. The charts use the verified rescore and retain unresolved warnings.

A page or raw copy with an absolute host path stops the build. Relative paths
and URLs stay.

An excluded run keeps its own values and denominators in the table and CSV.
Only the plot omits it.

Safety disclosures include the ambiguous-band leak count and its own
denominator. They remain outside the axis selectors. The import candidate
label names its summary generator in charts, tables and exports.

On loopback the explorer stores its selection in `view`, `x`, `y`, `xs` and `ys` URL
parameters. A local file keeps the current selection in memory, including
through a change of orientation or theme. With X set to None, the selected metric runs horizontally, so
its better direction points left or right. Export view offers the selected
figure, table or view JSON with
its paired observations, exclusions and axis settings. These downloads are
separate from the page JSON. No download changes evidence or runs a model.

For the isolation check, run `bun evals/viewer/check-public.ts` after the
[public site build](../../website/README.md). Nothing in the site imports
the inspector.
