# Decision — capability facts are separate from guarantees and from evidence

**2026-11-02 and 2026-11-03, maintainer rulings on
[#3135](https://github.com/schlessera/brain-kit/issues/3135) and
[#3139](https://github.com/schlessera/brain-kit/issues/3139); specified for
[#3134](https://github.com/schlessera/brain-kit/issues/3134).**

The current capabilities, reason codes, wording and freshness windows are in
[docs/local-development.md](../local-development.md#capabilities).

## Decision

- **One report, extended.** The protected `GET /api/status` gains
  `capabilityReport`. `WorkerHostStatus` and `WorkerLimitsStatus` keep their
  meaning and shape. Public health stays a liveness check.
- **Three independent facts per capability.**
  - *Availability:* `available`, `unavailable`, `disabled` (the owner or mode
    chose it) or `unknown` (nothing has established it).
  - *Guarantee:* how strongly it holds (`kernel`, `application`, `soft`,
    `configured`, `none`, `unknown`) and over what scope.
  - *Evidence:* when and by what it was observed, and whether that is `fresh`,
    `stale` or `unknown`.
- An available capability can have a weak guarantee, and a strong guarantee can
  have stale evidence. No field is derived from another in the interface.
- **An unknown is never a pass.** A timeout, a cancelled probe or an unreadable
  source is `unknown`, with its reason.
- **A bounded cache for display.** Each capability has its own window. The cache
  belongs to one application instance, one brain identity and one configuration
  generation. Changing any of these drops it.
- **Operations check for themselves.** Before an effect, an operation refreshes
  expired evidence it needs and checks current trust, policy and identity.
  Existing live security checks stay live and come first; the capability is
  asked for after them, from the same resolver as the report. A cached pass never
  admits work that hosted mode checks live, and a cached refusal never blocks a
  host that has recovered: each live check renews what it decides, and an
  operation is refused only on a check that began after it asked.
- **Check again refreshes evidence only.** It cannot select a mode, grant trust,
  relax a policy or start work.
- **The server computes LIMITED.** `limited.active` is true when any `can_do`
  capability is `unavailable`, or any `protection` has a guarantee of `none`,
  `soft` or `configured` where the mode's baseline is stronger. `disabled` and
  `unknown` alone never activate it. A stale reason keeps it active and carries
  its age. The mode name is not a reason.
- **Errors use the same words.** A refused operation returns the capability id,
  reason and remedy code from the report. Reports contain no path outside the
  brain, credential, socket address or raw probe output.

## Why

- **A single status word lies in one direction or the other.** "Ready" on a host
  without a memory cap hides a missing protection; "failed" on a host where only
  worktrees are missing hides that chat works.
- **A cache used as authority goes stale at the wrong moment.** A namespace
  setting can change between a page load and a turn. Display can tolerate that;
  admission cannot.
- **One rule on the server** stops the phone header, the desktop rail and the
  System page from disagreeing.

## Consequences

- A new capability needs a stable id, a group, wording for each reason, a
  freshness window and a mode baseline.
- Clients must tolerate unknown ids, reasons and remedies.
- A server without the field makes the interface say that it does not report
  capabilities, not that everything is available.

## Alternatives rejected

- **A second diagnostics endpoint.** Two reports would disagree.
- **Replacing the worker-host status.** Existing clients rely on it, and it
  records live results that this report must not weaken.
- **Probe everything on every status read.** Slow, and a hung probe would block
  the page that explains it.
- **LIMITED for any local server.** It would mark a machine with nothing missing
  and teach people to ignore it.
