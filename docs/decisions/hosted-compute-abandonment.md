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

## A permanently lost record is the same decision

A job whose `job.json` is gone can no longer be checked, released or settled,
so holding it forever protects nothing and leaves its owner without an action.
[Proportionate containment](proportionate-containment.md) requires one when
recovery needs judgment. The same owner, on the same route, may accept the loss.

- It needs its own acknowledgement (`acceptLostRecord`) and governance flag
  (`lostRecord`). Accepting an uncertain command is not accepting a sandbox
  that may still run and that the host can no longer name.
- Repeated visits must have missed the record first, and the file must be
  absent. An unreadable or damaged file is not a lost one: it can hold the only
  reference to a sandbox, so the owner repairs it or moves it aside.
- It proves no release. Cleanup is `unknown`, the cost is unknown and the
  reserved amount keeps counting.
- A record that returns before settlement cancels the decision.

Closing such a job without asking, as the host did before #3347, was rejected:
it hid a possible live sandbox behind a finished run. Holding it without an
action was rejected because the count in owner status could never reach zero.

A finished record is not a decision at all. When a job's own record proves its
end, its release and its settlement, the host copies that result even if its
own row or admission is gone. Asking the owner there would add a manual step
to something already proven.
