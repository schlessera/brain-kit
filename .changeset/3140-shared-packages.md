---
"@schlessera/brain-host-runtime": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

In local mode, an isolated turn now starts in a brain whose packages were installed by `bun install` on Linux or linked with `bun link`. Such packages share storage with files outside the brain, which the protected-file check refused. This covers `node_modules`, `workspaces` and a `.brain/scratch` that is read-only for the turn; each is mounted read-only, and a file that also has a name in the writable part of the brain still refuses the turn. A hosted turn still treats them as before. A protected file that cannot be checked is refused with its own reason, `protection_unverified`, and the chat shows the reason a turn was refused instead of a general sentence. On a server whose temporary folder cannot hold a worker's pipes, as on a Windows folder mounted in WSL2, a worker is refused before it starts and the report gives the new reason `temporary_folder_unsupported` with the remedy `move_temporary_folder`; before, it named missing isolation and the turn ended as cancelled. Affected contract components: `docs/integration-contract/wire.md` and `docs/integration-contract/package-api.md`.
