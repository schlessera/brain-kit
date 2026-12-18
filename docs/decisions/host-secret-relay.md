# Host-held third-party secrets and the per-turn secret relay

**2026-12-09, maintainer ruling on
[#5703](https://github.com/schlessera/brain-kit/issues/5703), option A, revised
after independent review.** Implemented 2026-12-17.

A skill that calls a third-party HTTP API needs that API's token. Before this,
the only place an agent could put one was the brain or a command line, and
both are permanent: a saved transcript is never rewritten
([provider-history.md](provider-history.md)), and a file in the brain is read
again on every later turn.

## Decision

- **The owner hands the host a named secret.** `NAME = value`, bound to one or
  more exact `https:` origins and one header placement. The owner enters it on
  a masked capture card (the `request_secret` host tool) or through the owner
  routes (`GET`, `PUT` and `DELETE /api/secrets[/:name]`,
  `createSecretRoutes`, `packages/ui-server/src/routes/secrets.ts`). Only the
  host's owner reaches either, by the host owner rule: a proxy user and a
  delegated agent are refused, and a turn that is not the owner's opens no
  card.
- **Skills use it by name through a per-turn relay.** Each interactive turn
  with a turn proxy gets a Unix socket, named in `BRAIN_SECRET_RELAY_SOCKET`.
  A skill script or `brain` command sends its request there with
  `x-brain-secret: NAME` and `x-brain-secret-origin: <origin>`. The host adds
  the value and sends the request (`startSecretRelay`,
  `packages/host-runtime/src/server/secret-relay.ts`). The worker, the model
  and every transcript see only the name. A response reaches history only if
  a script prints it.
- **The model calls nothing new per request.** The capture card is the only
  new model-facing tool.

## The store

- **Home.** `BRAIN_UI_SECRETS_HOME`, one directory with the Google home's
  invariants (#4206) and the same code (`checkGoogleHome` and
  `googleHomeMask`, `packages/ui-server/src/google/home.ts`):
  - absolute, mode 0700 and owned by the server's user;
  - outside the brain, the database directory, every host path workers see
    and every temp area;
  - masked in every worker view, a cron job's included, as it resolved at
    boot, and held open so a replacement is told from it.

  The worker shares the server's uid, so masks, not modes, keep it out. A
  native hosted proof checks that a real worker can neither stat nor read it.

- **Encryption at rest: yes.** The store is one file, `secrets.enc`, sealed
  with the Google token file's envelope (scrypt, then AES-256-GCM,
  `sealGoogleEnvelope`) under `BRAIN_UI_SECRETS_KEY`. The key lives in the
  server's environment, never in a file beside the store, and never enters a
  subprocess. A copy of the home without the key (a backup, a misplaced
  sync) reveals nothing. This does not protect against a same-uid process
  that has both the file and the key. That is the residual risk the Google
  token file already accepts.
- **Values leave the store only toward the relay** (`relaySecret`). The
  listing returns names, origins, placements and timestamps.
- **Capture limits.** A value must be 8 to 4096 printable ASCII characters
  with no space. A CR or LF is refused by name (`value_line_break`), because
  it could add a header of the caller's choosing.
- **Widening needs the value again.** A write without a value may only narrow
  an existing secret's origins, keeping its placement. Anything else is
  `value_required`. The card always asks for the value and shows the origins
  prominently.
- **Why the web-search key store is not reused.** Those keys live in pi's
  `web-search.json` (`resolveWebSearchConfigPath`), a plaintext extension
  config written at mode 0600. Its location follows `PI_CODING_AGENT_DIR` and
  the server's HOME, not a checked host-only home. It has no origin binding,
  and the extension reads it as configuration. Reusing it would bind arbitrary
  tokens to nothing. Migrating it is out of scope (#5703).

## The relay

It has the provider relay's shape (`startProviderRelay`,
`packages/host-runtime/src/server/provider-relay.ts`) and reuses its parts:
exact origins per key, worker credentials stripped (`RELAY_REQUEST_STRIPPED`),
redirects never followed (`upstream_redirected`; a `304` answering the
worker's own conditional request is relayed), and response scrubbing.

- **Method and path policy.** This is the one difference from the provider
  relay, which forwards fixed first-party routes. The owner, not brain-kit,
  knows a third-party service's routes, so the relay forwards `GET`, `HEAD`,
  `POST`, `PUT`, `PATCH` and `DELETE` to any path and query **on a bound
  origin**. A path that resolves to another origin (`//host`, `/\host`) is
  refused. Other methods are refused.
- **Placement.** The secret goes only into the header its placement names:
  `Authorization: Bearer`, `Authorization: Token`, or one of `x-api-key`,
  `api-key`, `x-auth-token`, `x-access-token` and `private-token`. No request
  can put it in the URL, the query or the body. Worker-sent copies of every
  placement header are stripped.
- **Echoes.** The response is read whole, up to 8 MiB, and scrubbed of the
  value in each of these forms:
  - each character literal, percent-encoded in either hex case, or
    JSON-escaped (`\u00XX`, `\/`), so any URL, form or JSON encoder's
    spelling matches, whichever characters it leaves alone;
  - the base64 and base64url characters that depend only on the value, at all
    three alignments.

  A response header holding any of those forms is dropped. A worker's `Range`
  and `If-Range` headers are dropped and a `206` is refused, so an echo cannot
  be fetched in pieces too short to match.

- **Private addresses.** The relay resolves the bound host itself. Any address
  that is loopback, private, link-local or otherwise non-public is refused,
  unless the owner's `ssrf.allowRanges` allows it. Cloud metadata addresses
  are always refused. The request goes to the address that was checked, with
  TLS verified for the host name, so a second DNS answer cannot swap it.
- **Turn integration.** Each request is an ordinary connection of the turn's
  proxy (`secretRelayed`, `packages/host-runtime/src/server/egress-proxy.ts`).
  It is subject to the policy's deny and allow lists, taint narrowing, egress
  recording and the byte ceiling, and it taints the session as any connection
  does.
- **Outward approval: every request asks.** A secret-bearing request is
  always an outward action. It is never covered by a call in progress, so an
  `outward.allow` rule never admits it, in a clean session or a tainted one.
  The approval card names the method, the host and the secret. Binding a
  destination approves nothing. An "always allow this host" recipient rule
  (#5687) answers only the taint narrowing's Network card, never this one.
- **Where it runs.** Only the host owner's interactive governed or strict
  turns get a relay, by the owner rule the Gmail tools use: a proxy user's or
  a delegated agent's turn never uses the owner's secrets.
  Voice turns cannot show a card. Autonomous and restricted turns have no
  secrets (#5703, out of scope).

## Guidance

The fixed worker note (`CREDENTIALS_NOTE`,
`packages/host-runtime/src/server/worker-sandbox.ts`) and the capture tool's
system-prompt brief tell the agent three things:

- never write a credential into the brain, a skill's directory or turn temp;
- never put a credential value in a command;
- a pasted credential is in history for good, so ask the owner to rotate it
  and use the card.

Both are fixed text. The brief joins only a new session's retained append,
and an existing session's roster and append do not move
([provider-history.md](provider-history.md)).

## Failure and containment

Each of the following makes secrets unavailable, with the cause in the
listing, the card's refusal and the relay's `secret_unavailable`:

- an unset, misplaced or replaced home;
- a missing or short key;
- a file that does not open.

The server boots and serves chats as usual. The store recovers by itself once
the home or the file is right. Only a replaced home needs a restart, as the
Google home's does. A refusal restricts one request; the turn and the session
continue. Each relay refusal, and a relay that cannot start for a turn, is
kept in the host log with its cause, naming the secret and never a value.

## Rejected

- **B, an environment variable at exec time.** The worker could read the value
  (`env`, `/proc`) and echo it into the transcript.
- **C, no generic store.** Every third-party integration would need its own
  host feature, and pasted tokens would keep landing in the brain.
- **A model-facing request tool.** It would put every request's shape into the
  provider history and make the model, not the skill, the caller.
