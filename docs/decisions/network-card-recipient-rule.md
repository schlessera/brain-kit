# A Network card's confirm is a recipient rule's own explicit review

**2026-12-09, maintainer ruling on [#5687](https://github.com/schlessera/brain-kit/issues/5687)
([decision](https://github.com/schlessera/brain-kit/issues/5687#issuecomment-7549541926)), which
this record implements.**

It adds to, and does not replace,
[session-safety-reviews.md](session-safety-reviews.md#human-authority-and-policy-publication):
"Recipient permission defaults off and needs its own explicit review." A
tainted chat's Network card may now carry that review itself. Everything else
in that record still binds: recipient permission stays separate from source
trust, selectors stay exact, and the once, origin and session grants of
[#3595](session-safety-reviews.md#stable-tainted-network-cards-and-session-scoped-grants-4966-3595)
are unchanged.

## Decision

- **"Always allow this host" on the card.** Choosing it opens a confirm on the
  same card that states exactly what the rule allows: the destination's
  canonical (punycode, lower-case) `host:port`, that any restricted chat may
  send requests to it, including uploads to any account on that host, and that
  the rule is removed in Settings → Security. That confirm is the recipient
  permission's own explicit review. There is no hand-off to Settings, and a
  single tap is not enough.
- **Two server steps, not a second client tap.** The choice sends
  `network_rule_prepare`; the host prepares a protected Settings review bound
  to that card and returns its identity (`network_rule_review`). Only a
  `tool_approval` echoing that identity, for that same card, commits it
  (`createNetworkRecipientRules`,
  `packages/ui-server/src/brain/network-recipient-rules.ts`). An ordinary
  Settings commit cannot publish a card's review, and a card cannot publish a
  Settings review (`NetworkRuleBinding`, `packages/ui-server/src/brain/trust-settings.ts`).
  The exact reviewed policy bytes and base hash are what publish.
- **The rule saved.** An exact `tunnel_authority` selector for an opaque
  tunnel (the proxy sees host and port, never the method or path inside TLS),
  or the exact `web_origin` of a plain proxied request, with
  `recipientWhileRestricted: true` and `incomingContent: false`. The choice
  makes no read-only claim. The host's content still taints a chat that reads it.
- **Only what the rule admits.** A failed, unproved or unenforced publication
  admits nothing and the card says so. A published rule admits the waiting
  connection only by rechecking it as a rule admission (`commitRule`,
  `packages/ui-server/src/brain/turn-egress.ts`), so its record names the rule.
- **Where it is offered.** Interactive tainted cards with complete coverage,
  never for a managed acquisition, a voice turn or an autonomous turn, and only
  where Settings could publish: a password-mode host, a usable owner signed in
  by password or passkey (`trustSettingsAuthority`,
  `packages/ui-server/src/brain/trust-settings.ts`), Linux preparation and
  origin enforcement. The answering principal is checked again at answer time;
  a voice-attributed confirm is refused as every voice grant is. A host name
  that is not already canonical is not offered, because the saved rule would
  not match the connection that asked.
- **Effect on other cards.** Publishing bumps the trust revision. Other pending
  cards for the same selector settle as allowed by the rule; every other card
  whose admission depends on the trust revision is withdrawn with the
  `evidence_changed` refusal of [safety-refusal-causes.md](safety-refusal-causes.md).

`network.deny`, outward targets and the per-turn byte ceiling still apply to a
rule admission, as to every standing rule. Nothing here enters provider history.

## Why

- **The cost is the owner's wait.** Each new host in a tainted chat costs one
  to three minutes, and the same public site was approved again in each new
  chat. A card shown for every new host gets rubber-stamped
  ([G6](governed-writable-workers.md#extraction-heuristics)); a standing rule
  removes the repeat without widening any other chat's reach.
- **The card already shows the destination.** Sending the owner to Settings
  with the same selector prefilled adds a screen, not information.

## Alternatives rejected

- **Hand-off to Settings** (question 1, not chosen): one more screen for the
  same review.
- **Offer it only where a `web_origin` applies** (question 2 (b)): `WebFetch`
  over HTTPS is a tunnel, so the case that matters would never be offered.
- **A read-only rule** (question 2 (c) wording): the proxy cannot see the
  method inside TLS, so the claim could not be enforced.
- **A new value of `NetworkApprovalScope`**: clients validate every inbound
  frame, so an older client would drop a whole card offering an unknown scope.
  The offer carries `recipientRule: true` instead, which older clients ignore.
