# The owner may abandon an uncertain hosted job

The maintainer chose the authenticated host route on 2026-11-03 in
[#3347](https://github.com/schlessera/brain-kit/issues/3347).
This supersedes “Operator verbs” in [external compute](external-compute.md)
only for abandonment of hosted jobs. Reconciliation remains CLI-only.

A shell principal cannot act as the conversation that started a hosted job.
Only the brain's authenticated owner may accept the risk that the command
ran and its result is unknown. A delegated agent could have started the job
itself and cannot waive that uncertainty. Automatic abandonment would make
the same decision without the owner.

The [HTTP route](../integration-contract/http.md#hosted-compute-abandonment)
is API-only. It records the owner's identity and reason in governance before
the job can change. Neither MCP nor the turn bridge exposes this operation.
A known sandbox still needs release. The budget keeps any reservation as
the estimate because accepting uncertainty proves nothing about actual cost.
