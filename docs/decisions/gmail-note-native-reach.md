# The Gmail note rule frees a worker's own /tmp for Claude's native writes

**2026-12-13, [#6062](https://github.com/schlessera/brain-kit/issues/6062)** (the Gmail note rule,
[#5126](https://github.com/schlessera/brain-kit/issues/5126), under
[#4201](https://github.com/schlessera/brain-kit/issues/4201)). Maintainer ruling O2 on #6062. It builds on
[#6028](https://github.com/schlessera/brain-kit/issues/6028), whose ruling O1 limited the note rule to writes into
the brain; #6062's own options are numbered separately, so its O1 is not #6028's.

## Decision

- **A launched worker's own `/tmp` is beyond the rule for Claude's native writers.** Under the turn's sandbox plan
  (`export interface WorkerSandbox`, `packages/ui-sdk/src/server/host-types.ts`), a `Write`, `Edit`, `MultiEdit` or
  `NotebookEdit` is not checked when the name it gives is absolute, below `/tmp` (`TURN_TEMP_ROOT`), and neither
  at, under nor above the brain root (the host's name for it and the plan's `brain`), a fixed place the launcher
  mounts something other than turn temp at in `/tmp`, or a runtime path the plan restores
  (`function inWorkerOwnTmp`, `packages/ui-backend-claude/src/note-rule-reach.ts`).
- **The fixed mounts are one list the launcher uses too** (`WORKER_TMP_MOUNT_ROOTS`,
  `packages/host-runtime/src/server/worker-sandbox.ts`; the launcher keeps runtime paths out of them,
  `validateRuntimePlacement`): the runtime's state directory, whose memory notes the host keeps past the turn and
  loads into later chats (`persistClaudeMemory`, `packages/ui-server/src/brain/turn-journal.ts`), a strict worker's
  writable areas, its data tree, its managed worktrees and its reference views.
- **Runtime mounts are excluded.** The launcher binds each runtime path the plan restores (`readPaths`) read-only
  at its own name and at its real path in the host's view (`bindBack` in `maintenanceMounts`, and
  `temporaryRuntimeMounts`, `packages/host-runtime/src/server/worker-launcher.ts`). A host link inside one may lead
  into the brain, so a name at, under or above either is checked (`function runtimeMounts`, `note-rule-reach.ts`).
- **Decided from the name and the plan.** The host never stats or resolves a worker path for this: it cannot see
  the worker's mounts. It resolves only the plan's runtime paths, in its own view, as the launcher does.
- **What is free stays out of the brain unchecked only while it stays in turn temp.** A file the answer links
  there is copied into `.brain/scratch/turns/<turnId>/` once the worker exits (`createTurnTempPromoter`,
  `packages/host-runtime/src/server/worker-turn-temp.ts`). Before it is, the host's rule is asked about it as a
  `Write` of its bytes to that destination, with a card where a native write would raise one
  (`export function promotionNoteGate`, `note-rule-reach.ts`). A file it refuses, or one it cannot check, stays in
  turn temp, recorded as `promotion_refused` with reason `google_note_rule`; the turn's other files are copied, and
  only the bytes the rule cleared.
- **Still checked:** a name that is relative (it resolves against the brain root), holds `..`, starts `~`, holds
  NUL or is empty; anything at, under or above the brain root or one of those mounts; any name outside `/tmp`; and
  every native write of a turn with no sandbox plan. The MCP `edit_file` route, pi's file tools, brain writes and
  module tools are checked as before.
- **Shared directories are unchanged.** A name under a directory the host names as shared with the worker
  (`sharedDirectories`, `packages/ui-backend-claude/src/permission-hooks.ts`) is still decided by where it lands in
  the host's view (`export function landingPath`, `note-rule-reach.ts`), with a plan or without. The backend names
  none for the workers it launches.
- The gate passes the turn's plan to the check it already ran (`const googleNoteRule`, `permission-hooks.ts`), and
  the turn's promotion carries the bridge's rule to the promoter (`export function turnPromotion`,
  `packages/ui-backend-claude/src/worker-spawn.ts`). `docs/integration-contract/mcp.md`, "Only writes into the
  brain", states the reach.

## Why

The rule keeps mail out of notes, which are committed and pushed (#6028, ruling O1). After #6028 only a directory
the host names as shared was beyond it, because the host's view of a target proves nothing about the worker's
(#6028 review F2): a worker's `/tmp`, its homes and its masks are its own mounts, and a link it makes there is
invisible to the host. No launched worker has a shared directory, so every native write a worker made was still
checked: a scratch file holding a Gmail id was refused although the file itself never becomes a note.

The worker's `/tmp` is a private tmpfs, sized and reserved per turn (`turnTemp`,
`packages/ui-backend-claude/src/options.ts`); it holds the worker's scratch, its XDG directories and the runtime's
state. Its name for a place there is all the host has, so the check reads the name the way the worker's kernel
will, and gives up wherever the name alone cannot say where the write lands.

**Why only `/tmp`, not "anywhere outside the brain".** Outside its `/tmp` a worker sees the host's root read-only
(`others see the host read-only`, `packages/host-runtime/src/server/worker-launcher.ts`), so nothing there is its
own: the only places
it can write are binds of brain content. A name there can still lead into the brain through a link the worker did
not make: `/proc/self/cwd` is its working directory, the brain, and an operator's link outside the brain is
visible to it. Freeing those names would free no write the worker owns and would let a plain path reach the
brain unchecked.

The worker's `/tmp` is not a dead end. Promotion copies what the answer links into the brain after the turn, with
no model call the gate could check, so the rule meets those bytes there. Checking them at the copy, not at the
write, keeps a scratch file free while it is scratch.

## Accepted risks

The maintainer accepted both when ruling O2. Neither is closed:

- **A link the worker makes in its own `/tmp` that leads into the brain.** A write named through it lands in the
  brain unchecked. The host cannot see the link.
- **A later shell `cp` or `mv` of such a file into the brain.** The shell check sees only the command's text, not
  the file's content; a command that names no Gmail id and copies no mail text by its own words goes on.

## Options not chosen

- **O1: keep every native write of a launched worker checked.** The state after #6028. It keeps the guarantee
  whole and keeps refusing files that never become notes, the cost #6028's ruling set out to remove.
- **O3: enforce where content lands in the brain**, at commit time. It would close both accepted risks; it moves
  the check from the per-call gate both backends share to wherever content enters the brain.
- **O4: a shared scratch directory**, a host directory bound into the worker at the same path, so the host's view
  matches and the existing shared-directory check applies. It needs that directory and its mount for every worker
  launch, outside the turn's sized `/tmp`.

## Not covered

A runtime path the launcher derives from the worker's command when the plan names none (`const runtimePaths`,
`packages/host-runtime/src/server/worker-launcher.ts`) is not known to the check, which runs without the launch's
own state; a name below one in `/tmp` reads as the worker's own. Only an installation of the server or the Claude
runtime below `/tmp` puts one there.

## What would reopen this

- A new fixed place the launcher mounts something at below `/tmp` that is not in `WORKER_TMP_MOUNT_ROOTS`: add it
  there, or a name in it reads as the worker's own.
- Another route that copies turn temp into the brain without the gate.
- A worker whose `/tmp` is not private to its turn.
- Commit-time enforcement (O3) landing, which would make the per-call check of native writes redundant.
