# Helpers the host and one backend share

**Decided 2026-10-24 by the maintainer**
([A/A/B on #2772](https://github.com/schlessera/brain-kit/issues/2772#issuecomment-6386708659)),
implemented in #2772. Amends [the backend-authoring toolkit](backend-authoring-toolkit.md)
and [the public export boundary](public-export-boundary.md).

## The question

The toolkit rules place a helper both backends import (public) and a helper
one backend imports (that backend's own). Three families were imported by the
host and one backend, so neither rule placed them, and each kept a backend on
an `/internal` entry.

## The decision

| Family                                         | Home                                                        |
| ---------------------------------------------- | ----------------------------------------------------------- |
| `execWrapperSpawnOptions`                      | Public, SDK `/server`, `@experimental`                      |
| `VERSION_PROBE_TIMEOUT_MS`                     | Public, SDK `/server`, `@experimental`                      |
| `claudeMaskFilename`, `claudeReportedMaskPath` | Public, `@schlessera/brain-backend-claude`, `@experimental` |
| `piMaskFilename`, `piReportedMaskPath`         | Public, `@schlessera/brain-backend-pi`, `@experimental`     |

The first two are generic. A backend that uses `wrapCommand` needs the matching
spawn option, or `killWrapped` signals a group the child does not lead; a
backend that probes its runtime should wait as long as the host does.

Mask naming is one backend's rule, so it stays out of the generic toolkit. The
two rules differ on purpose, and the host must check an application against the
name that turn's own tool derived. It reads the rule from the backend package it
has already loaded (`loadMaskFilename`,
`packages/ui-server/src/agent/mask-names.ts`), so the host depends on neither
package. A backend package without the export fails that mask request with a
message that names the mismatch.

There is no exception for an internal import, and no copy of a rule.

## Consequences

- The names leave `@schlessera/brain-ui-sdk/internal` and
  `@schlessera/brain-host-runtime/internal`.
- Spawn behaviour, the 5 second timeout and every mask path are unchanged.
- This rules on these three families only. Another helper that the host and one
  backend share needs its own ruling.
