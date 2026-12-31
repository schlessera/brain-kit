# An internal entry exists only while another package imports it

**Decided 2026-10-09 by the maintainer**
([#1345](https://github.com/schlessera/brain-kit/issues/1345)), implemented in
[#1401](https://github.com/schlessera/brain-kit/issues/1401). Amends
[the public export boundary](public-export-boundary.md).

## The decision

A package keeps an `/internal` entry only while something outside the package
imports it: another package's source or tests, a repository script, the
website, or a probe that runs against the packed packages. Without such a
consumer, the entry goes.

## What was removed

| Entry                                         | Why nothing needs it                                                                                                                           |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `@schlessera/brain/internal/read-definitions` | Its names are public on `@schlessera/brain/read-definitions` ([#6814](extension-public-imports.md)), and Claude, the only consumer, uses that. |
| `@schlessera/brain-geo/internal`              | `MAX_ROUTE_BYTES` is public on `@schlessera/brain-geo`, and travel uses that.                                                                  |
| `@schlessera/brain-backend-claude/internal`   | Only an SDK test read it. Each backend now tests its own policy.                                                                               |

`createUiDb` also left ui-server's entry, because its only consumer moved. These
entries promise no compatibility, so this is not a breaking change.

## What stays, and why

- **`@schlessera/brain-backend-pi/internal`.** The host loads its web executor,
  and the packed pi probe runs its brain tools.
- **`@schlessera/brain-ui-server/internal`.** The packed keyterm probe calls
  `buildKeyterms`. No public entry reaches it: only a voice request does, and
  `createApp` refuses to start without managed native storage, which a packed
  consumer does not have. The rule keeps the entry instead of dropping the probe.
- **`@schlessera/brain/internal/graph`.** The website's demo is its only consumer.

The packed inbox probe no longer needs a private entry. It creates its database
with the public `brain-ui-cron digest` command, which applies the same bundled
migrations.
