# The server creates the Git mask targets, and the installer covers the rest

**2026-12-29 ([#4470](https://github.com/schlessera/brain-kit/issues/4470)).**
Supersedes one claim in
[governed-writable-workers.md](governed-writable-workers.md), under "The frozen
Git adapter is concrete first-party input": that absent mask targets "are
created only by the owned first-party installer". It records what the code does;
it changes no behaviour.

`.git/hooks`, `.git/info` and `.git/modules` are the three directories a worker
sees empty mounts over. A mount needs a directory to sit on, and a template-free
clone has none of them.

## Who creates them, and when

- **The server, before a maintenance checkpoint.** A maintenance run, launch or
  sync that gets the Git adapter creates the missing ones in the live `.git`, as
  the owner of that `.git`, before the checkpoint is taken
  (`prepareMaintenanceGitTargets`,
  `packages/ui-server/src/brain/maintenance-git.ts`). It never changes one that
  exists.
- **The server, at governed admission.** Resolving a turn's protected paths
  creates the missing protected directories, these three among them
  (`resolveWorkerProtection`,
  `packages/host-runtime/src/server/worker-protection.ts`). A status inspection
  passes `prepare: false` and creates nothing.
- **The first-party installer, only for what is still absent from the
  checkpoint.** That is a `.git` the server does not own, which it leaves alone.
  The installer creates the directory in the disposable stage, not in the live
  brain, and registers its identity (`MaintenanceGitScaffoldReceipt`,
  `packages/host-runtime/src/server/maintenance-git-input.ts`). The identity,
  emptiness and live-absence checks apply to those registered directories only
  (`validateGitScaffolds`,
  `packages/host-runtime/src/server/worker-native-output.ts`).

## A review that publishes nothing can still create them

An operation with `publish: false` discards everything its worker wrote, but the
server's preparation happens first and in the live `.git`. The storage-removal
review (`readRemovalFacts`, `packages/ui-server/src/storage/removal-facts.ts`)
can therefore leave the three empty directories behind. This is accepted:

- they are empty, and Git treats an absent and an empty one alike, so nothing a
  reader or a commit sees changes;
- `git init` makes `hooks` and `info` by default, and Git makes `modules` for the
  first submodule, so they are ordinary repository layout;
- `publish: false` promises that no _worker_ output reaches the brain, and none
  does: the fixed names come from the server;
- creating them after the checkpoint was the alternative. The first operation on
  such a checkout was then reported as a protected edit it had not made
  ([#1843](https://github.com/schlessera/brain-kit/issues/1843)).

What is current from here on is in
[the worker guide](../hosting/agent-workers.md#git-mask-targets).
