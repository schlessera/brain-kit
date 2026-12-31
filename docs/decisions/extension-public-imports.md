# The last private helpers extensions imported

**Decided 2026-12-30 by the maintainer**
([#1400](https://github.com/schlessera/brain-kit/issues/1400)), implemented in
#6814: "Keep the public-only rule. Expose shared, generic helpers through their
owning packages and move exclusive helpers into their extension. Review each
export and document the contract change." Amends
[the backend-authoring toolkit](backend-authoring-toolkit.md),
[the worker toolkit](host-runtime-toolkit.md) and
[the public export boundary](public-export-boundary.md).

## The rule

A backend or module may import only public entries. The one exception is an
explicitly exported `@schlessera/brain-common/internal/*` entry.

- A helper that its home package, the host or another package also uses is
  shared. It is public on the owning package, `@experimental` until 1.0.
- A helper that works on its home's private state (a module-level `WeakMap` or
  `Map`, or a path relative to its own file) is owned there, even when one
  extension is its only outside caller. A copy could not see that state.
- A helper with no other user moves into the extension.

## What was reviewed

At `71e2aeb8ae`, 41 names crossed the boundary, counting types and re-exports.
"Home" means the owning package itself uses the name.

| Public on `@schlessera/brain-host-runtime`                                                                                                         | Extension | Also used by                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ---------------------------------------------------- |
| `WorkerHostError`, `privateStateRefusalOf`, `resolveWorkerStateLimits`, `WORKER_AREA_ROOT`, `WorkerHostQualificationHandoff`                       | Claude    | Home, UI server                                      |
| `WORKER_EMPTY_HOME`, `WORKER_STATE`, `WORKER_STATE_BYTES_ENV`, `WORKER_TMP_MOUNT_ROOTS`, `limitFailureMessage`, `mib`                              | Claude    | Home                                                 |
| `createWorkerFileObserver`                                                                                                                         | Claude    | Home; pi's worker tests                              |
| `consumeWorkerHostQualification`, `invalidateWorkerHostQualification`, `invalidateWorkerHostOnLaunchFailure`, `recordWorkerHostLaunchProbeFailure` | Claude    | Home; private state: issued qualifications           |
| `rewriteWorkerRtk`                                                                                                                                 | Claude    | Home; private state: prepared RTK views              |
| `prepareRecoveredWorkerFiles`, `recoveredWorkerFile`, `recoveredWorkerFiles`                                                                       | Claude    | Home; private state: held recovery roots             |
| `WorkerDataTree`, `WorkerProviderMasks`, `restrictedReadPaths`                                                                                     | pi        | Home, UI server                                      |
| `WorkerResourceLimitError`                                                                                                                         | pi        | Home                                                 |
| `egressBootstrapEntry`                                                                                                                             | pi        | Home; private state: resolves the package's own file |

| Public on another package                                                                     | Extension | Also used by          |
| --------------------------------------------------------------------------------------------- | --------- | --------------------- |
| SDK `/server`: `canonicalModelId`, `acquireHostCredentialExclusion`, `HostCredentialDomain`   | Claude    | Home, UI server       |
| SDK `/server`: `isMcpTimingServerName`, `HostCredentialExclusionError`                        | Claude    | Home                  |
| SDK `/server`: `turnTempSpace`, `outwardAdmissionRefusal`                                     | Claude    | Home, host runtime    |
| SDK `/server`: `classifyOutwardCall`, `WORKER_PROVIDER_CREDENTIAL_ENV`                        | pi        | Home, host runtime    |
| `@schlessera/brain/read-definitions`: `brainReadDefinitions`, `BRAIN_READ_DEFINITION_VERSION` | Claude    | Core's own MCP server |
| `@schlessera/brain-scrape`: `hostOf`, `Semaphore`                                             | jobs      | Home                  |
| `@schlessera/brain-geo`: `MAX_ROUTE_BYTES`                                                    | travel    | Home                  |

| Not public                 | Where it is now                                                                          |
| -------------------------- | ---------------------------------------------------------------------------------------- |
| `mergeLimitReports`        | In the Claude backend, its only user (`packages/ui-backend-claude/src/limit-reports.ts`) |
| `nativeWorkerStartupInput` | Stays private to the host runtime. Claude reads `nativeStartupCheckpoint` instead        |

## Two choices to note

`nativeWorkerStartupInput` returns the native store's manager client, which can
create and delete snapshots. Claude needs only the checkpoint's identity. So the
public accessor is `nativeStartupCheckpoint`
(`packages/host-runtime/src/server/worker-startup-view.ts`): it returns a copy
of the checkpoint and throws for a released or unmanaged view.

The three module names had been moved off the public entries by #534. This ruling
reverses that for `hostOf`, `Semaphore` and `MAX_ROUTE_BYTES` only.
`DEFAULT_USER_AGENT` stays internal.

## Consequences

- The additions are additive and ship in a minor. Behaviour is unchanged.
- The read definitions get their own core entry because it loads no database.
  A worker imports it on every start.
- Names the UI server still reads from `@schlessera/brain-host-runtime/internal`
  stay there too, as [the worker toolkit](host-runtime-toolkit.md) allows.
- The lint gate for the rule is #1400. Removing entries nothing uses is #1401.
