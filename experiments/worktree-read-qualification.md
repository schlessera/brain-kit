# Writable worktree read qualification: delivered lines, not paths

This is the qualification for [#3614](https://github.com/schlessera/brain-kit/issues/3614), done on 2026-12-14 against main `4da2bd9adf`. It records a time-boxed experiment and the boundary it found. It does **not** approve a production trust exemption, and none is enabled. Production repository trust stays immutable-only ([#3615](https://github.com/schlessera/brain-kit/issues/3615); `docs/decisions/session-safety-reviews.md`) until the follow-up below is built and proven.

## Question

Can the host prove that what a worker read from its writable worktree is the trusted acquisition's content? The proof has to hold at the actual read boundary, with no gap between checking and using, and against edits, copies, merges, generated files, refresh, links, mounts and nested repositories.

## Answer

The answer is yes for one narrow shape of read. Path, root, remote or HEAD lineage never qualifies.

**Rejected: lineage.** Trusting a worktree path because its checkout's root, `origin` and `HEAD` match a trusted acquisition fails the first criterion. In the fixture, a tracked file is overwritten with untrusted text, and the root, remote and HEAD all still match. Every input to that rule is worker state.

**Qualified: delivered bytes.** The host compares the lines a completed file-read tool *delivered* with the regular blob that the host's own acquisition holds at the named path and commit.

- It reads no worktree file. So a write before the read is caught as a mismatch, and a write after the read cannot change the verdict.
- There is no check/use window. The bytes checked are the bytes the model received.

The algorithm, in `verifyDelivered` (`experiments/worktree-read-qualification.ts`), refuses in this order:

1. A file the user marked untrusted.
2. No host acquisition mapped for the worktree. This covers host loss, restart without the mapping, and an unknown root.
3. A tool other than a line-for-line file read (`Read`, `read_file`). `Grep`, `Glob`, `Edit`, shell and brain tools return derivations, not the file.
4. A rendering the host cannot turn back into exact lines: truncated lines, a binary, image or PDF view, a summary.
5. A path that is absolute, or that is not normalized and relative.
6. A path whose entry in the acquired tree is not exactly one regular blob (`100644` or `100755`). Symlinks (`120000`), gitlinks and nested repositories (`160000`), trees, and untracked or absent paths all fail here.
7. A blob that is not UTF-8 text.
8. Any delivered line that differs from the blob's line at the same number, or a range past the blob's end.

Only after all of these does a read count as trusted. The verdict names the blob ID and the line range.

**What follows from the algorithm:**

- **Copies, hard links and mounts** are judged by the path the tool named and the bytes it returned, never by inode or mount. Copied trusted text under another path fails unless that path holds the same blob in the acquisition.
- **Merges, generated files and refresh:** any line that is not the acquisition's line at that number fails. A source refresh is a new acquisition with a new commit, and earlier verdicts keep naming their own blob.

## Evidence

Run `bun run test ./experiments/worktree-read-qualification.test.ts` from the root.

**Environment.** The run used the offline test container with no network. The suite's receipt line records Git 2.39.5 there and Bun 1.4.4. All 38 Git subprocesses exited 0, including the `ls-tree` lookups for refused paths. The host used to write this has Git 2.53.0. Fixtures use the Odysseus world and the pinned 2026-07-12 dates. No provider, credential or network is used.

**Fixtures.** The fixtures build a real bare mirror and a clone of it, with a regular file, a subdirectory, a symlink and a gitlink.

**Coverage:**

| Criterion | What the fixtures show |
| --- | --- |
| AC1 | An overwritten file that keeps its lineage, and a foreign repository with a copied remote and root name |
| AC2 | A write after a trusted read, a restore after an untrusted read, partial reads at true and shifted line numbers, and the untrusted mark |
| AC3 | Host loss, unsupported tools, lossy rendering, symlink, gitlink, a path under a gitlink, an untracked file, traversal, an absolute path and a tree |
| AC5 | That production classification does not reference this experiment |

**Mutations.** Each was restored afterwards, and the suite passes again.

| Mutation | Tests that fail |
| --- | --- |
| Drop the byte comparison | Both AC1 tests and two AC2 tests |
| Ignore the untrusted mark | The mark test |
| Accept any blob mode | The path-shape test |

## Limits of this evidence

- **Backend rendering.** The fixture's delivered reads are already split into lines. It does not parse a backend's actual tool-result rendering.
  - Claude's `Read` rendering belongs to the Claude Agent SDK, not to brain-kit, and can change with it.
  - Pi's `read_file` is brain-kit's own.
  - Each needs a host parser for its rendering that fails closed: an unrecognized shape becomes `complete: false`.
- **The acquisition mapping.** The mapping from worktree to acquisition is assumed honest and host-owned. Production must take it from the #3613 acquisition record and the host's creation of the writable snapshot, never from the worktree's `.git`, which the worker can write.
- **Where the delivered bytes come from.** The host does see completed tool results; `inputTaintSource` and its search-tool handling read them in `packages/ui-server/src/activity/ingestion-taint.ts`. This experiment does not prove that every result path reaches the host before later tool calls on both backends.
- **Shell reads.** Shell reads are not covered. Under the egress proxy they are not detected as workspace reads at all (`inputTaintSource`), and nothing here changes that.
- **Performance.** Blob reads here are unbounded, so production must bound blob size and the number of reads per turn.

## Follow-up boundaries

1. **#3615 stays immutable-only.** Trusted reads come only from verified immutable managed-source bytes. Worktree reads keep the `workspace_read` restriction.
2. **A separate issue may implement delivered-line verification** for line-read tools on writable worktrees. It must carry:
   - A per-backend rendering parser that fails closed.
   - A host-owned mapping from worktree to acquisition, from the #3613 record.
   - A verdict recorded per tool call, outside provider history.
   - Size bounds.
   - Proof under both backends' real runtimes.
   - Its own contract classification for any new effective-taint behaviour.
3. **No production mutable-path exemption** exists before that issue's proof. Nothing in this experiment is imported by production.
