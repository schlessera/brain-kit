# Hosted compute in budget coverage

The [2026-11-03 ruling on #3349](https://github.com/schlessera/brain-kit/issues/3349)
supersedes only the closed-enum coverage note under Budget in
[external compute](external-compute.md). The reservation and settlement rules stand.

A client can understand compute Activity runs and still reject an unfamiliar
budget receipt. The host therefore negotiates budget wording separately, per
connection. When any scope counts a hosted job, a new receipt names hosted
compute and retains the distinction between an absent, readable and unavailable
Apify ledger. An unpriced job still counts.

The host projects the earlier wording for connections without the opt-in and
keeps it in provider-facing limits. Projection never edits saved receipts or
adds compute to historical text. This keeps older clients able to read budgets
and preserves [provider history](provider-history.md). The
[wire contract](../integration-contract/wire.md#completed-inference-usage-and-budgets-additive-1669)
lists the exact values.
