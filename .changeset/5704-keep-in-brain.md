---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-common": minor
---

Keep in brain (#5704): a file the agent built in scratch can be kept in the brain from the file viewer, without asking the agent again.

- **The file viewer.** A scratch file's header says it is temporary ("Temporary — kept for 7 days") beside **Keep in brain…**, and its Share menu carries the same entry. The dialog takes a folder and a name, shows the path they make, asks before replacing an existing file, and shows the host's refusal in its own words. Open shows the kept copy, which stays when scratch is cleared.
- **The route.** The owner-only internal `POST /api/files/keep` copies one scratch file, binaries included, up to 25 MiB, to a brain path. It refuses a source that is not a regular scratch file, a destination outside the brain, under `.brain/`, `.brain-ui/`, `workspaces/`, `context/hygiene/`, any `.git` folder, the index or cache directories, under a symlinked folder, on any protected path (both built-in tiers, `.env*` and the policy's `protect` entries), and an existing file the owner has not confirmed replacing. The write holds the writer gate exclusively and the brain and git locks, is recorded in a user journal turn, and a Markdown copy is indexed. It is not committed by the route: `brain sync` commits a kept text file, and holds a kept image or PDF for media review like any new media file.
- **ui-kit.** New `ScratchFileNotice`, `KeepInBrainForm`, `KeepInBrainState`, `keepInBrainPath` and `KEEP_IN_BRAIN_SHARE_OPTION`, with stories for every state.
- **Agent guidance.** New sessions are told to build a file meant to be kept or handed on at a brain path and say where, to use the deliverables folder the brain's `CLAUDE.md` names (asking once and recording it otherwise), to use scratch only for previews, share-and-forget output and work in progress a later answer needs (as the sandbox note already says), and, where the brain cannot take the file (a read-only brain or a binary file), to build it in scratch and point to Keep in brain. The sandbox note's link rule says the same. Existing sessions keep their original wording.
