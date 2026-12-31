# A forwarded compute credential holds only its own jobs

This supersedes one sentence of [external compute](external-compute.md), under
Credentials in its [#3108](https://github.com/schlessera/brain-kit/issues/3108)
notes: that a bound name which would reach a worker process “disables hosted
compute”. It still disables every new run. It no longer stops the host from
finishing jobs it already admitted under other names.

It applies the maintainer's 2026-11-09 ruling
([#3812](https://github.com/schlessera/brain-kit/issues/3812)) that a guard
restricts [the narrowest thing whose state is uncertain](proportionate-containment.md).
It came out of [#3347](https://github.com/schlessera/brain-kit/issues/3347),
which made unfinished hosted jobs recover by themselves.

## The rule

| What                                                  | While a bound name would reach a worker                                                  |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| New plans, runs and health checks, for every instance | Refused. Readiness names the variable.                                                   |
| The forwarded name's own value                        | Withheld from every provider call.                                                       |
| Jobs admitted under that name                         | Held: open, reserved, reported to the owner, and resumed once it is no longer forwarded. |
| Jobs admitted under other names                       | Checked, collected, cancelled, released, settled and abandoned as usual.                 |
| Local settlement that needs no credential             | Continues for the other jobs.                                                            |

A job is matched to a name through the instance configuration it was admitted
under, never the brain's current one (`jobUnusable`,
`packages/ui-server/src/brain/compute-host.ts`). New admission asks about every
listed provider's names (`disabledReason`, same file). A name forwarded because
a built-in's default variable became known later is caught at the moment the
value would be read.

## Why

What is uncertain is whether one credential has leaked to agent code. Nothing
about that makes another credential, or a job running under it, less certain.
Holding the other jobs added a new harm instead. Their sandboxes kept running
and costing money with nobody watching, and neither the conversation nor the
owner could cancel or release them until the server was reconfigured and
restarted.

New runs stay refused host-wide because the operator's configuration is wrong
at that point, refusing one costs nothing already running, and the reason
stays visible until it is fixed. A run is also where a new sandbox and a new
charge begin.

## Rejected

- **Keep the host-wide stop for admitted jobs.** It is simpler, and it is what
  #3108 shipped. It turns one misconfigured name into unattended sandboxes for
  every instance, which the containment rule exists to prevent.
- **Contain new runs per name too.** An instance with a clean name could keep
  starting runs. That gives an operator a partly working host and a reason to
  ignore the warning. It would also widen what #3108 allowed, which this change
  has no need to do.
- **Release the forwarded name's own jobs with it anyway.** The value may
  already be known to a worker, but using it would make a wrong configuration
  look like a working one. Its provider's lease still bounds those jobs.

## What stays host-wide

A missing or unmasked state directory, a missing core package and an
unavailable budget ledger still stop everything. Each is a fact about the
whole host, not about one credential.

`compute-host.test.ts` in `packages/ui-server/tests/` covers both sides:
one forwarded name with a job under another, and a job under the forwarded
name that resumes after the repair.
