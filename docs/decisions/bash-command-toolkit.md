# bashCommand joins the backend toolkit

**Decided 2026-12-29 by the maintainer**
([#1372](https://github.com/schlessera/brain-kit/issues/1372#issuecomment-8203701128)).
Amends [the backend-authoring toolkit](backend-authoring-toolkit.md), whose
inventory planned to move `bashCommand` into the Claude backend.

## The question

Claude imported two helpers from the SDK's `/internal` entry. Neither was
Claude-only, so the rule that a single-backend helper moves into its backend did
not fit, and an extension may import only public entries.

## The decision

| Helper              | Home                                   | Callers                                                                                                                              |
| ------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `bashCommand`       | Public, SDK `/server`, `@experimental` | The SDK's permission gate and outward-action check, host-runtime's command and outward policy, Claude's Bash hook and lock selection |
| `loadedSdkIdentity` | Private to the SDK                     | `assertLoadedSdk`, which stays the public operation                                                                                  |

Reading a Bash input is one rule: the command as sent, or null when it is
missing or blank. If a backend read it differently, the text it locks or
rewrites could differ from the text the shared policy classified. So the helper
is shared, not copied.

`loadedSdkIdentity` reads a manifest and checks no range. Claude used it only
for a path that a test passed in. That test moved to the SDK, and
`installedAgentSdkVersion` lost the parameter
(`installedAgentSdkVersion`, `packages/ui-backend-claude/src/runtime-probe.ts`).
Its one path is now `assertLoadedSdk`, which enforces the owning package's range.

## Consequences

- `bashCommand` leaves `@schlessera/brain-ui-sdk/internal`. The addition is
  additive and ships in a minor.
- The ruling covers these two names. Other names that one backend shares with
  the host or its home package still need their own ruling (#1400).
