# A chat schedules through the operator's card

**Applies the [scheduled-task policies](scheduled-tasks.md)** (maintainer,
[#913](https://github.com/schlessera/brain-kit/issues/913)) and
[the configured-capability roster](configured-capability-roster.md)
(maintainer, [#5697](https://github.com/schlessera/brain-kit/issues/5697)) to
the chat's three schedule tools, delivered by
[#916](https://github.com/schlessera/brain-kit/issues/916). It makes no new
policy and enables no dispatch.

## Decision

`schedule_task`, `list_scheduled_tasks` and `cancel_scheduled_task` call the
one schedule service that `brain schedule` and the HTTP routes use
(`createScheduleTools`, `packages/ui-server/src/schedules/tools.ts`). Their
contract is in [the MCP component](../integration-contract/mcp.md#schedule-tools).

- **The turn is the creator.** The model sends a key and a definition. The
  host takes the creator from the authenticated turn and the fallback time zone
  from the device.
- **The person who answered the card is the approver.** The host remembers who
  answered an approval with the decision itself, and only for an answer it
  verified (`retainApprovalAnswer`, `packages/ui-server/src/ws/approval-answer.ts`).
  A decision without such an answer (a remembered grant, an expired card)
  approves nothing, and neither does a spoken or edited one. The approval that
  is stored is the store's own, under its own operator rule. It records the
  channel the host verified: `card` here, `http` for the approval route.
- **A device's zone is a fallback, not a request.** The model did not send it,
  so it cannot turn a retry from another device into a different task. The
  first request with a key settles the zone, and a retry returns that task. A
  client zone sent over HTTP is part of that request and still binds its key.
- **Masked folders refuse all three.** A task keeps an earlier chat's prompt and
  a run's result, and every tool here answers with stored tasks. A turn with
  masked folders is refused them whole, as it is the activity record and the
  inbox ([#2698](https://github.com/schlessera/brain-kit/issues/2698), option A).
- **No tool approves.** The card is host-owned, so neither backend adds a
  second runtime card, and no rememberable grant is offered.
- **Schedules are the fifth configured capability.** Its setting is
  `BRAIN_UI_SCHEDULE_INFERENCE_ORIGINS`: without it the store refuses every
  proposal, so the tools could only refuse. A new chat carries them only while
  it is set.
- **A set nobody named stays at the original four**
  (`UNNAMED_DEPLOYMENT_CAPABILITIES`,
  `packages/ui-sdk/src/server/deployment-capabilities.ts`). A session retained
  before sets existed reads that constant on every resume. Reading "every
  capability" instead would add three tools to its history and disable the
  provider's cache ([provider history](provider-history.md)).

## Alternatives

- **A model-visible approval step.** Rejected by the scheduled-task record: a
  model-produced approval is no proof of an operator.
- **The backend's ordinary permission card.** Rejected: it shows the model's
  input, before the host resolved the zone, the limits and the execution
  policy, and it can be remembered.
- **Let a masked turn create or cancel, and refuse only the list.** Rejected: a
  create retry and a cancellation return the stored task too, and leaving text
  out would guess at what quotes a masked document.
- **Register the tools in every session.** Rejected by the
  configured-capability ruling.
