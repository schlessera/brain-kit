# Gmail tool results need no observation of their own

**2026-12-13, [#6042](https://github.com/schlessera/brain-kit/issues/6042)** (Gmail writes,
[#6017](https://github.com/schlessera/brain-kit/issues/6017), under
[#4201](https://github.com/schlessera/brain-kit/issues/4201)). Adds the six Gmail tools to the host bridge reads of
[governed-writable-workers.md, "Per-result observation schedule"](governed-writable-workers.md#per-result-observation-schedule--2026-10-25-2834)
(#2834). The schedule, its proof conditions and the Claude finding
([#2875](governed-writable-workers.md#claude-tool-execution-evidence--2026-11-15-2875)) are unchanged.

## Decision

- **A Gmail call proven to have run in the host's handler is a read.** `brain_google_gmail_search`, `_read`,
  `_modify`, `_trash`, `_draft` and `_send` are listed with the other host bridge reads
  (`export function toolObservation`, `packages/ui-server/src/brain/tool-observation.ts`). With `host_bridge` evidence,
  no other call running and no active turn marked, its result takes no hold and starts no observation, and it does not
  mark its turn (`toolEnded(turnId: string, toolUseId: string)`, `packages/ui-server/src/brain/turn-journal.ts`).
- **"Read" means the brain root.** The four writes change Google and host-private state, never the brain root.
- **Names without evidence stay unproven.** Pi reports nothing for a worker with extensions loaded. Claude reports
  nothing for any call, and `mcp__brain-ui__brain_google_gmail_*` is not listed, so evidence reported for that name
  proves nothing (#2875). A Claude turn's Gmail results are observed as all its results are.

## Why each qualifies

The path is the same for all six. Pi's worker forwards the call as a `bridge` RPC (`rpc("bridge", tool.name`,
`packages/ui-backend-pi/src/worker-tools.ts`) and waits for its answer. The host runs it (`async function bridgeCall`,
`packages/ui-backend-pi/src/worker-rpc.ts`) through `handleGoogleTool`
(`packages/ui-sdk/src/server/bridge-tools/google.ts`) into the Gmail host (`export function createGoogleToolsHost`,
`packages/ui-server/src/google/host.ts`). It takes no lock and reports no file phase, so the call proves `host_bridge`
(`export function provenToolExecution`, `packages/ui-backend-pi/src/worker-session.ts`). No Gmail name reads the
index (`export function readsIndex`, `packages/ui-server/src/brain/index-batch.ts`), so no index barrier writes
`.brain-index/` before it. The worker runs nothing after the answer.

| Tool                        | What it writes                                                                                                                                                                                                          | Where                                    | What outlasts its result                                                | Verdict |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------- | ------- |
| `brain_google_gmail_search` | Read approvals and grants, training confirmations, the chat's mark, the note rule's record, the `google_result` taint, mail names, the audit line; cursors in memory; a revocation record when Google refuses a refresh | UI database; Google home                 | An audit line's approval correction; a read grant's withheld-mark retry | Read    |
| `brain_google_gmail_read`   | As search                                                                                                                                                                                                               | As search                                | As search                                                               | Read    |
| `brain_google_gmail_modify` | Google; as search, plus write state, allowances and the undo inverse                                                                                                                                                    | Google; UI database; ledger; Google home | A host-state cleanup retry, never a Google request                      | Read    |
| `brain_google_gmail_trash`  | As modify                                                                                                                                                                                                               | As modify                                | As modify                                                               | Read    |
| `brain_google_gmail_draft`  | As modify, plus the draft's send lock                                                                                                                                                                                   | As modify                                | As modify                                                               | Read    |
| `brain_google_gmail_send`   | As modify, plus the send digest in the ledger                                                                                                                                                                           | As modify                                | As modify                                                               | Read    |

**Every place is outside the brain root.**

- The UI database and the journal database beside it are refused inside the brain at boot
  (`export function assertOperationalStateOutsideBrain`, `packages/ui-server/src/brain/operational-state.ts`).
- The ledger refuses a path inside the brain (`export function googleLedgerPath`, `packages/common/src/google/ledger.ts`).
- The Google home is refused when it overlaps the brain (`home_overlaps_brain`, `packages/ui-server/src/google/home.ts`),
  and the credential checks this on every use (`function gate()`, `packages/ui-server/src/google/credential.ts`). The
  host writes only its revocation record there, never the token file (`export function writeGoogleRevocation`,
  `packages/common/src/google/token/revocation.ts`).

The only brain file a write touches is the policy, which it reads as data and runs no repository code for
(`export function governancePolicyReaderFor`, `packages/ui-server/src/brain/governance-policy.ts`).

**What outlasts a result runs on the host and writes only host-private state.**

- The write engine retries host-state cleanup (`const retryCleanup`, `packages/ui-server/src/google/write-engine.ts`).
- The read grants retry a withheld mark (`retryTimer`, `packages/ui-server/src/google/read-grants.ts`).
- An approval withheld after the line is written gets an audit correction (`callScope.approvalWithheld`,
  `packages/ui-server/src/google/host.ts`).
- Undo is the owner's later action, not the tool's (`export function createGoogleUndo`,
  `packages/ui-server/src/google/undo.ts`).

## What would reopen this

A Gmail tool that writes into the brain root (an attachment saved to a note, say) leaves the reads, and so does one
that reads the index or starts work that runs in the worker. A new Gmail tool is unproven until it is argued here.
`packages/ui-server/tests/tool-observation-schedule.test.ts` checks the list against the contract's tool names.
