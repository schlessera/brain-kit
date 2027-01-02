# Supported HTTP API

This is the `@schlessera/brain-ui-server` HTTP specification under the
[integration contract](integration-contract.md) and the
[HTTP selection decision](decisions/http-api-boundary.md). **Supported** means
an independent client or integration may rely on the specified method, path,
inputs, responses and behavior. **Internal** means a transport used by the
paired UI implementation; its raw path and payload are excluded from the HTTP
compatibility guarantee. Authentication requirements are a separate property.
A public liveness probe can be supported; an authenticated settings route can
be internal.

The inventory includes the additive Queue intake, poke, scheduled-task, session-draft, composer-file, photo-set, session-recovery, attachment-read, interactive HTML preview, public link management, saved-audio transcription, human-started hygiene-review, governance-event, roadblock-report, reference-grant, session network-grant, Apify-state, Apify-policy, retained-journal/user-revert, untrusted-mark, hosted compute abandonment, chat-deletion, individual, per-host, source-turn group and combined (single-input and per-host) future-source safety-review, safety-recording recovery, GitHub detail-page, Gmail message-body, Google read-grant, Google approval and chat-allowance management, Gmail undo, Calendar compensation, Google training-confirmation, Google disconnect, Google settings, live-persona and markup-upload, human trust Settings, host-secret, sync policy-review, storage-events and keep-in-brain routes (whose `/api/settings/voice` also carries the live-service default) mounted by `createApp`: 258 unique declared
method/path pairs, plus the conditional SPA fallback. It describes the current
implementation, including limitations, rather than a proposed redesign.
Unknown response fields must be tolerated. There is no HTTP API revision
parameter, universal JSON envelope, or HTTP `schema_version` field.

## Inventory and selection

Each row is one declared method/path. `S` means supported and specified below;
`I` means internal. The reason column names the current consumer and any
inherited promise. New selections of independent retrieval/capture endpoints
are deliberate here; existing promises are retained even where runtime or
client code has a gap. Source owners are listed after the table.

| Method | Path | Class | Purpose | Consumers, existing promise and reason |
| --- | --- | --- | --- | --- |
| GET | `/api/bootstrap` | S | Combine selected independent startup reads | Independent clients can request each section under its own visibility rules. |
| GET | `/api/storage/removals` | S | Read removal capability and latest receipt | Current human-owner authority; exact canonical attachments only. |
| POST | `/api/storage/removals/inspection` | S | Inspect current attachment facts | Read bounded eligibility and consequences without allocating a durable operation. |
| POST | `/api/storage/removals/reviews` | S | Review exact attachment paths | Bound versions, consequences and recovery coverage before confirmation. |
| POST | `/api/storage/removals/undo-reviews` | S | Review retained originals for Undo | New identity and current absent-target checks. |
| POST | `/api/storage/removals` | S | Confirm one reviewed selection | Durable intent and verified originals precede unlink. |
| GET | `/api/storage/removals/:id` | S | Read a removal or Undo receipt | Principal-bound readback never replays effects. |
| DELETE | `/api/storage/removals/:id` | S | Cancel remaining selected items | Current acknowledgement finishes; completed effects remain. |
| GET | `/api/storage/maintenance` | S | Read approved maintenance rows and latest receipts | Current human-owner authority; three fixed owners only. |
| POST | `/api/storage/maintenance` | S | Admit one identified maintenance operation | Durable owner-bound identity and credential-free worker execution. |
| GET | `/api/storage/maintenance/:id` | S | Read the original operation receipt | Readback never replays an effect. |
| DELETE | `/api/storage/maintenance/:id` | S | Request cancellation of remaining work | Existing committed effects remain in the receipt. |
| GET | `/api/storage/history` | S | Read bounded aggregate history | Current human-owner access; no scan on read. |
| GET | `/api/storage/guidance` | S | Read pressure, scenarios and delivery evidence | Current human-owner access; no scan on read. |
| GET | `/api/storage/events` | S | Read the bounded storage events timeline | Current human-owner access; maintenance events of the caller's own receipts only. |
| GET | `/api/storage` | S | Read current bounded inventory state | Human-owner Storage inspection; no delegated or worker access. |
| POST | `/api/storage/scans` | S | Refresh configured stores | Human-owner Storage inspection; no delegated or worker access. |
| DELETE | `/api/storage/scans/:id` | S | Cancel an active scan | Human-owner Storage inspection; no delegated or worker access. |
| GET | `/api/storage/scans/:id/entries` | S | Read a filtered bounded page | Human-owner Storage inspection; no delegated or worker access. |
| GET | `/api/storage/scans/:id/tree` | S | Read a bounded subtree projection | Human-owner Storage inspection; no delegated or worker access. |
| GET | `/api/storage/scans/:id/entries/:entryId/references` | S | Inspect bounded indexed reference evidence | Human-owner Storage inspection; no delegated or worker access. |
| GET | `/api/activity/digest` | I | Read digest and record app visit | React Activity presentation state; retained public client functions do not promise independent raw transport. The stored digest and the visit are the host owner's only (#5933). |
| POST | `/api/activity/digest/dismiss` | I | Record digest dismissal | React Activity presentation state; retained public client functions do not promise independent raw transport. Dismisses the stored digest for the host's owner only (#5933). |
| POST | `/api/activity/digest/generate` | I | Generate digest manually | React Activity presentation state; retained public client functions do not promise independent raw transport. The host's owner only (#5933). |
| GET | `/api/activity/inbox` | I | List presentation intents | React Activity presentation state; retained public client functions do not promise independent raw transport. The host's owner only (#5933). A failing scheduled job's item adds `firstFailedAt`, `failures`, its redacted `lastError` tail of at most 500 characters and its `version` (#5699). A waiting question's item has `kind: "question"` and adds `sessionId`, the chat that asked (#6495). Items are listed newest first, by creation or latest push; equal times list the newer row first (#6883). |
| POST | `/api/activity/inbox/:id/ack` | I | Acknowledge one intent | React Activity presentation state; retained public client functions do not promise independent raw transport. The host's owner only (#5933). An optional `?version=` (the item's `version` as read) refuses with 409 an item raised again since (#5699). |
| POST | `/api/activity/inbox/ack-all` | I | Acknowledge all intents | React Activity presentation state; retained public client functions do not promise independent raw transport. The host's owner only (#5933). |
| GET | `/api/activity/rollups` | S | Aggregate runs by day/job/session | Independent monitoring; preserve activity README, SDK wire shapes and detailed stats contract. |
| GET | `/api/activity/runs` | S | List live roots and paginated history | Independent monitoring; preserve activity README, SDK wire shapes and detailed stats contract. |
| GET | `/api/activity/runs/:runId` | S | Read retained run detail or pruned rollup | Independent monitoring; preserve activity README, SDK wire shapes and detailed stats contract. |
| GET | `/api/activity/stats` | S | Read labeled runtime statistics and coverage | Independent monitoring; preserve activity README, SDK wire shapes and detailed stats contract. |
| GET | `/api/activity/turn-timings/summary` | S | Compare turn timings by build | The host's owner's diagnostics for the documented lifecycle timing contract ([who that is](integration-contract/http.md#activity-reads-reach-the-runs-account-5933), #5945). |
| POST | `/api/auth/login` | S | Verify password and issue owner cookie | Independent client access; preserve principal README and SDK PasskeySummary promises. |
| POST | `/api/auth/logout` | S | Revoke cookie session(s) and clear cookie | Independent client access; preserve principal README and SDK PasskeySummary promises. |
| GET | `/api/auth/methods` | S | Report available login methods | Independent client access; preserve principal README and SDK PasskeySummary promises. |
| DELETE | `/api/auth/passkey/:id` | S | Delete credential and revoke its sessions | Independent client access; preserve principal README and SDK PasskeySummary promises. |
| PUT | `/api/auth/passkey/:id` | S | Rename a credential | Independent client access; preserve principal README and SDK PasskeySummary promises. |
| GET | `/api/auth/passkey/list` | S | List credential summaries across RPs | Independent client access; preserve principal README and SDK PasskeySummary promises. |
| POST | `/api/auth/passkey/login-options` | S | Create authentication challenge/options | Independent client access; preserve principal README and SDK PasskeySummary promises. |
| POST | `/api/auth/passkey/login-verify` | S | Verify assertion and issue owner cookie | Independent client access; preserve principal README and SDK PasskeySummary promises. |
| POST | `/api/auth/passkey/register-options` | S | Create registration challenge/options | Independent client access; preserve principal README and SDK PasskeySummary promises. |
| POST | `/api/auth/passkey/register-verify` | S | Verify and store a passkey | Independent client access; preserve principal README and SDK PasskeySummary promises. |
| GET | `/api/auth/principals` | S | List live principals | Independent client access; preserve principal README and SDK PasskeySummary promises. |
| POST | `/api/auth/principals` | S | Mint a delegated agent credential | Independent client access; preserve principal README and SDK PasskeySummary promises. |
| DELETE | `/api/auth/principals/:id` | S | Revoke a principal and its descendants | Independent client access; preserve principal README and SDK PasskeySummary promises. |
| GET | `/api/auth/principals/:id/reference-grants` | S | List a principal's live reference-source grants | Owner authority for private reference acquisition (#2429); additive. |
| POST | `/api/auth/principals/:id/reference-grants` | S | Grant a principal a repository prefix and named host credential | Owner authority for private reference acquisition (#2429); additive. |
| DELETE | `/api/auth/principals/:id/reference-grants/:grantId` | S | Revoke one reference-source grant | Owner authority for private reference acquisition (#2429); additive. |
| POST | `/api/brain/add` | S | Capture content and report indexing outcome | Independent corpus clients; preserve CLI pass-through, capture recovery and sync lifetime promises. |
| GET | `/api/brain/briefing` | S | Read CLI briefing text | Independent corpus clients; preserve CLI pass-through, capture recovery and sync lifetime promises. |
| POST | `/api/brain/index` | S | Retry incremental indexing without recapture | Independent corpus clients; preserve CLI pass-through, capture recovery and sync lifetime promises. |
| GET | `/api/brain/list` | S | List filtered document summaries | Independent corpus clients; preserve CLI pass-through, capture recovery and sync lifetime promises. |
| GET | `/api/brain/search` | S | Search corpus and return degraded-mode warnings | Independent corpus clients; preserve CLI pass-through, capture recovery and sync lifetime promises. |
| GET | `/api/brain/stats` | S | Read current corpus statistics | Independent corpus clients; preserve CLI pass-through, capture recovery and sync lifetime promises. |
| GET | `/api/brain/stats/history` | S | Read recorded corpus-stat series | Independent corpus clients; preserve CLI pass-through, capture recovery and sync lifetime promises. |
| POST | `/api/brain/sync` | S | Stream a serialized repository sync | Independent corpus clients; preserve CLI pass-through, capture recovery and sync lifetime promises. |
| GET | `/api/drafts` | S | List live session drafts | Paired composer and independent clients (#979, D52); preserve revisions, receipts, tombstones, limits and the no-execution boundary. |
| GET | `/api/drafts/:id/code-changes` | S | Read the durable next-admission workspace write preference | Authenticated session clients; defaults off, principal-scoped drafts (#4295). |
| PUT | `/api/drafts/:id/code-changes` | S | Save `{ enabled: boolean }` for workspace changes | Durable before acknowledgement; no active-turn effect; preserves profile restrictions (#4295). |
| GET | `/api/drafts/:id/profile` | S | Read confirmed worker profile and enforced facts | Independent session clients; preserve policy lower bounds, principal scope and truthful unknown limits (#1663). |
| PUT | `/api/drafts/:id/profile` | S | Save a next-turn tightening preference | Independent session clients; preserve confirmed saves, current-turn profile and voice read-only authority (#1663). |
| GET | `/api/drafts/:draftId` | S | Read a draft's text and images | Paired composer and independent clients (#979, D52); preserve revisions, receipts, tombstones, limits and the no-execution boundary. |
| PUT | `/api/drafts/:draftId` | S | Create or replace a draft revision with If-Match | Paired composer and independent clients (#979, D52); preserve revisions, receipts, tombstones, limits and the no-execution boundary. |
| DELETE | `/api/drafts/:draftId` | S | Delete a draft, leaving a tombstone | Paired composer and independent clients (#979, D52); preserve revisions, receipts, tombstones, limits and the no-execution boundary. |
| POST | `/api/drafts/:draftId/attachments` | S | Store one draft image | Paired composer and independent clients (#979, D52); preserve revisions, receipts, tombstones, limits and the no-execution boundary. |
| POST | `/api/drafts/:draftId/bind` | S | Bind a draft to the session its accepted first message started | Paired composer and independent clients (#979, D52); preserve revisions, receipts, tombstones, limits and the no-execution boundary. |
| GET | `/api/markup/:requestId/source` | S | Read the source an open `markup_request` bound | Markup editor (#3975); only the request's own principal and turn, while it is open and the source keeps its bound hash. The file viewer previews images up to 25 MiB. |
| POST | `/api/markup/:requestId` | S | Upload one drawn markup layer for an open `markup_request` | Markup editor (#3975); only the request's own principal and turn, inclusive 52,428,800-byte layer cap, streaming body bound; preserve the general frame and mask limits. |
| POST | `/api/drafts/:draftId/files` | S | Store one composer file as a durable, read-only original | Composer file attachments (#3153); preserve streaming admission, idempotency receipts, draft and pool bounds and the no-execution boundary. |
| GET | `/api/attachments/:fileId` | S | Read back one referenced composer original after checking its digest | Composer file attachments (#3153); preserve the account rule over its uploader and the chats naming it (#5948), digest checking and the download headers. |
| GET | `/api/attachments/:fileId/preview` | S | Draw one SVG original as a PNG | SVG and BMP previews (#3986); preserve the original's account rule and digest check, and that no script, entity or outside reference of the SVG is used. |
| POST | `/api/drafts/:draftId/photo-set` | S | Create the draft's photo set, or answer the one it has | Photo sets (#6581); preserve one set per draft and that a set without a photo changes no draft. |
| GET | `/api/attachments/:setId/photos` | S | List a photo set's stored photos, contact sheets and deleted numbers | Photo sets (#6581); preserve the account rule of the set's attachment. |
| GET | `/api/attachments/:setId/photos/:number` | S | Read back one photo after checking its digest | Photo sets (#6581); preserve the account rule, digest checking and the download headers. |
| PUT | `/api/attachments/:setId/photos/:number` | S | Store one JPEG photo in an open set | Photo sets (#6581); preserve streaming admission, the upload key's receipt, the set, draft and pool bounds and numbers that are never used again. |
| DELETE | `/api/attachments/:setId/photos/:number` | S | Delete one photo of an open set | Photo sets (#6581); preserve that its number stays used. |
| GET | `/api/attachments/:setId/sheets/:number` | S | Read back one contact sheet after checking its digest | Photo sets (#6584); preserve the account rule, digest checking and the download headers. |
| PUT | `/api/attachments/:setId/sheets/:number` | S | Store one contact sheet of an open set, in place of those that show a photo of it | Photo sets (#6584); preserve that a finished set has a sheet for every photo or none, and never one that shows a deleted photo. |
| POST | `/api/attachments/:setId/finish` | S | Close a set that holds photos, so it can be sent | Photo sets (#6581); preserve that only a finished set is sent. |
| POST | `/api/attachments/:setId/reopen` | S | Open a finished set for more photos | Photo sets (#6581); preserve that a held or sent set stays closed and that the draft moves to a new revision. |
| GET | `/api/files/content` | S | Read content metadata/text or raw bytes | Independent content clients and SDK service-worker policy; raw API media remains network-only. |
| GET | `/api/files/html` | I | Serve an HTML file for the sandboxed, script-running preview | React file viewer iframe and "Open in new tab" link (#1084); browser-rendered UI transport. Its isolation headers are specified below. |
| POST | `/api/files/keep` | I | Copy one scratch file to a brain path the owner chose | Owner-only Keep in brain (#5704) in the file viewer; paired UI transport. Its authority, refusals and write path are specified below. |
| GET | `/api/files/links` | I | Discover sharing or list active links | Owner-only Files controls. |
| POST | `/api/files/links` | I | Publish one reviewed HTML snapshot | Owner-only Files confirmation. |
| DELETE | `/api/files/links/:id` | I | Revoke a public link | Owner-only Files controls, independent of the source file. |
| GET | `/api/files/resolve` | I | Resolve ancestor navigation and existence | React file browser; view/navigation helpers are paired UI transport. |
| GET | `/api/files/tree` | I | List browsable directory entries | React file browser; view/navigation helpers are paired UI transport. |
| GET | `/api/files/wikilinks` | I | Read or refresh cached slug-to-path map | React file browser; view/navigation helpers are paired UI transport. |
| GET | `/api/files/untrusted` | I | Read one path's untrusted mark as this principal may see it | React Files toolbar (#2673); paired UI transport. Its authority and disclosure rules are specified below. |
| PUT | `/api/files/untrusted` | I | Mark a readable file untrusted | React Files toolbar (#2673); paired UI transport. Its authority and disclosure rules are specified below. |
| DELETE | `/api/files/untrusted` | I | Clear a present or retained mark (owner only) | React Files toolbar and `Marked untrusted` list (#2673); paired UI transport. Its authority rules are specified below. |
| GET | `/api/files/untrusted/list` | I | List the marks this principal may see | React `Marked untrusted` list (#2673); paired UI transport. Its disclosure rules are specified below. |
| GET | `/api/geo/coastline` | S | Read attributed map geometry for a bounding box | Independent map clients; preserve show_block map HTTP promise and graceful geometry degradation. |
| GET | `/api/governance/roadblocks` | I | Retained roadblock rankings for the paired activity bridge | #1672; authenticated and local-only. The additive `query_activity` scope is the supported agent contract. Counts only the episodes of turns the caller's account may read, and host material for the host's owner (#5946, [contract](integration-contract/http.md#governance-reads-and-a-turns-apify-spend-answer-only-the-callers-account-additive-5946)). |
| GET | `/api/governance/events` | S | Read the governance events kept with session history | Independent diagnostics and the roadblock report; additive #1651 ([contract](integration-contract/http.md#governance-events-additive-1651)). Versioned per kind; never renders to the user. Additively (#5946, [contract](integration-contract/http.md#governance-reads-and-a-turns-apify-spend-answer-only-the-callers-account-additive-5946)), each event reaches its chat's account and one of no chat the host's owner, chosen before `limit`; another account's `?session=` answers as an unknown id. |
| GET | `/api/graph/clusters` | I | Read clustered presentation graph | React graph views; no independent HTTP guarantee. The CLI, MCP and core query contracts apply separately. |
| GET | `/api/graph/discovery` | I | Read root-based discovery subgraph | React graph views; no independent HTTP guarantee. The CLI, MCP and core query contracts apply separately. |
| GET | `/api/graph/maintenance` | I | Read graph maintenance findings | React graph views; no independent HTTP guarantee. The CLI, MCP and core query contracts apply separately. |
| GET | `/api/graph/meta` | I | Read graph availability and provenance | React graph views; no independent HTTP guarantee. The CLI, MCP and core query contracts apply separately. |
| GET | `/api/graph/neighborhood` | I | Read bounded local presentation subgraph | React graph views; no independent HTTP guarantee. The CLI, MCP and core query contracts apply separately. |
| GET | `/api/health` | S | Probe SQLite liveness without identity | Health probes and React connectivity; preserve public minimal response without identity. |
| GET | `/api/hygiene/review` | S | Read the durable review strip and pending Action | Independent clients and hygiene review controls; preserve SDK review/read shapes. |
| POST | `/api/hygiene/review` | S | Start, pause, resume or refresh human review | Human principal authority and one pending Action; preserve SDK command/read shapes. |
| GET | `/api/hygiene/review/details/:itemId` | S | Read the owner-only recorded facts behind a private managed-worktree card | Owner principal only, per request; never cached or replicated. Preserve SDK details shapes. |
| POST | `/api/hygiene/review/preview` | S | Bind typed handler input to a current CLI preview | Human principal authority, stored option and version; preserve SDK preview shapes. |
| POST | `/api/internal/inbox/poke` | S | Recover and trigger the Queue lifecycle | Generated-host cron caller; independent boot bearer token plus actual loopback socket. See the [runtime specification](inbox-runtime.md). |
| GET | `/api/models` | S | Read full catalog including hidden profiles | Independent chat clients; preserve model README and SDK ModelCatalogResponse/hidden-set promises. |
| PUT | `/api/models/billing` | I | Replace billing classification overrides | React settings: incidental configuration transport; no independent HTTP promise. Supported hidden-set override listed separately. |
| PUT | `/api/models/custom` | I | Replace custom OpenRouter model IDs | React settings: incidental configuration transport; no independent HTTP promise. Supported hidden-set override listed separately. |
| PUT | `/api/models/default` | I | Replace preferred model selection | React settings: incidental configuration transport; no independent HTTP promise. Supported hidden-set override listed separately. |
| PUT | `/api/models/hidden` | S | Replace hidden-profile set | README and SDK explicitly name this route; hidden profiles remain usable by pinned sessions. |
| GET | `/api/models/pricing` | I | Read pricing-table freshness | React settings: incidental configuration transport; no independent HTTP promise. Supported hidden-set override listed separately. |
| POST | `/api/models/refresh` | S | Force model discovery refresh | Independent chat clients; preserve model README and SDK ModelCatalogResponse/hidden-set promises. |
| PUT | `/api/models/thinking` | I | Replace reasoning-effort overrides | React settings: incidental configuration transport; no independent HTTP promise. Supported hidden-set override listed separately. |
| GET | `/api/modules` | I | List configured modules, including unavailable neighbors | React module settings; CLI module/settings contracts remain binding. |
| GET | `/api/modules/:name/settings` | I | Read schema, values, provenance and revision | React module settings; CLI module/settings contracts remain binding. |
| PUT | `/api/modules/:name/settings` | I | Validate and commit JSON overrides with If-Match | React module settings; CLI module/settings contracts remain binding. |
| POST | `/api/modules/:name/settings/preview` | I | Validate a draft and compute module notes without writing | React module settings; CLI module/settings contracts remain binding. |
| POST | `/api/modules/:name/migration/preview` | I | Preview a module-owned content migration | React module settings; CLI module/settings contracts remain binding. |
| POST | `/api/modules/:name/migration` | I | Apply the reviewed migration atomically | React module settings; CLI module/settings contracts remain binding. |
| POST | `/api/modules/:name/state` | I | Activate or park a configured workflow | React module settings; CLI module/settings contracts remain binding. |
| POST | `/api/modules/:name/actions/:id` | I | Run a declared module CLI action using saved settings | React module settings; CLI module/settings contracts remain binding. |
| POST | `/api/pi-auth/login` | I | Start configured vendor OAuth flow | Pi settings UI; configured-vendor-specific administrative transport, not brain session authentication. |
| DELETE | `/api/pi-auth/login/:id` | I | Cancel vendor login flow | Pi settings UI; configured-vendor-specific administrative transport, not brain session authentication. |
| GET | `/api/pi-auth/login/:id` | I | Poll vendor login flow | Pi settings UI; configured-vendor-specific administrative transport, not brain session authentication. |
| POST | `/api/pi-auth/logout` | I | Remove configured vendor credential | Pi settings UI; configured-vendor-specific administrative transport, not brain session authentication. |
| GET | `/api/pi-auth/providers` | I | Read configured vendor credential status | Pi settings UI; configured-vendor-specific administrative transport, not brain session authentication. |
| GET | `/api/providers` | S | Read visible profiles and backend capabilities | Independent chat clients; preserve model README and SDK ModelCatalogResponse/hidden-set promises. |
| GET | `/api/push/public-key` | S | Read VAPID application-server public key | SDK push renewal and custom PWA clients; preserve principal ownership and private-key exclusion. |
| POST | `/api/push/subscribe` | S | Bind/renew a browser subscription | SDK push renewal and custom PWA clients; preserve principal ownership and private-key exclusion. |
| GET | `/api/push/subscriptions` | S | Inspect caller-owned subscription summaries | SDK push renewal and custom PWA clients; preserve principal ownership and private-key exclusion. |
| POST | `/api/push/zone` | I | Refresh a client context's reported notification zone | React lifecycle refresh for client-local Action notice timing; registration carries the device zone through the supported subscribe input. |
| POST | `/api/push/unsubscribe` | S | Remove caller-owned subscription | SDK push renewal and custom PWA clients; preserve principal ownership and private-key exclusion. |
| POST | `/api/render` | S | Render supplied document to PNG or PDF | Independent share/render clients; preserve RenderRequest, renderer seam and 501 without renderer. |
| GET | `/api/sessions` | S | List backend sessions with partial availability | Independent session clients; preserve SDK ChatSession/history shapes and partial-backend availability behavior. |
| GET | `/api/sessions/:id/code-changes` | S | Read the durable next-admission workspace write preference | Authenticated session clients; defaults off, principal-scoped drafts (#4295). |
| PUT | `/api/sessions/:id/code-changes` | S | Save `{ enabled: boolean }` for workspace changes | Durable before acknowledgement; no active-turn effect; preserves profile restrictions (#4295). |
| GET | `/api/sessions/:id/profile` | S | Read confirmed worker profile and enforced facts | Independent session clients; preserve policy lower bounds, principal scope and truthful unknown limits (#1663). |
| PUT | `/api/sessions/:id/profile` | S | Save a next-turn tightening preference | Independent session clients; preserve confirmed saves, current-turn profile and voice read-only authority (#1663). |
| GET | `/api/sessions/:id` | S | Read owning-backend session transcript | Independent session clients; preserve SDK ChatSession/history shapes and partial-backend availability behavior. |
| GET | `/api/sessions/:sessionId/turns/:turnId/revert/plan` | S | Review eligible and excluded history paths | Current human principal; exact session/turn; optional action revert/restore. |
| GET | `/api/sessions/:sessionId/turns/:turnId/revert` | S | Read latest original history receipt | Bound to current principal/session/source turn; never retries effects. |
| GET | `/api/sessions/:sessionId/turns/:turnId/revert/:operationId` | S | Reconcile one original operation | Same bound identity; missing receipt stays unavailable. |
| POST | `/api/compute/jobs/:id/abandon` | S | Accept an uncertain hosted compute outcome | Authenticated owner only. [Contract](integration-contract/http.md#hosted-compute-abandonment). |
| POST | `/api/chat-deletions` | S | Delete the caller's own chat's local history | Authenticated owner only; stable caller operation identity; content-free per-store outcomes (#3230). |
| GET | `/api/chat-deletions/:operationId` | S | Read one deletion operation's current receipt | Read-only and owner-scoped; one content-free `not_admitted` for every miss (#3455). |
| POST | `/api/sessions/:sessionId/turns/:turnId/revert` | S | Start a user-only journaled revert or restoration | Stable caller operation identity; raw stale-state comparison; gate and shared server locks. |
| GET | `/api/sessions/:sessionId/turns/:turnId/journal` | S | Read retained turn observations | Owner, ambient, or the delegated principal that ran the turn (403 otherwise); exact session/turn ownership; nullable unknown facts and explicit expiry. |
| GET | `/api/sessions/:sessionId/turns/:turnId/journal/:sequence/preview` | S | Read a bounded text preview | Owner, ambient, or the delegated principal that ran the turn (403 otherwise); raw UTF-8 bytes; explicit size/line/binary fallback, no coercion. |
| GET | `/api/sessions/:sessionId/turns/:turnId/journal/:sequence/:side` | S | Download a retained raw version | Owner, ambient, or the delegated principal that ran the turn (403 otherwise); before/after only; durable read lease, no direct hash access. |
| GET | `/api/sessions/:sessionId/turns/:turnId/journal/code/preview` | S | Preview one checkout's owned endpoint diff | Exact session/turn/checkout; no source object-store dependency. |
| POST | `/api/sessions/:sessionId/turns/:turnId/journal/code/revert` | S | Confirm a checkout revert | Current owner, stable operation identity and fresh matching endpoint; otherwise conflict. 503 `capability_unavailable` when native storage does not answer (#3135). |
| GET | `/api/sessions/:sessionId/turns/:turnId/journal/code/revert/:id` | S | Reconcile a checkout history action | Principal/session/turn-bound read; never repeats effects. |
| GET | `/api/journal/configuration-coverage` | S | Read the brain's current untraced configuration-input set | Latest complete inventoried turn only; explicit `unknown`, never an empty list. |
| GET | `/api/agent-policy` | I | Read shared admission policy and reported enforcing limits | Read-only Devices & agents facts; no editor or duplicate policy cache. |
| GET | `/api/policy-proposals/:turnId/:requestId` | I | Read one principal-owned policy request receipt | Same-request reconciliation only; never writes or reactivates approval. |
| GET | `/api/trust-settings` | I | Read trust policy data and publication availability | Paired Security settings transport; authenticated sanitized reads expose mutationAllowed, while only live password/passkey owners mutate; origin/tunnel enforcement is independent from unavailable repository enforcement. |
| GET | `/api/trust-settings/:request` | I | Read one owner-bound trust publication receipt and review | Same-request reconciliation only; never republishes or resolves a taint trigger. |
| POST | `/api/trust-settings/prepare` | I | Prepare one exact-base trust change | Paired Security settings transport; same-origin JSON and live owner authority; repository create/edit independently verifies host metadata. |
| POST | `/api/trust-settings/commit` | I | Publish the exact owner-reviewed trust change | Shared descriptor-bound publisher; bounded durable receipt; enforced origin/tunnel publication joins live admission fences, while repository publication remains unavailable. |
| GET | `/api/sessions/:id/safety` | S | Read bounded revisioned host safety evidence | Authenticated principal of the history owner's account (#3952); immutable records, snapshot aggregate/high-water, scoped cursor, explicit coverage/unavailable, no mutation (#3604). |
| POST | `/api/sessions/:id/safety/reviews/prepare` | S | Prepare review of one finalized safety occurrence | Live password-mode human owner, exact Origin and bounded JSON; host-issued body/brain/principal/generation-bound handle (#3603). |
| POST | `/api/sessions/:id/safety/reviews/:requestId/commit` | S | Commit or read back one individual safe verdict | Live owner rechecked on the acquired FULL transaction and final response; immutable receipt plus fresh aggregate, no bulk clear or standing rule (#3603). |
| POST | `/api/sessions/:id/safety/reviews/host/prepare` | S | Prepare one host's named finalized inputs as one decision | Live password-mode human owner, exact Origin and bounded JSON; at most 100 distinct inputs, each with host-verified provenance for the named host; host-issued body/brain/principal/generation-bound handle (#5979). |
| POST | `/api/sessions/:id/safety/reviews/host/:requestId/commit` | S | Commit or read back one per-host decision | Live owner rechecked on the acquired FULL transaction and final response; every named input or none, one request ID on every covered input; never an unnamed or later input (#5979). |
| POST | `/api/sessions/:id/safety/reviews/group/prepare` | S | Prepare one (source, detector, turn) group's named finalized inputs as one decision | Live password-mode human owner, exact Origin and bounded JSON; at most 100 distinct inputs, which the host's own records must place in one source, one detector and one turn; host-issued body/brain/principal/generation-bound handle (#6023). |
| POST | `/api/sessions/:id/safety/reviews/group/:requestId/commit` | S | Commit or read back one source-turn group decision | Live owner rechecked on the acquired FULL transaction and final response; every named input or none, one request ID on every covered input; never an unnamed or later input (#6023). |
| POST | `/api/sessions/:id/safety/reviews/future/prepare` | S | Prepare one selected verdict and optional future source rule | Live password-mode human owner, exact Origin and bounded JSON; host-attested origin/tunnel and exact evidence revision; no publication or verdict yet (#3611). |
| POST | `/api/sessions/:id/safety/reviews/future/commit` | S | Publish the reviewed rule then commit its original selected verdict | Same live owner/session authority; exact review ID and reviewed-bytes hash; durable publication proof precedes verdict; retries never republish (#3611). |
| POST | `/api/sessions/:id/safety/reviews/future/status` | S | Read retained combined completion and current rule presence | Same live owner, exact Origin and bounded JSON session/occurrence; read-only, redacted uncommitted verdict handles, JSON null for unretained receipts (#3611). |
| POST | `/api/sessions/:id/safety/reviews/future/host/prepare` | S | Prepare one host's "Save rule": a reviewed rule plus its named inputs as one decision, or the rule alone | Live password-mode human owner, exact Origin and bounded JSON; selector from the host's record of a named input with verified provenance; the per-host review's refusals; no publication or verdict yet (#5985). |
| POST | `/api/sessions/:id/safety/reviews/future/host/commit` | S | Publish the reviewed rule then commit the bound per-host decision | Same live owner/session authority; exact review ID and reviewed-bytes hash; durable publication proof precedes the decision; retries never republish (#5985). |
| POST | `/api/sessions/:id/safety/reviews/future/host/status` | S | Read a host's retained "Save rule" completion and current rule presence | Same live owner, exact Origin and bounded JSON session/host; read-only, redacted uncommitted verdict handles, JSON null for unretained receipts (#5985). |
| POST | `/api/sessions/:id/safety/reviews/future/host/scope` | S | Read the domain a domain rule would save for one input, or why there is none | Same live owner, exact Origin and bounded JSON session/input; the input's own record with verified provenance and the shipped Public Suffix List; read-only; only where the host enforces domain rules (#5976). |
| GET | `/api/sessions/:id/network-grants` | S | List active standing network grants for a chat | Authenticated owner of the session's account (#3595); read-only, `Cache-Control: no-store`, reflects live taint-class suspension. |
| DELETE | `/api/sessions/:id/network-grants/:grantId` | S | Revoke one standing network grant for a chat | Authenticated owner of the session's account (#3595); records `network_grant_revoked`, `Cache-Control: no-store`, affects later connections only. |
| GET | `/api/sessions/:id/github/:owner/:repo/:number/:part` | I | Page one part of a GitHub object a session's GitHub tool result returned | Chat GitHub components (#3796, #3795); owner account only, display data never provider context, no compatibility guarantee. |
| GET | `/api/sessions/:id/github/avatars/:login` | I | Serve the avatar of a login in a session's GitHub results from this origin | Chat GitHub components (#3796, #3795); owner account only, magic-byte image check, bounded in-memory cache, every failure 404. |
| GET | `/api/sessions/:id/google/gmail/messages/:message/body` | I | Serve the whole text body of a Gmail message a session's Gmail read returned | Chat Gmail components (#4207); owner account only, decided again under the current policy and hidden labels, display data never provider context, no compatibility guarantee; 503 `capability_unavailable` in local mode without trust (#3136). |
| GET | `/api/google/approvals` | I | List this owner's remembered Google approvals for this brain | Google approval management (#4212); current human owner only, `private, no-store`, read-only, never grants authority ([section](#google-approval-management-internal-4212)). |
| POST | `/api/google/approvals/revoke` | I | Revoke one remembered Google approval | Google approval management (#4212); matches only this principal, brain and approval id. |
| GET | `/api/sessions/:id/google/allowances` | I | List the live Google allowances of one owned chat | Google approval management (#4212); current chat owner only, old epochs, expired grants, changed policies and normal-policy chats excluded. |
| POST | `/api/sessions/:id/google/allowances/revoke` | I | Revoke every entity granted on one card in one owned chat | Google approval management (#4212); current chat owner only, matches this principal's session and card. |
| GET | `/api/sessions/:id/google/read-grants` | I | List the live Google read grants of one owned chat | Google read approvals (#4207); current Google owner who owns the chat, `private, no-store`, never creates authority ([section](integration-contract/http.md#google-read-grants-additive-4207)). |
| POST | `/api/sessions/:id/google/read-grants/end` | I | End one Google read grant of one owned chat | Google read approvals (#4207); same owner rule, strict JSON `{ id }`, matches only this session, principal, brain and grant id. |
| GET | `/api/sessions/:id/google/inverses` | I | List one owned chat's recorded Google changes, with Gmail undo or Calendar compensation availability, and every change whose outcome is unknown | Gmail undo (#4217); current Google owner who owns the chat, `private, no-store`, read-only ([section](#gmail-undo-internal-4217)). |
| POST | `/api/sessions/:id/google/inverses/compensation` | I | Preview or separately approve a Calendar change for one journal entry | Current owner of the chat, private and no-store. Only an exact card answer can dispatch ([contract](integration-contract/http.md#calendar-compensation-additive-4226)). |
| POST | `/api/sessions/:id/google/inverses/undo` | I | Undo one reversible Gmail write of one owned chat | Gmail undo (#4217); same owner rule, strict JSON `{ inverseId }`; an owner action, so no approval card and no training gate; held by the disconnect fence, refusing `disconnected` while Google is disconnected (#5756) ([section](#gmail-undo-internal-4217)). |
| GET | `/api/google/training-confirmations` | I | List the owner's "does not train on my data" confirmations | Google training warning (#5127); current Google owner, `private, no-store`; only `POST …/confirm` creates one, a voice provider's, from Settings (#4218) ([section](integration-contract/http.md#google-training-confirmations-additive-5127)). |
| POST | `/api/google/training-confirmations/withdraw` | I | Withdraw one training confirmation | Google training warning (#5127); same owner rule, strict JSON `{ id }`, matches only this brain; applies to the next Google call and to the next model request of a chat that holds Google results (#5547). A Google disconnect deletes every confirmation for the disconnected account (#5547). |
| POST | `/api/google/training-confirmations/confirm` | I | Give a voice provider's training confirmation from Settings | Google training warning (#5127, #4218); same owner rule, strict JSON `{ recipient, account }`; a voice recipient for the policy's account only, and only while the credential is available and connected to that account; records the row a warning card records; 503 `capability_unavailable` in local mode without trust (#3136) ([section](integration-contract/http.md#google-training-confirmations-additive-5127)). |
| GET | `/api/google/disconnect` | S | Preview the owner's Google disconnect: the credential's state, the chats marked as holding Google data, an earlier disconnect's unfinished chat deletions, the stores it purges and what it cannot reach | Google disconnect (#5124) and the Settings panel (#4218); current Google owner only, `private, no-store` ([section](integration-contract/http.md#google-disconnect)). |
| POST | `/api/google/disconnect` | S | Close Google admission, revoke the grant at Google, remove the token, purge the host's Google stores, delete every training confirmation for the account, delete every reviewed marked chat the owner does not keep and continue an earlier disconnect's unfinished deletions | Same owner rule; strict JSON `{ reviewed, keep }`; 409 when a chat was marked since the preview, changing nothing; a failed revocation still purges and names the manual step (`revocation_failed`); the answer is `partial` when a local step did not finish, a disconnect record that could not be written included (#5571); the account's training confirmations go (#5547), so a reconnect warns again; since #5128 the account's Google write state goes too, a kept chat's included: inverses with their snapshots and undo state, session allowances, send locks, and the ledger's remembered approvals and sent digests; `unrecordedWrites` counts the cancelled Gmail and Calendar writes that may have reached Google and still ran when the purge began, whose audit lines are not kept (#5756), an upper bound (#5604). |
| GET | `/api/google/status` | I | Read Google settings for Gmail and Calendar, the connected account and its grant against the policy, the Workspace MCP endpoints and their last check, the policy's `google` block and the voice confirmation's binding | Google settings (#4218); current Google owner only, `private, no-store`; the read never contacts Google itself, and starts the endpoint check, once per change it sees, when a service is newly turned on or the account newly available (#6014); in local mode without trust it starts none and says why in `refusal` (#3136) ([section](#google-settings-internal-4218)). |
| POST | `/api/google/endpoints/check` | I | Check that each Workspace MCP endpoint the policy turns on answers | Google settings (#4218); same owner rule, strict JSON `{}`; one `tools/list` per endpoint (each request at most twice, page by page), never a mail read or a tool call; an endpoint that answered names the allow-listed tools its catalog lacks (`missingTools`, additively, #5599), and of those the ones it lists in a shape the host does not accept (`incompatibleTools`, additively, #5604); one check per host at a time, a second request joining it; under the disconnect fence and stopped by shutdown; 409 while the credential is unavailable, sending nothing; 503 `capability_unavailable` in local mode without trust (#3136), sending nothing. |
| POST | `/api/google/policy` | I | Propose one Settings › Google policy edit for the owner's review | Google settings (#4218); same owner rule, strict JSON `{ edit, baseHash }`; writes nothing. |
| POST | `/api/google/policy/:turnId/:requestId` | I | Answer one Settings › Google policy review | Google settings (#4218); the proposing owner only, strict JSON `{ approve }`; only an approval writes, a repeated answer reads the recorded outcome. |
| GET | `/api/sessions/:id/attachment-reads` | S | Read a session's recorded attachment reads, outcome and scope only | Sent-row read states (#3589, #3155); preserve the session and message-reference filters, no text and no provider path. |
| GET | `/api/sessions/:id/recovery` | S | Read a session's latest accepted work and pending interactions | Trackers and independent session clients (#964, D52); preserve the revision ordering, Activity terminal proof, honest unknown and the no-execution boundary. |
| POST | `/api/queue` | S | Queue authenticated CLI intake without filing content | CLI and independent intake clients; preserve explicit key, provenance and queue receipt. |
| GET | `/api/schedules` | S | List stored scheduled tasks, cancelled ones included | CLI and independent schedule clients; preserve keys, receipts, operator approval and the no-execution boundary. |
| POST | `/api/schedules` | S | Publish an approved schedule proposal | CLI and independent schedule clients; preserve keys, receipts, operator approval and the no-execution boundary. |
| POST | `/api/schedules/:id/cancel` | S | Cancel future and unstarted work of one task | CLI and independent schedule clients; preserve keys, receipts, operator approval and the no-execution boundary. |
| POST | `/api/schedules/:id/reconcile` | S | Reopen a task paused by a restore or an unknown effect | CLI and independent schedule clients; preserve keys, receipts, operator approval and the no-execution boundary. |
| GET | `/api/schedules/due` | S | Read due candidates without claiming them | CLI and independent schedule clients; preserve keys, receipts, operator approval and the no-execution boundary. |
| POST | `/api/schedules/proposals` | S | Store a schedule proposal for review | CLI and independent schedule clients; preserve keys, receipts, operator approval and the no-execution boundary. |
| POST | `/api/schedules/proposals/:id/approve` | S | Record a verified operator approval | CLI and independent schedule clients; preserve keys, receipts, operator approval and the no-execution boundary. |
| POST | `/api/share` | S | Stage and queue confirmed untrusted share payload | SDK share-target and custom PWA shells; preserve ShareIntakeResult and body-unread fallback. |
| GET | `/api/skills` | I | List built-in and custom skills | React skill settings; integration directories and UI editor transport are internal. CLI/module/skill formats retain their own guarantees. |
| POST | `/api/skills` | I | Create custom skill and sync agent links | React skill settings; integration directories and UI editor transport are internal. CLI/module/skill formats retain their own guarantees. |
| DELETE | `/api/skills/:name` | I | Delete custom skill and sync | React skill settings; integration directories and UI editor transport are internal. CLI/module/skill formats retain their own guarantees. |
| GET | `/api/skills/:name` | I | Read skill detail and files | React skill settings; integration directories and UI editor transport are internal. CLI/module/skill formats retain their own guarantees. |
| PUT | `/api/skills/:name` | I | Replace custom skill content and sync | React skill settings; integration directories and UI editor transport are internal. CLI/module/skill formats retain their own guarantees. |
| POST | `/api/skills/:name/enabled` | I | Change enabled state and sync | React skill settings; integration directories and UI editor transport are internal. CLI/module/skill formats retain their own guarantees. |
| POST | `/api/skills/install/github` | I | Install skills from GitHub and sync | React skill settings; integration directories and UI editor transport are internal. CLI/module/skill formats retain their own guarantees. |
| POST | `/api/skills/install/zip` | I | Install uploaded skill archive and sync | React skill settings; integration directories and UI editor transport are internal. CLI/module/skill formats retain their own guarantees. |
| GET | `/api/status` | S | Read protected operational/runtime status | Independent monitoring and React status; preserve release/runtime/subscription promises. |
| POST | `/api/status/safety-recording/recover` | S | The host's owner's fallback: clear a latched safety recorder whose producers have stopped | The host's owner's tooling when automatic recovery cannot run, including the operator under `none` and `tailscale` (#5945); additive #3810 ([contract](integration-contract/http.md#safety-recording-status-additive-3810)). Refuses with 409 `producers_open`, changing nothing, while any safety producer is open. |
| POST | `/api/status/worker-host` | S | Re-run the agent worker host probe and return what it recorded | React "Check again" and independent monitoring; additive #1632 ([contract](integration-contract/http.md#worker-host-status-additive-1632)). Admits no turn. |
| POST | `/api/track-upload` | I | Validate and stage composer track originals | Paired React composer transport; the published file-reference wire/block behavior remains its own contract. |
| GET | `/api/tracks` | I | Resolve canonical imported-track evidence | Paired React track-block/export transport; no independent retrieval API selected. |
| GET | `/api/tool-permissions` | I | List remembered always-allow grants | React approval settings; paired administrative transport. Permission behavior remains governed by its own contract. |
| DELETE | `/api/tool-permissions/:tool` | I | Revoke one remembered grant | React approval settings; paired administrative transport. Permission behavior remains governed by its own contract. |
| GET | `/api/voice/personas` | S | List live-conversation personas, Standard first, without instruction text | Human owner/ambient only; others get an empty 403. |
| POST | `/api/voice/personas` | S | Create a persona file under `_voice/personas` | Human owner/ambient only; 409 `PERSONA_EXISTS`/`PERSONA_LIMIT`. |
| GET | `/api/voice/personas/:id` | S | Read one persona with its plain-text instructions | Human owner/ambient only. |
| PUT | `/api/voice/personas/:id` | S | Replace a persona at its current revision | Human owner/ambient only; stale writes return 409 `PERSONA_CHANGED` with `current`. |
| DELETE | `/api/voice/personas/:id` | S | Delete a persona at its current revision | Human owner/ambient only; a selected persona's selection becomes Standard first. |
| GET | `/api/settings/voice` | S | Read the live-service default and the live persona selection, each with its revision | Human owner/ambient only; independent of the model and dictation defaults. |
| PUT | `/api/settings/voice` | S | Save the live-service default and/or the live persona selection at their revisions | Owner human session or ambient human only, 403 empty body otherwise; stale writes return 409 `LIVE_SETTINGS_CHANGED` or `LIVE_PERSONA_CHANGED`. |
| GET | `/api/secrets` | S | List the host secret store's status and each secret's name, bound origins, placement and timestamps; never a value | Host owner only (never a proxy user or delegated agent) (#5703); `private, no-store`. See [host secrets](integration-contract/http.md#host-secrets). |
| PUT | `/api/secrets/:name` | S | Create or replace a host secret, or narrow an existing secret's origins without its value | Host owner only (never a proxy user or delegated agent), exact Origin; widening without the value is 409 `value_required`; an unusable store is 503. |
| DELETE | `/api/secrets/:name` | S | Delete a host secret | Host owner only (never a proxy user or delegated agent), exact Origin; 404 `not_found`. |
| POST | `/api/secret-requests/:requestId` | S | Store the value the owner entered on an open `secret_request` card | Secret capture card (#5703); the request's own principal and turn, human owner/ambient only, exact Origin, `{ "value" }` JSON; a refused value leaves the card open; the response and the tool result never hold the value. |
| POST | `/api/secret-requests/:requestId/decline` | S | Decline an open `secret_request` card | Secret capture card (#5703); the request's own principal and turn, exact Origin; the tool answers `stored: false`. |
| GET | `/api/voice/providers` | S | Read registered dictation providers and effective selection; never mint | Authenticated discovery, no-store. |
| GET | `/api/voice/dictation/settings` | S | Read brain-wide dictation choice, SMART mode and revision | Independent of live conversation settings. |
| PUT | `/api/voice/dictation/settings` | S | Save dictation choice with If-Match revision | Human owner/ambient only; stale writes never overwrite. |
| GET | `/api/voice/capabilities` | S | Read active-provider capabilities without minting a credential | Saved-audio discovery and independent clients; additive #1021 contract. |
| GET | `/api/voice/recordings/:recordingId/transcription` | S | Read an account-owned durable transcription receipt | Saved-audio status recovery; never dispatches a provider. |
| PUT | `/api/voice/recordings/:recordingId/transcription` | S | Explicitly upload or retry saved audio | Account ownership, verified hash, bounded body and durable claim protect idempotency. |
| DELETE | `/api/voice/recordings/:recordingId/transcription` | S | Erase transcript text and retain a tombstone | Explicit acceptance/discard; delayed uploads cannot reopen consumed ids. |
| GET | `/api/voice/keyterms` | S | Read or rebuild domain keyterms | Independent speech clients; preserve SDK VoiceSessionResponse, deprecated token transition and keyterm shapes. |
| GET | `/api/voice/overrides` | S | Read pronunciation replacements | Independent speech clients; preserve SDK VoiceSessionResponse, deprecated token transition and keyterm shapes. |
| POST | `/api/voice/session` | S | Mint active-provider dictation session | Independent speech clients; preserve SDK VoiceSessionResponse, deprecated token transition and keyterm shapes. |
| POST | `/api/voice/token` | S | Mint deprecated Deepgram token response | Independent speech clients; preserve SDK VoiceSessionResponse, deprecated token transition and keyterm shapes. |
| GET | `/api/vpn-check` | I | Probe authenticated reachability and name the account partition | React ConnectionGate probe; mode-independent {vpn:true} is UI transport, not a VPN assertion for integrations. Additive `accountKey` names the device-local account partition ([contract](integration-contract/http.md#account-partition-key-additive-1014)). |
| GET | `/api/web-search` | I | Read backend web-search settings | 503 when pi is configured but its package is missing or does not export `webSearchSettings`. Pi settings UI; backend-specific config editor rather than a query API. |
| PUT | `/api/web-search` | I | Update provider routing/keys for conversations started afterwards | 503 as for `GET`. Pi settings UI; backend-specific config editor rather than a query API. |
| GET | `/api/apify` | I | Read Apify provider state, policy and spend | Additively #3580: `actor_approvals: [{ actor_id, actor, approved_at }]` lists remembered Actor approvals, timestamp in Unix milliseconds.  Settings UI (#3159, #3163); live human owners only. Reports `disabled`, `authentication_required`, `configured` or `unavailable`; never a token. Contacts Apify only while the policy enables it. Additively since #3163 also `policy` (the effective `apify` block, each grant's `active`/`expired`/`other_account` status, the policy hash an edit names as its base) and `spend` (`ledger` `absent`/`read`/`unavailable`, today's account-wide and brain ledger scopes, and unsettled runs, never as $0). `?session=&turn=` adds that turn's scope; another account's chat reads as an unknown session's, with nothing spent (#5946, [contract](integration-contract/http.md#governance-reads-and-a-turns-apify-spend-answer-only-the-callers-account-additive-5946)). Without it, `spend.unresolved` lists only the runs of chats the caller may act on, chosen before its cap of 50; the day, brain and coverage figures still count every run (#5951). `?refresh=1` re-verifies the token and settles open runs first. In local mode without trust it answers 503 `capability_unavailable` and sends nothing (#3136). |
| POST | `/api/apify/actors/revoke` | I | Revoke one remembered Actor approval | Live human owners only. Strict `{ actor_id }`, immutable alphanumeric id. Returns `{ revoked: true }`; idempotent, scoped to brain, principal and bound account; 503 `capability_unavailable` in local mode without trust (#3136): only Apify can say which account is bound. |
| POST | `/api/apify/account` | I | Confirm the token's changed Apify account | Settings UI (#3159); live human owners only. Starts a new authority generation; accepts no token. |
| POST | `/api/apify/policy` | I | Propose one Apify setting through the policy-change review | Settings UI (#3163); live human owners only. `{ change, base_hash }` names exactly one of `enabled`, `discovery`, `actors` or `remove_grant` and the policy version it changes. Returns `{ turn_id, request_id, review }` with a pending `PolicyChangeReview` of the complete proposed `governance.md`; writes nothing. 409 when the policy changed since it was read; 422 when the file cannot be rewritten exactly. |
| POST | `/api/apify/policy/:turnId/:requestId` | I | Answer that exact review | Settings UI (#3163); only the proposing owner. `{ approve }`; an approval lets the existing policy writer publish it inside a user journal window. A repeated or late answer returns the recorded receipt and never writes again; a lost answer is reconciled through `GET /api/policy-proposals/:turnId/:requestId`. |
| POST | `/api/brain/sync/policy/:turnId/:requestId` | I | Answer a sync's incoming policy review | Sync panel (#4256); only the owner whose sync opened it. `{ approve }`; an approval lets the existing policy writer publish the incoming bytes inside a user journal window, and the owner syncs again. A repeated or late answer returns the recorded receipt and never writes again; a review of another family is never read here. |
| POST | `/share-target` | S | Explain missing service worker without reading body | SDK share-target and custom PWA shells; preserve ShareIntakeResult and body-unread fallback. |
| GET | `/ws` | S | Authenticate and admit WebSocket upgrade | SDK BrainUiClient; supported HTTP upgrade boundary, followed by the existing wire contract. |
| GET | `/*` (conditional) | I | Serve configured SPA deep links | Custom shell with `staticRoot`; deployment asset transport, not an independent JSON API. |

The route factories live under [ui-server routes](../packages/ui-server/src/routes/).
Authentication factories live in [auth.ts](../packages/ui-server/src/middleware/auth.ts),
[passkeys.ts](../packages/ui-server/src/middleware/passkeys.ts) and
[principals.ts](../packages/ui-server/src/middleware/principals.ts).
[app.ts](../packages/ui-server/src/app.ts) owns prefixing and middleware order.
All 258 declared endpoints are mounted regardless of backend, renderer or
speech-provider availability: unavailable capabilities return the responses
below rather than removing their handlers. Only static serving is conditional.

### Implicit methods and wildcard handlers

Hono dispatches **HEAD through GET**, preserving response status/headers and
removing the body. This applies to each GET row and the conditional fallback;
it does not create another payload contract. HEAD states the same `Vary` and
`Cache-Control` as GET, but negotiated reads omit the content coding and weak
ETag they would compute from the body. Middleware still sees the original
HEAD method, so the non-GET origin policy also applies. Raw-file HEAD ignores
Range. WebSocket upgrade requires an actual GET.

`ALL /api/*` installs origin policy, configured CORS and authentication.
With nonempty `ALLOWED_ORIGINS`, CORS middleware answers allowed **OPTIONS
/api/** preflights with 204 before authentication, advertising GET, POST, PUT,
DELETE, the `Content-Type`, `If-Match`, `Idempotency-Key`, `Content-SHA256`,
`Speech-Provider`, `X-Brain-Principal-Key` and `X-File-Name` headers, and
credentials. Origin policy runs first; a rejected origin gets 403. Without that configured middleware there is no universal
OPTIONS endpoint: authentication/routing decide the response. These are
transport behaviors, not independently supported OPTIONS resource operations.

`ALL /api/internal/inbox/poke` refuses methods other than its supported POST
with JSON HTTP 405 and `Allow: POST`, before general authentication. The
supported POST retains origin policy and its independent token/socket checks.

`ALL /api/auth/passkey/*` and `ALL /api/auth/principals/*` add mode and owner
checks to the management families after authentication. Public login ceremonies
are mounted earlier. `ALL /*` supplies logging and security headers; with
`staticRoot`, another `ALL /*` serves files and then normalized `GET /*` (declared as `"*"`) serves index.html
for unresolved deep links. Missing index.html yields 404. A file that is found
carries `Cache-Control: no-cache`, or `public, max-age=31536000, immutable` when
its path starts with the embedder's `staticImmutablePrefix`; the index.html
fallback is always `no-cache`, so a missing hashed file never becomes
immutable. A `.br`, `.zst` or `.gz` sibling is served with `Content-Encoding`
and `Vary: Accept-Encoding` when the request accepts that encoding. There are
no `ETag` or `Last-Modified` validators. That fallback can
also answer an unmatched authenticated GET API path with HTML; clients must
check status and content type. Without static serving, unmatched paths use
Hono's 404. Wildcard middleware is not an additional independent resource API.

### Response negotiation and conditional requests

Eligible GET responses vary on `Accept-Encoding`. For bounded JSON, text,
JavaScript and SVG responses of 512 bytes through 4 MiB, the host may use
zstd, gzip or deflate in that tie order, subject to the offered qualities,
wildcards and exclusions. The host tries acceptable codings in order until one
reduces the byte count. An explicit higher quality for identity takes priority
over lower-quality codings. Compression also applies to buffered reads such
as `/api/brain/stats/history` that do not support conditional requests.
Without an offer the host sends the original bytes. If the client rules out
identity and the host cannot supply an acceptable encoding for a negotiated
response, it returns an empty 406 with `Cache-Control: no-store`. This check
precedes any conditional 304, including for a body below the coding threshold.

After authentication, authorization and generation of a successful response,
the host may send a weak `ETag` over the complete unencoded bytes, and over
the login when the response names one in `X-Brain-Principal`, with
`Cache-Control: private, no-cache` for the following bounded reads.

- `/api/sessions` and `/api/providers`
- `/api/files/wikilinks`, `/api/files/tree` and non-raw `/api/files/content`
- Activity inbox, rollups, runs, individual runs, stats and turn timing summary

`If-None-Match` accepts a list of entity tags or `*`. A weak match or wildcard
returns an empty 304 with the same validator, cache policy and `Vary`. A stale
tag returns the current 200 representation. A client without a usable local body
can retry without the condition. These rules add no independent support for
internal routes and do not change CORS permissions.

The host skips revalidation on `no-store` reads and `/api/status`, whose uptime
stays current. Authentication, principal management, reachability, cookies,
secrets, streaming and raw or ranged transfers bypass these transformations.
Route-specific validators and `If-Match` write semantics remain unchanged.

### Supported SDK and React dependencies

The SDK's published `/push-handlers` entry defaults renewal to
`POST /api/push/subscribe`; the whole supported subscription lifecycle is
specified below. Its `/share-target` entry defaults interception to
`POST /share-target`; the fallback and confirmed upload remain supported.
`/sw-policy` treats all `/api` traffic, including raw content loaded as images,
as network-only. It does not turn every matching URL into a stable HTTP API.
`BrainUiClient` accepts a caller-supplied socket URL; `/ws` admission and the
wire protocol are supported. SDK HTTP payload types named below retain their
public shape promises.

The React package exports `createBrainApi` and exposes `root.api` as an
embedding service. Those **public function signatures and behavior** must
remain compatible under the public-export policy; this inventory does not
reclassify ordinary exports or signature-reachable SDK types as internal.
Some functions implement UI settings/digest workflows through internal HTTP
rows. Changing such transport requires changing the paired client together
while preserving the public function's supported behavior, or obtaining the
required ruling for a public API break. Internal here excludes independent
raw HTTP consumption, not working published UI functionality. The inventory
is an input to the public-export audit (#534), not a substitute for it.

The published `health()` helper resolves to `{ status: string; uptime: number;
timestamp: string }`. Its former `version: string` declaration is removed by
the approved breaking correction in #693; the public route never supplied
version. Migrate former version reads to authenticated `status()` when
software identity is needed. `health()` does not fabricate a value or fetch
protected status automatically.

`brainSync()` retains `{ success: boolean; message: string }` by consuming the
actual SSE response through its configured request transport and current base
getter. Only a complete valid terminal `done` resolves, mapping `success` and
`text`; terminal false is a completed unsuccessful result. The parser handles
UTF-8 byte boundaries, LF/CRLF/CR lines, multiline data and keepalive comments.
Missing/malformed terminal data, premature EOF and transport failure reject as
incomplete, without establishing job cancellation. Non-2xx responses preserve
`ApiRequestError`; the helper never implicitly retries the POST or resumes the
stream. Server admission/reservation/draining semantics below still apply.

## Common request and response rules

Use the method shown. Paths are origin-relative. Protected rows use the app's
configured auth mode:

- `password`: a signed `brain_ui_session` cookie naming a live, unexpired,
  unrevoked owner or delegated agent principal; missing/invalid credentials
  yield 401 `{ error: "Authentication required", authRequired: true }`.
- `proxy`: a validated upstream identity header, configured and trusted by the
  operator; missing identity yields the same 401. Do not treat a caller's
  self-declared header as proof outside that trusted boundary.
- `tailscale`: the configured trusted client-IP policy; denial is 403
  `{ error: "VPN access required" }`.
- `none`: an ambient principal with no credential requirement, for an app
  deliberately configured without application authentication.

These modes share the protected route set. Ordinary protected reads and writes
are not owner-only or per-principal content partitions unless explicitly stated
below. An agent credential therefore has access to the authenticated corpus and
execution APIs; it is not a read-only credential. Passkey and delegated-principal
management additionally require an owner in password mode: other modes return
400, an authenticated non-owner returns 403 `{ error: "Owner access required" }`.

Origin policy precedes authentication for every **non-GET /api/** request.
It accepts same-origin fetch metadata, matching Origin or a configured
allowlist; opaque `Origin: null` is rejected. Headerless non-browser requests
are accepted by origin policy and still require authentication. Proxy trust
controls external-origin resolution. WebAuthn's ceremony allowlist is confined
to `/api/auth/passkey/`; it does not authorize other API writes. Rejection is
403 `{ error: "cross_origin_rejected" }`. `/share-target` is deliberately
outside this policy; `/ws` has its own admission checks.

A row marked **JSON** requires `Content-Type: application/json`, with standard
parameters permitted; other media types yield 415
`{ error: "unsupported_media_type" }`. Rows marked **body ignored** do not
parse or validate a supplied body. Parsed JSON is limited to 262,144 bytes,
except rendering's 5,000,000-byte limit; declared or streamed excess yields
413 `{ error: "Request body too large" }`. Index recovery requires the media
type but does not read a JSON body. No universal validation layer exists:
route-specific checks below are what currently run. Unspecified query keys
and extra object fields are generally ignored, not rejected.

Unless specified otherwise, successful JSON responses are 200 and use the
object/type described below. Timestamps are milliseconds since epoch except
explicit ISO strings. Route-local failures generally return `{ error: string }`;
wording from a subprocess/provider is diagnostic and not a machine error enum.
Uncaught failures, including some malformed JSON values, can return Hono's
500 plain text `Internal Server Error`; clients cannot assume every error is
JSON. The validation gaps below are observations, not an invitation to depend
on accepting malformed inputs. No `Retry-After` guarantee is made.

Ordinary HTTP replies carry `X-Frame-Options: DENY` and a CSP with
`frame-ancestors 'none'`; route-specific CSP is retained. Genuine WebSocket
upgrade attempts bypass those response-header writes. CORS is opt-in and
credentials are allowed only for configured origins. Caching is specified on raw content, rendering and geometry below; no
universal Cache-Control header is promised. Every answer under `/api/google/`
and `/api/sessions/:id/google/` is `Cache-Control: private, no-store`, the
origin policy's and the authentication guard's refusals included
([contract](integration-contract/http.md#google-routes-are-private-5604)). So
is every answer under `/api/storage` and `/api/trust-settings`, of the history
restoration routes under `/api/sessions/:sessionId/turns/:turnId/revert` and of
`/api/journal/configuration-coverage`
([contract](integration-contract/http.md#private-routes-5604)). A static file or
index.html fallback served under one of those paths keeps the static cache policy
described above (#5604 item 74).

## Liveness and operational status

**GET /api/health** is public, accepts no inputs, and performs a real read of
the app's SQLite schema. Healthy: 200
`{ status: "healthy", uptime: number, timestamp: string }`, where uptime is
milliseconds since the route module initialized and timestamp is ISO UTC.
A failed secondary backend returns 200 with `status: "degraded"` and
`reasons: ["backend_unavailable"]`, retaining uptime and timestamp. Error text
and backend identities remain behind authentication on `/api/status`.
An unreadable database yields 503 `{ status: "unhealthy" }`, without detail.
It never exposes release, source commit, runtime, credentials or session state;
healthy does not certify upstream model or brain CLI availability.

**GET /api/status** is protected, accepts no inputs, and returns
`{ healthy: boolean, uptime, version, software, cronJobs, cronScheduleCheck?, activeSession, metrics,
runtime?, subscription?, backendAvailability?, nativeRecovery?, capabilityReport? }`. `version` is the configured source commit (default
`"dev"`), not a release; `software` is `{ release, sourceCommit }`. `cronJobs`
contains `{ name, lastRunAt, lastStatus, lastDurationMs, lastError, schedule? }`, nullable
when a job has not run; it includes recorded jobs, configured in-process
jobs and the jobs the crontab was last emitted with. `schedule` and
`cronScheduleCheck` report jobs that silently stopped running
([contract](integration-contract/http.md#missed-scheduled-jobs-additive-0460-5714)). `activeSession` means any active turn, not simply an open socket.
`metrics` is the recorded metric-series snapshot, or `[]` without a reader;
series have name, kind (counter/updowncounter/histogram/gauge), numeric
value and scalar attributes; histogram value is the observation count.
Operational reads can fail with the common 500.

`contentRenderers` ([contract](integration-contract/http.md#content-renderer-bootstrap-declarations-additive-2087))
is read through the module metadata cache that also serves `GET /api/modules`,
so a warm status read launches no `brain module list` (#5698). The host warms
it once after boot without holding readiness. Concurrent requests share one
lookup that runs for the app's lifetime: a requester that disconnects gets no
field and cancels nothing. A failed lookup omits the field and is retried 30
seconds later rather than on every request, or at once after a module route,
a sync or a skills change invalidates module metadata.

`backendAvailability` contains `unavailable` (this boot's excluded backends) and
`lastFailures` (the latest persisted failure per backend, retained after repair).
Each record has `backendId`, `phase: "resolution" | "runtime"`, `errorClass`,
`message`, `site` (the failed boot check) and ISO `at`. `healthy` is false while `unavailable` is nonempty.
The default backend must pass boot validation; unavailable secondary backends
are never constructed or routed to. Correct the package/runtime or host
configuration and start again to revalidate. Prior records alone do not imply
current degradation.

`nativeRecovery`, when present, reports native intent quarantine at server boot:
`{ quarantinedIntents, stagingChargedBytes, diagnosticsPath }`. A null charge
means its bound could not be established; it never means zero, and `healthy` is
false while that recovery restriction remains. A numeric zero means no stage
storage can belong to the quarantined identities. The diagnostics
path is host-private and appears only behind authentication, never on `/health`.
Healthy identities remain usable within provably available staging capacity.

`capabilityReport` (#3135) says what this server can do for this brain, how
strongly each protection holds and how recent the evidence is, with the
server-computed `limited` summary. Reading it never waits for a check and
admits nothing; expired evidence is renewed in the background
([contract](integration-contract/http.md#capability-report-additive-3135)).

`runtime.workerHost` is whether this host can run agent workers (#1632):
`{ ordinary?, restricted? }`, each `{ available, checkedAt, trigger }` plus
`requirement` when unavailable. `checkedAt` is ISO UTC; `trigger` is `"boot"`,
`"turn"` or `"check"`, naming what ran the latest real probe. Boot probes
`ordinary`, and `restricted` only while autonomous work is enabled; every turn
re-records the mode it probed. It never admits or refuses a turn: each turn
runs its own probe. **POST /api/status/worker-host** is protected, accepts no
body, re-runs the boot's probes and returns the same `workerHost` object
([contract](integration-contract/http.md#worker-host-status-additive-1632)).
For the host's owner only (an owner login, or the operator under `none` and
`tailscale`, #5945), `safetyRecording` reports the brain-wide safety recorder
(#3810): `{ latched, since, reason, cause, retained, lastRecovery }`. A latch
is normally cleared by the host itself (#3812); **POST
/api/status/safety-recording/recover** is the host's owner's fallback
([contract](integration-contract/http.md#safety-recording-status-additive-3810)).
For the Google owner only, `google` reports `{ state, reason, revocation,
disconnect }` (#5124, #5571): whether Google is available on the host, after
Google refused the connected grant as revoked the restriction's cause, kept
across restarts until the owner disconnects or reconnects, and after the
owner's disconnect the record kept in the Google home, which keeps Google
closed across restarts until a connect completes
([contract](integration-contract/http.md#google-status)).
While the server runs as uid 0, `workerHost` also carries
`rootServer: { warning }` (#1638): the boot log's warning that its workers can
read root-owned files and connect to root-owned and abstract Unix sockets.
The server is not refused for it
([contract](integration-contract/http.md#root-server-warning-additive-1638)).
While the latest maintenance attribute walk skipped directories in the brain
that the server's user cannot read, `workerHost` also carries
`unreadableSubtrees: { checkedAt, paths, more }` (#5700): at most 20
brain-relative `{ path, code }` entries and a count of the rest. The launch
still ran; Git attributes inside those directories do not apply. The next
walk that skips nothing removes it
([contract](integration-contract/http.md#unreadable-brain-subtrees-additive-5700)).
`workerHost.limits` (#1660) lists the resource limits every worker runs
under: `enforced` entries `{ limit, source, value }` and `absent` entries
`{ limit, source, reason }`
([contract](integration-contract/http.md#worker-resource-limits-additive-1660)).
`workerHost.governed.egress` (#1665) is `{ active, detail }`: whether governed
and strict turns run on their own turn egress proxy, which needs managed native
storage ([contract](integration-contract/http.md#governed-profile-status-additive-0420-1649)).
`workerHost.governed` (#1648) says whether the `governed` profile can run and
where the server evaluates the brain's own code: `{ available, hostExecution }`,
with `reason` (`server_cwd_in_brain`, `database_in_brain`, `private_state_in_brain`,
`worker_host_unavailable` or `local_mode`) and `detail` when unavailable. `hostExecution` is
`"worker"` while the brain's config, the `brain` CLI and git run only in
maintenance workers, and `"host"` where no governed turn can have changed the
brain. Boot records it and every check re-records it
([contract](integration-contract/http.md#governed-availability-additive-1648)).

`runtime` reports observed chat runtime and optional sync state, using the
[runtime identity declarations](../packages/ui-server/src/activity/runtime-status.ts)
and the [sync reporting contract](integration-contract/wire.md#activity-stream-rev-3-additive).
`subscription` contains `tokenSet`, nullable ISO `mintedAt`, `expiresAt`,
`lastProvenAt`, `provenBy: "turn" | "model_discovery" | null` and nullable
`lastAuthFailure` (`errorClass`, ISO `at`, `action`, `source`, optional
`runId`, `message`, `status`; a turn in a chat that holds Google data when
the failure is recorded keeps no `message`, #5612). An invalid configured mint date leaves
`mintedAt` and `expiresAt` null and adds `expiryWarning` with
`reason: "invalid_mint_date"`, `message` starting "expiry unknown: invalid mint date",
`errorClass` and ISO `at`. It warns at boot and retains the last cause in the
operational settings store; it never refuses serving or changes authentication.
It never returns the token. Optional monitoring
fields reflect injected capabilities; they are not a liveness requirement.

## Login, passkeys and delegated credentials

These auth routes are supported for independent clients as well as the login
UI. Public ceremonies precede the general guard; management does not.

**POST /api/auth/login — public, JSON.** Body `{ password: string }`; missing,
empty or non-string passwords become invalid credentials. Password mode only:
other modes return 400; a passkey for the current RP disables password login
unless recovery is configured, returning 403. Malformed JSON returns 400,
invalid credentials 401, rate/capacity limits 429, and principal capacity 503.
Malformed JSON and non-object JSON (null, arrays or scalars) return 400
`{ error: "Invalid request body" }`; object password defaults remain unchanged.
The limiter currently counts five failed passwords per IP and 100 globally
per minute, with bounded concurrent verification. Success returns `{ ok: true }`
and a Secure, HttpOnly, SameSite=Strict signed session cookie at `/`, with a
30-day owner principal. Verification failure does not reveal hash validity.
The cookie is an opaque capability; no token-format parsing is supported.

**POST /api/auth/logout — body ignored.** In password mode this public-before-
guard handler requires a valid cookie itself (401 otherwise). An owner's
logout revokes all cookie-bearing owner and agent sessions; an agent's logout
revokes only that agent. Live connections and queued work are invalidated.
In other modes it clears the cookie without credential revocation. All successful
calls return `{ ok: true }` and delete the session cookie. It does not sign a
caller out of the upstream proxy or VPN.

**GET /api/auth/methods — public.** No inputs; returns
`{ password: boolean, passkey: boolean }`, with `Cache-Control: no-store`.
Both are false outside password mode. In password mode the current RP's
credential presence and password-recovery setting decide the flags.

Passkey ceremonies require an allowed **Origin** even for a non-browser
client. RP ID comes from the configured override or Origin hostname; ceremony
origin must match the app, general/scoped allowlist or explicit loopback opt-in.
Disallowed/missing ceremony origin returns 400 `{ error: "Origin not allowed" }`.
All passkey operations return 400 `{ error: "Passkey login is not enabled" }`
outside password mode, after the common guard on management requests.
Challenges are single-use and expire after two minutes; retry requires new
options. The bounded, process-local challenge store can evict old challenges.

| Supported operation | Auth/body and inputs | Success | Additional errors and behavior |
| --- | --- | --- | --- |
| POST `/api/auth/passkey/login-options` | Public; body ignored; Origin required | WebAuthn JSON request options: challenge, RP ID, empty allowCredentials, userVerification required | 429 options-rate limit (currently 10/IP/minute); creates an authentication challenge. |
| POST `/api/auth/passkey/login-verify` | Public; JSON `AuthenticationResponseJSON` from the browser ceremony | `{ ok: true }`, with the same owner session cookie as password login | 400 malformed JSON; 401 unknown/foreign-RP credential, expired/replayed challenge or failed verification; 429 failed-verify/in-flight limit; 503 session capacity. Verifies challenge, origin, RP and credential, updates counter/last-use; a failed attempt consumes its challenge. |
| POST `/api/auth/passkey/register-options` | Password owner; body ignored; Origin required | WebAuthn JSON creation options | Discoverable credential and user verification required; no attestation; excludes existing RP credentials; ES256/RS256 algorithms. Creates a registration challenge. |
| POST `/api/auth/passkey/register-verify` | Password owner; JSON `{ response: RegistrationResponseJSON, label?: string }`; Origin required | `{ ok: true, credential: PasskeySummary \| null }` | 400 missing response, malformed/non-object JSON, expired/replayed challenge, duplicate or failed registration. Label is trimmed and sliced to 64 characters; absent/non-string becomes empty. Stores only verified credential data. |
| GET `/api/auth/passkey/list` | Password owner; no inputs | `{ credentials: PasskeySummary[] }` | All RPs, newest registration first; no credential public-key bytes. |
| PUT `/api/auth/passkey/:id` | Password owner; JSON `{ label?: string }`; credential ID in path | `{ ok: true }` | 400 malformed/non-object JSON; 404 unknown credential. Same label normalization; omitted label clears it. |
| DELETE `/api/auth/passkey/:id` | Password owner; body ignored; credential ID in path | `{ ok: true }` | 404 unknown credential. Revokes sessions derived from that credential and their delegated agents; deleting the last RP credential re-enables password login unless configured otherwise. |

`PasskeySummary` is the SDK shape `{ id, label, rpId, createdAt, lastUsedAt,
backedUp, deviceType, transports, aaguid }`; lastUsedAt, deviceType, transports and aaguid are nullable; backedUp is boolean.
Credential IDs and ceremony data are opaque WebAuthn values, not paths.

**GET /api/auth/principals — password owner.** Returns
`{ principals: [{ id, kind, auth_method, label, created_at, expires_at,
last_seen_at, is_own }] }` for live principals. `is_own` identifies the calling
principal; dates use epoch milliseconds and last_seen_at may be null.
Credential cookie values are never included.

**POST /api/auth/principals — password owner, JSON.** Body
`{ label: string, ttlDays?: number }`. Label strips control characters, trims
and slices to 64 characters; empty is 400. TTL defaults to seven days and must
be an integer 1–30; invalid JSON, a non-object body, or invalid TTL is 400.
Success returns `{ id, label, expiresAt, cookie }` and `Cache-Control: no-store`;
the cookie is the signed value for `brain_ui_session`, returned once rather
than installed as the owner's session cookie. Send it in a Cookie header.
Unusable creator is 403; exhausted principal capacity is 503. The new agent
has no owner-management privilege.

**DELETE /api/auth/principals/:id — password owner, body ignored.** Revokes
the principal and its delegation descendants, invalidates associated live
runtime state, and returns `{ ok: true }`. Unknown/already revoked target is
404. An owner can revoke their own credential; later requests then fail auth.

<a id="reference-source-grants"></a>

**Reference-source grants (additive, #2429) — password owner.** A grant is
the only authority for private reference acquisition
([decision](decisions/reference-source-grants.md)). It binds the served brain,
one live owner or agent principal, a repository prefix and a named existing
host credential or none. A configured credential never grants access by
itself.

- **GET `/api/auth/principals/:id/reference-grants`** returns `{ grants:
  [{ id, principal_id, repository_prefix, credential, created_by, created_at }] }`
  for that principal's live grants, oldest first; `created_at` is epoch
  milliseconds. An unknown, revoked, expired or non-cookie principal is 404.
- **POST `/api/auth/principals/:id/reference-grants`**, JSON body
  `{ repositoryPrefix: string, credential?: string | null,
  metadataCredentialRecipient?: "https://api.github.com" | null }`. The prefix is an
  HTTPS URL without user info, query or fragment, a loopback `http://` URL, or an
  absolute `file:///` path; it may be a bare HTTPS origin. Empty, `.` and `..`
  segments, whitespace, control characters, backslashes and percent-encoding
  are 400. Hosted inputs lose one trailing `.git` clone suffix and a trailing
  slash; the stored canonical key retains any remaining literal `.git`.
  GitHub path casing is normalized, while other hosts and file paths keep
  their case. Lookup never removes another suffix from a stored key. A prefix
  covers itself and paths below it at a segment boundary.
  `credential` defaults to null. Otherwise it is exactly
  `BRAIN_UI_SYNC_GITHUB_TOKEN`, `BRAIN_UI_SKILLS_GITHUB_TOKEN` or
  `GITHUB_TOKEN`, and the prefix origin must be `https://github.com` or a
  loopback origin; a file prefix takes no credential. Violations are 400. Success
  is 201 with the grant object. Malformed or non-object JSON is 400; an unknown
  or unusable target principal is 404; an identical live grant is 409; 256 live
  grants is 503.
  The optional `metadataCredentialRecipient` is independent owner permission
  to send that named credential to the fixed GitHub identity metadata operation
  (#3613). It requires a GitHub HTTPS prefix and a non-null named credential;
  any other value or recipient is 400. Omitted or null grants no API recipient
  permission, including on migrated records. When explicitly granted, the
  response and list entry additionally carry
  `metadata_credential_recipient: "https://api.github.com"`. The permission
  shares the grant's brain, principal, repository scope and live revocation.
  It grants neither generic HTTP access nor repository source trust.
  Changing this permission uses revoke/recreate; duplicate matching keeps the
  existing principal/prefix/credential identity and does not expand a grant.
- **DELETE `/api/auth/principals/:id/reference-grants/:grantId`**, body
  ignored, revokes that principal's live grant and returns `{ ok: true }`.
  Revocation applies to the next authority check, including in-flight private
  refreshes. An unknown, already revoked or other principal's grant is 404.

Revoking or expiring the principal ends every grant it holds. Grant routes share
the principal family's password-mode and owner checks; other modes return the
same not-enabled response.

## Corpus queries, capture and sync

All are protected. HTTP query values are strings; the brain CLI supplies its
configuration defaults, taxonomy validation and degraded search behavior.
The route does not create a second independent taxonomy or ranking policy.

| Supported operation | Inputs/defaults/validation | Success | Errors and behavior |
| --- | --- | --- | --- |
| GET `/api/brain/search` | Required nonempty `q`; optional `type`, `tag`, `mode`, `limit` (Number conversion). Mode is fts/vector/hybrid when valid; default mode hybrid, limit 20; archived documents excluded. | `{ results: BrainSearchResult[], warnings: string[] }` | 400 missing q; 504 search deadline (15 seconds by default); other CLI/parsing failures 500 `{ error }`. Request abort cancels the read-only child. Result fields include path, title, type, relevance, score, snippet and comma-separated tags (null when none). Old bare-array CLI responses become results with empty warnings. |
| GET `/api/brain/briefing` | No inputs | `{ content: string }` | CLI briefing stdout, including its formatting; failed command is 500 `{ error }`. Keyless: `brain briefing` gathers facts without a model. The React Daily briefing panel reads this route; no route runs a repo-local briefing script. |
| GET `/api/brain/list` | Optional type, tag, status, relevance and Number-converted limit; limit 20 when omitted; archived excluded unless status=archived | `{ results: SearchResult[] }`, the full CLI list result | CLI/subprocess failures are 500 `{ error }`; filter strings are not HTTP enum-validated. Rows include path, title, type, status, relevance, nullable summary, updated, nullable deadline/generatedFrom, comma-separated tags (null when none), score=0 and empty snippet. No created field or tags-array conversion is added by HTTP. |
| GET `/api/brain/stats` | No inputs | Full `brain stats --json` object | No HTTP wrapping, filtering or formatting; CLI failure 500 `{ error }`. The integration contract owns the complete corpus shape, including unknown values. |
| GET `/api/brain/stats/history` | No inputs (no HTTP since filter) | Full `brain stats --history --json` object | Preserve [stats-history behavior](integration-contract/http.md#corpus-stats-history-get-apibrainstatshistory-additive-in-0400), including 500 with an older CLI; older servers can lack the route. |
| POST `/api/brain/add` | JSON `{ content: string, type?: string, title?: string, tags?: string[] }`; nonempty string content and declared optional field types are checked before CLI dispatch; CLI supplies default type/title/taxonomy rules | `{ success: true, action: "created" \| "appended", path, title, type, indexed: boolean, indexError?: string }` | 400 missing/empty content; common body limit/media type; CLI/save/outcome parsing failures 500 `{ error }`. Malformed/non-object JSON or invalid field types return JSON 400 before CLI dispatch or content writes. Capture may succeed with indexed:false: retry index, never resubmit content automatically. |
| POST `/api/brain/index` | JSON media type required; body ignored | `{ success: true }` | Concurrent retries coalesce per route instance. Failed index is 500 `{ error }`; no captured content is written again. |

The approved nullable declaration correction (#702) preserves these HTTP
values. TypeScript clients must handle `SearchResult.tags: string | null`;
`result.tags ?? ""` is a local display fallback. The server list mirror now
matches the CLI fields above. See [the declaration migration](integration-contract/cli.md#stable---json-shapes)
and [reranker/provider migration](extending/rerankers.md#nullable-tags-migration).

Search/list payloads are the actual CLI JSON results, not the server's narrower
TypeScript mirrors. Optional/additive CLI fields are retained. Type/tag/status/
relevance filters are passed through as strings; there is no HTTP taxonomy enum
validator. Search has no HTTP include-archived switch. Capture defaults come
from CLI ingestion: explicit type/title/nonempty tags override classification;
otherwise taxonomy hints/append matches choose the type (fallback inbox type),
matched title or first content line chooses the title, and content-derived tags
are used. See [ingestion](../packages/core/src/lib/ingestion.ts).

Empty, zero or NaN search/list limits are not forwarded by the CLI wrapper;
other Number-converted values are forwarded for CLI interpretation. These are
current pass-through rules, not an HTTP promise to accept arbitrary strings
or out-of-range limits as valid numbers.

**POST /api/brain/sync — protected, body ignored.** A successful admission is
200 `text/event-stream`. SSE `data` records contain JSON:
`{ type: "start" | "progress" | "done", text?: string, success?: boolean }`.
Progress is line-oriented human CLI output; a `done` frame contains success
and a human message. It is not the CLI JSON sync result and is not a single
JSON HTTP response. Keepalive comments may occur every 15 seconds; parsers
must ignore SSE comments. A terminal failure after admission stays HTTP 200
with `type: "done", success: false`; transport termination without done is
an incomplete result, not success.

One HTTP sync per canonical brain root is admitted across app instances;
concurrent attempts get 409 `{ error, heldMs }` before SSE starts, where
`heldMs` (additive, #4257) is how long the admitted sync has held the root and
the error text names it in seconds. The route invokes
`brain sync --human`. Disconnecting the reader stops delivery but **does not
cancel sync or release its reservation**; output continues draining until the
child exits. Successful sync attempts voice keyterm rebuild; a rebuild failure
is progress text and does not turn successful sync into failure. A degraded
rebuild (no usable core peer, or an index core cannot read) is reported as
progress text and not cached. A canonical
root-resolution failure before admission can use the common 500. No idempotency
key or SSE resumption promise exists.

**Bounded start (additive, #4257).** Everything between admission and the
sync's first worker starting (the CLI version probe, the writer gate, the
worker launch and, on a hosted install, the mirror lock, startup view and
origin probe) is bounded at 120 seconds. Past it the stream ends with
`{ type: "done", success: false, reason: "launch_timeout", text }`, the
reservation is released, nothing has run, and a launch that settles later is
killed. `reason` is present only on this refusal. After the child exits, its
output pipes get 10 seconds to close; a descendant holding them open no longer
holds the reservation. Each admitted sync is also an Activity run (root span
kind and origin `cron`, `jobName: "ui-sync"`, attributed to the requesting
principal) whose terminal outcome carries the exit status and the last
non-empty output lines, with the combined output tail as its `job_output`
event, so a result survives a disconnected reader. A failure also logs
`ui sync failed` with the same text on the `brain` logger.

**Incoming policy change (additive, #4256).** On a hosted install, a pull
whose only tier A change is `context/policies/governance.md` publishes
nothing. When the requesting principal is a current owner, the stream sends
`{ type: "policy_review", turn_id, request_id, review }`, where `review` is the
same `PolicyChangeReview` a chat policy card shows (base hash, frontmatter
diff, changed sections, body diff, and a fixed host rationale saying the
brain's remote has this version at the named upstream commit), and ends with `{ type: "done", success: false, reason:
"policy_review", text }`. The owner answers it through
`POST /api/brain/sync/policy/:turnId/:requestId`. Approval writes exactly the
incoming bytes through the existing policy writer (journal actor `user`, class
`policy`, a `policy_change` governance event); the next admitted turn reads
it, and the next sync completes. Decline writes nothing, and the next sync
opens the review again. An incoming policy that is not UTF-8, exceeds 1 MiB or does not validate
opens no review: the sync fails, and its text names the next step. A scheduled sync opens no review; it fails naming the waiting change.
Any other refused tier A change keeps its refusal, and its text says what to do
next: revert the upstream commit, or remove a change the brain itself made
(and, under `context/policies/`, change the policy in chat with
`propose_policy_change`). A refused sync's human report is replaced by that
reason, since nothing was published or pushed.

## Sessions and execution records

All are protected; access is to the shared server record, not solely the
calling principal's runs or sessions. The session list and history read are
the exception: they answer only the caller's account's chats (#5939).
So does every other route that names a session (additive, #5939): another
account's chat gets what an unknown id gets on that route
([contract](integration-contract/http.md#every-session-route-answers-only-the-chats-account-additive-5939)).

### Startup and bounded details

**GET /api/bootstrap** returns `{ sections: { [name]: { status, body } } }`.
Each body is the JSON response of the corresponding GET, including its
ordinary failures. An unavailable route may have a null body. Section failures
are independent. Loss of authentication refuses the whole read. Every response
carries `Cache-Control: private, no-store`. There is no conditional reuse.
Compression follows the usual response limits.

`include` selects comma-separated names. The default reads `sessions` (including
the first page of retained histories), `providers`, `voiceProviders`, `storage` (guidance),
`wikilinks`, `drafts` (with bodies) and `inbox` (Activity). With `session`, the
default also reads `attachments` (attachment reads), `grants` (network grants)
and `runs` (the session's latest ten Activity runs with spans, forwarding
`activityCompute`). Each keeps its own unknown-session response. Unsupported
names or session sections without a session return 400. The optional session ID
is nonempty, at most 2048 characters and cannot be a dot segment.

Only explicit `digest` inclusion visits the Activity digest and forwards
`client` for the separate Actions summary. Report the browser's notification
zone first. The paired client keeps this visit separate. Status and the
authenticated connectivity probe remain separate reads. The PWA also fetches
the session list independently so that a slow provider or wikilink lookup
cannot delay the list.

**GET /api/activity/runs?include=spans** adds `details` for unpruned finished
runs, as on individual reads without payloads, and `omittedRunIds` for skipped
details. **GET /api/drafts?include=body** adds `draftCount`, `bodies` and
`omittedDraftIds` to the complete ordered summary list. A body must match its
listed revision. Both options attempt the first ten eligible records in order
and cap each additional detail array at 256 KiB serialized UTF-8, including
brackets and separators, also within bootstrap. Neither truncates a record.
Read missing details individually as needed. A summary-only host accepts the
original reads. Discard inconsistent counts before inferring draft deletion.

**GET /api/sessions.** Optional `includeRetainedConversations=true` adds the caller's account's host-only conversation metadata in `retainedConversations` (#3963) (`id`, `created_at`, `generation`), without fabricating backend sessions or tasks. The same opt-in includes the current dialogue `generation` on native session rows (1 before any history owner exists). Older hosts may omit it. Read it again before confirming deletion, as a backup restore advances existing generations. At most 200 metadata rows are returned; `retainedAfter` is the exclusive ID cursor for the next page. Omit it for the first page. With `includeRetainedConversations=true`, add `retainedOnly=true` to skip native scans and receive `sessions: []` on continuations. Without that include option the flag returns 400. Fully retired batches are skipped internally and cursors name only visible rows. Dialogue itself uses the separately negotiated bounded WebSocket history protocol. Returns `{ sessions: ChatSession[],
unavailableBackends?: string[] }`, newest lastActiveAt first. Each session has
id, nullable title, createdAt, lastActiveAt, totalCostUsd, numTurns and
backendId. Stored nonzero accounting supplements a backend's zero figures.
A handoff destination on any backend (additive, #61, #1621) also carries
`handoffFrom: { sessionId, title, backendId?, afterTurns? }`, as the
[integration contract](integration-contract/wire.md#cross-backend-handoff-additive-61)
describes. A session the host has labelled (additive, #1004) carries
`label`, a few words about its latest request, as the
[integration contract](integration-contract/wire.md#pill-labels-additive-1004)
describes.
Each backend list has a three-second wait; unfinished work is reused by retries
and is not canceled. One unavailable backend is omitted and identified in the
optional list without discarding healthy backends; registry-level failure is
500 `{ error }`. Another account's chat (additive, #5939) is not listed, and
a listed chat whose handoff source it is names it as an unknown source:
`title: null`, no `backendId`
([contract](integration-contract/http.md#session-reads-answer-only-the-chats-account-additive-5939)).

**GET /api/sessions/:id.** ID is opaque; no body/query inputs. Returns
`{ id, messages: SessionHistoryMessage[] }` using the stored owning backend.
Message shapes follow the SDK/wire history contract. An unknown/unavailable
backend or history failure is 500 `{ error }`; the route does not translate
missing sessions into a universal 404 or provide a separate history deadline.
A chat deleted under [explicit chat deletion](#explicit-chat-deletion-additive-3230)
(additive, #3230) is the one exception: before or after its history is read it
answers 404 `{ error: "SESSION_NOT_FOUND", message }` with no messages, and it
is absent from `GET /api/sessions`, including `retainedConversations`.
Another account's chat (additive, #5939) answers exactly as an id no backend
holds: 200 `{ id, messages: [], googleReadAnswers: [] }`, with nothing of the
chat read.

<a id="retained-turn-journal"></a>

**Retained turn journal.** All three routes enforce per-turn host principal
authorization (#4392) behind the authenticated API boundary: owner, ambient, and
the delegated principal that ran the turn may read its details and retained
versions; every other principal (and any delegated principal when turn
attribution is missing or unknown) receives HTTP 403 with
`Cache-Control: private, no-store`. GET `/api/sessions/:sessionId/turns/:turnId/journal`
returns `TurnJournalDetails`: summary, ordered observations, overlapping turn
IDs and missing-detail reasons. No retained turn in that session is JSON 404 for
an authorized human owner/ambient caller. A change's `overlappingTurnIds` names
only the caller's account's turns, by the account rule over each turn's chat,
and an optional `otherAccountOverlaps` counts the rest, absent when there are
none (additive, #5948); a turn with no chat, or one whose chat cannot be read,
is counted. The stored record is unchanged.
Another account's chat (additive, #5939) reads as one with no retained turn,
on all three routes and the checkout code routes, and nothing of it is read.
An expired summary is still readable, with no raw detail or review actions.

Journal details additionally expose optional `codeChanges` checkout receipts
(#4297). The receipt fields and preview/revert/status routes are defined in the
[checkout receipt contract](integration-contract/http.md#checkout-change-receipts-4297).
For covered checkouts, this replaces new turns' per-file change rows; retained
legacy rows remain readable. Notes keep their before-images. Each entry offers
a bounded endpoint diff and an owner-confirmed revert that refuses later work.

Journal details additionally expose outward admission receipts (#1664) through
optional `outwardActions` and `outwardActionsTruncated`. Rows include event
id/time, tool, action, nullable target, decision, history-rewrite status and
`revertible: false`. They record approval/refusal, never external completion.
The response bounds this list to 1,000 records and explicitly reports more;
the retained governance query remains available. Ownership remains the same
session/turn boundary.

Additively (#4211), `google_write` outward rows carry
`google: { callId, operation, effect: "irreversible" }`. Optional
`googleActions` and `googleActionsTruncated` expose reversible Google admission
receipts with `id`, `at`, `callId`, `tool`, `operation`, `effect: "reversible"`,
nullable `target`, `tainted`, `decision`, nullable `admission`,
`revertible: false` and `undoAvailable: false`. Decisions are `allowed`,
`approved`, `declined` or `refused`; only `allowed` has an admission source
(`policy`, `remembered_approval` or `session_allowance`). This separate list
also returns at most 1,000 rows with an explicit truncation sentinel. Reads
and audits do not appear here. See [the wire contract](integration-contract/wire.md#google-action-receipts-additive-4211).

GET `/api/journal/configuration-coverage` is brain-wide, not per session: it
returns the brain's current untraced configuration-input set (#3257), the one
the latest complete turn recorded from a configuration inventory, or
`{ state: "unknown" }` when none has. The
[integration contract](integration-contract/http.md#brain-wide-configuration-coverage-additive-3257)
specifies the shape.

GET the same session path plus `/:sequence/preview` accepts a positive safe integer
observation sequence. Missing/expired observations are 404; invalid sequences
are 400. Successful preview is `{ inline:true, before, after }`, decoding raw
UTF-8 only. Combined before/after bytes above 256 KiB, combined lines above
5,000, binary data or unavailable bytes return `{ inline:false, reason }`.
Size fallback also supplies before/after byte sizes. It never reads more than
the inline byte allowance to build a preview. A metadata-only index version has no
retained bytes: its preview is `{ inline:false, reason:"metadata_only" }` and
its raw download is 404.

GET the same path plus `/:sequence/:side`, with `side` exactly `before` or
`after`, returns retained raw bytes as an octet-stream attachment with private
no-store caching and nosniff. Invalid sequence/side is 400, missing/expired
detail 404, and temporarily unavailable storage 503. A durable read lease
keeps the object charged and retained until completion/cancellation. Paths and
hashes from a caller are never opened. Both preview and download require the
same session/turn membership as the summary.

**User history restoration (#1653).** The four `/revert` operations above
require an authenticated human (`owner` or ambient human principal), never an
agent/system principal. Original voice or unavailable/expired turns cannot be
selected. The plan folds a path's first observed before-state and last observed
after-state; ignored, incomplete, unsupported and Git-metadata paths are named
as excluded, and the metadata-only index family as `metadata_only`, which alone
does not make the operation partial
([#2873](integration-contract/http.md#metadata-only-index-history-breaking-2873)). `action=restore` selects retained observed versions of quarantined
paths, without exposing host-private quarantine paths or moving Git refs.

POST accepts `{ id, path?, action? }`. `id` is an opaque 16–96 character ASCII
letter/digit/underscore/hyphen operation identity; `path` selects one observed
path, absent means whole turn; `action` is `revert` (default) or `restore`.
Unknown fields or malformed input are 400. The ID is bound to current principal,
session, source turn and selection; reuse with exactly the same request returns
the original receipt and never repeats the effect. Mismatched identity,
unavailable source or no eligible paths are 409. Storage failure is 503, and so
is native storage that does not answer before the operation starts
(`error: "capability_unavailable"`, `capabilityId: "undo"`, #3135); an
unconfirmed response must be reconciled by the original receipt before any
further effect is considered. GET latest returns `{ receipt: TurnRevertReceipt
| null }`; GET identity returns that receipt or 404. Another account's chat
(additive, #5939) answers as a session with no retained history: plan and POST
409, latest `{ receipt: null }`, identity 404, and nothing is read or changed. Every answer is
`Cache-Control: private, no-store`, the app's refusals before the route
included ([contract](integration-contract/http.md#private-routes-5604)).

A 202 receipt records `waiting`, `applying`, `complete`, `partial`, `failed` or
`unknown`, the original/source and synthetic journal turn IDs, and named per-path
states. `undoAvailable` is false when its own retained operation journal cannot
provide an eligible Undo, including expiry. Revert waits for running turns, holding new turns behind its queue
intent while allowing an old turn's nested shared maintenance. It takes the
exclusive writer gate and `BRAIN_LOCK_KEY`/`GIT_LOCK_KEY`, then compares existence,
type, permissions and raw bytes immediately before descriptor-rooted restoration.
Changed paths conflict while other eligible paths proceed. Regular CAS versions
are verified and leased before streamed restoration; symlinks are restored
literally. No text normalization, Git command or outward-effect rollback occurs.
A failed write can leave partial work; it is observed and never reported as an
atomic all-path restore. The user operation is journaled with `actor=user`,
`kind=revert`, and `sourceTurnId`; Undo selects that journal through the same
comparison. Interrupted applying operations are unknown and are never resumed
or retried automatically. Incremental index refresh is queued after releasing
the gate. Missing or changed parents conflict; unsupported entries are excluded; unobserved
empty directory metadata is not invented.

| Supported operation | Inputs/defaults | Success and observable behavior | Errors |
| --- | --- | --- | --- |
| GET `/api/activity/runs` | Optional origin/job/session/status strings; `activityCompute=1` declares the client parses `compute`-origin runs, which are omitted otherwise (#3108); limit defaults 50, Number-converted and clamped 1–200 (zero/NaN → 50); before Number-converted, default now+1 (zero/NaN → default) | `{ live: ActivityRunSummary[], history: ActivityRunSummary[] }`. Live open roots match origin/job/session, are not limited/paginated or filtered by before/status. History is newest-first rollups strictly before before, with all filters and limit; live IDs excluded. SDK summary preserves unknown/null accounting. Live, history and `lifecycles` hold only the runs the caller may read, chosen before limit: its account's, and host material for the host's owner ([#5933](integration-contract/http.md#activity-reads-reach-the-runs-account-5933)). | Read failures 500 `{ error }`; filters are not enum-validated by the route. |
| GET `/api/activity/runs/:runId` | Run ID; `include=payloads` opts into tool_input/tool_output events, optionally limited to one span by `payloadSpanId` (a host Google tool's two events hold only its operation and sizes, never its input or output; #5125; in a chat that holds Google data, a subagent's transcript events, description and summary and a subagent call's input and output hold only their sizes, and a failed subagent call and a run whose runtime reported a failure keep fixed reasons, the run's `auth_failure` event only its class; #5537); a `compute:` run needs `activityCompute=1` and is an unknown run without it (#3108) | `ActivityRunDetail`: retained `{ runId, detailPruned:false, spans, events, highWaterSeq, rollup? }`; after pruning `{ runId, detailPruned:true, rollup }`. The hourly Activity prune deletes a host Google tool span and its events once the span started more than 30 days ago, up to 1,000 spans a pass, so a retained run can still show one until a later pass deletes it ([Activity](integration-contract/mcp.md#host-gmail-tools-additive-0460-4207)). Same wire mappers and accounting semantics as activity WS frames. | Never-existed run 404 `{ error: "Unknown run" }`, and so is a run the caller may not read ([#5933](integration-contract/http.md#activity-reads-reach-the-runs-account-5933)) and an expired run with neither a rollup nor a lifecycle, such as `native-stage:<stage>` ([what a run id answers](integration-contract/http.md#activity-host-timing-envelopes-additive); #5924); read failures 500 `{ error }`. Pruned detail of a run with a rollup is a successful resolution, not a missing run. |
| GET `/api/activity/rollups` | days: truncate Number, zero/NaN/absent → 7, clamp 1–90 | `ActivityRollups`: `{ timeZone, days, jobs, sessions }`, aggregates over runs started at/after now−days. Days newest-first, in configured timezone (default UTC); invalid timezone grouping degrades to UTC. Root-only sums; unknown list cost is a floor, unknown effective cost is counted by unpricedRuns. Every group counts only the runs the caller may read ([#5933](integration-contract/http.md#activity-reads-reach-the-runs-account-5933)). | Read failures 500 `{ error }`. No upper bound is applied by this older aggregate route. Both cost axes round each completed group sum to four decimals at the response boundary; stored costs retain their original precision. |
| GET `/api/activity/stats` | days: truncate Number, zero/NaN/absent → 30, clamp 1–90 | Full `ActivityRuntimeStats`, specified in the [runtime-stats contract](integration-contract/http.md#runtime-stats-get-apiactivitystats-additive-in-0370). Closed window, labeled coverage, raw sums, independent unpriced counters and nullable incomplete averages. | Read/computation failures 500 `{ error }`. Does not read brain.db. Answers the host's owner only: any other principal gets 403 `{ error: "Owner access required" }` ([#5933](integration-contract/http.md#activity-reads-reach-the-runs-account-5933)). |
| GET `/api/activity/turn-timings/summary` | Positive integer `limit` (default 100, capped at 200), epoch-millisecond bounds `since` and `before`, optional `origin` and `outcome` | Returns `{ limit, groups }` with per-build timings and counts of open and absent observations. See the [turn timing summary contract](integration-contract/wire.md#turn-timing-summary). | Invalid limit or window returns 400. Anyone but the host's owner gets 403 (#5945). |

For fractional/negative finite values these rules produce whole-day windows;
query conversion does not produce a validation 400. Aggregate arrays and
optional/null wire fields follow the SDK declarations. The more detailed
runtime-stats and cost-tracking contract continues to govern those payloads.

## Content and confirmed shares

<a id="file-content"></a>

**GET and HEAD /api/files/content — protected.** Required nonempty repo-relative `path`;
`raw=1` requests bytes, every other raw value requests JSON. No body. Paths
cannot be absolute, contain `..`, NUL or Windows path syntax, or escape the
canonical brain root via symlinks. Directory browse exclusions are not a second
access-control layer on this read endpoint.

A path in the composer attachment area (`.brain-ui/attachments/`) names an
original, and reads only where `GET /api/attachments/:fileId` would read that
original to the caller (#5948). The area is recognised on the path as written,
normalised (`./`, a doubled slash, letter case), and on the path its links lead
to. A refused original answers exactly as a missing file, here and on
`/api/files/html`, `/api/files/resolve` (`exists: false`) and the untrusted-mark
routes. The area itself and an original's directory answer as missing to every
caller on all of these and on `/api/files/tree`, and the tree and
`/api/files/wikilinks` leave out any link into the area.

Default response is `FileContentResponse`:
`{ path, kind: "markdown" | "html" | "text" | "binary", size, mtime, mime,
content?: string, htmlSha256?: string }`. HTML carries a lowercase hex
SHA-256 of the file bytes before text decoding. Binary files return metadata at any size. When the
extension does not determine the kind, classification reads at most the first
4 KiB. Text content is limited to 25 MiB (26,214,400 bytes).

Raw GET (`raw=1`) serves bytes at any size, with MIME by type/extension,
inline disposition, nosniff, `Accept-Ranges: bytes`, restrictive CSP and
`Cache-Control: private, max-age=0, must-revalidate`. Raw HEAD reports the
whole file's length and sends no body. Adding `download=1` to a raw request
sets `Content-Disposition: attachment` with the requested basename encoded
as RFC 6266 `filename*`. The viewer previews images and PDFs up to 25 MiB and
streams audio and video at any size.

A valid single Range on raw GET returns 206 with Content-Range. An
unsatisfiable range returns 416 with `bytes */size`. The route serves the
whole file on malformed or multiple ranges or when If-Range is present.
Suffix and open-ended ranges are supported. The server buffers at most
10 MiB (10,485,760 bytes) when verifying a range or taking a snapshot of an
agent-writable file. A short read during range verification triggers one
remeasurement. If the file keeps changing, the route can report the bytes
read with an unknown total `*`. Agent-writable files up to 10 MiB keep an exact
`Content-Length`. A transfer of more than 10 MiB streams from the descriptor
its headers were measured on, with chunked framing on Bun 1.4.2. A file
replaced by rename during that transfer is sent whole, as the version that was
opened. A file changed in place (its size or mtime moves) ends the transfer
with an error before the advertised length, or before the status line when the
first chunk already fails
([ruling](decisions/raw-transfer-change-check.md)).
Missing path is 400 `missing_path`, unsafe path 400 `invalid_path`, missing file
404 `not_found`, excess JSON text preview size 413
`{ error:"file_too_large", size, mtime }`, and other failures 500
`internal_error`. The 413 includes the file's modification time in
milliseconds since the epoch. Error names are JSON `error` strings.

**POST /share-target — public, body ignored, outside /api.** Always 303 to
`/?share_error=no_worker`; no payload is read or saved. This is the network
fallback when the SDK service worker did not intercept a share navigation.
It must precede authentication: a cross-site POST does not carry the Strict
session cookie. Successful SDK interception instead stashes locally and
redirects with `?share=<id>` (or `share_error`); that is the SDK's local flow,
not a server upload. Loading the app makes the next worker interception possible.

**POST /api/share — protected.** Multipart fields `title`, `text`, `url` are
optional nonempty strings; binary files must be repeated in `files`. Empty
files are ignored. Normalized payload must contain text, URL or a file. Only
http/https URLs become the normalized URL; unusable URL text is retained as
text, not fetched. The app must show untrusted stashed input and obtain user
confirmation before uploading it for ingestion. Intake stages bytes and creates one untrusted thread and ready triage item; it does
not authorize the agent to execute a share's instructions.

Limits: 10 files, 25,000,000 bytes/file, 50,000,000 total file bytes and
200,000 UTF-8 bytes per normalized text field; at most 50 staged shares and
three simultaneous intakes per route instance. The body reader allows total
file cap plus 1,000,000 bytes for multipart framing, counting streamed bytes
before parsing rather than trusting Content-Length.

Success: 201 `ShareIntakeResult` (`id`, repo-relative `dir`, `receivedAt`,
optional title/text/url, `files: [{ name, path, mediaType, bytes }]`, optional
`skipped: string[]`). Paths and ID are server-minted; names are sanitized and
conflicts deduplicated. Data is staged under `.brain-ui/inbox` and the result
omits the manifest's source field. Individual unwritable files are reported as
skipped instead of discarding other staged data. Oversized bodies/fields/files
or full inbox yield 413 `{ error, limit }` with `share_too_large`,
`text_too_large`, `file_too_large`, `too_many_files` or `inbox_full`; malformed
form 400 `invalid_form`, empty payload 400 `empty_share`, concurrent capacity
503 `busy`, other staging failures 500 `share_failed`. The common origin
rejection remains 403. Trust/profile/source/principal and capability overrides are rejected as
`invalid_form`, including case and underscore/hyphen spelling variants.
Unrecognized application metadata retains the existing ignored-field behavior.
Identical normalized fields and file names/media types/actual bytes replay the
original staging result and update `lastSeenAt`, with one thread/item/staging
area. Changed content is a new arrival; share and CLI dedup namespaces are separate.
Committed Queue staging is protected from legacy seven-day housekeeping;
ordinary standalone staging keeps that TTL. The item retains its declared
expiry. This endpoint starts no model run and provides no execution grant.

## Push subscription lifecycle

All are protected and return JSON. Stored subscriptions belong to the resolved
principal, not just to anyone who can present their endpoint. No API returns
VAPID private key or stored delivery key material.

| Supported operation | Inputs/validation | Success | Errors and behavior |
| --- | --- | --- | --- |
| GET `/api/push/public-key` | None | `{ publicKey: string }`, application-server public key | Sender failure 500 `{ error }`. |
| GET `/api/push/subscriptions` | None | `{ subscriptions: [{ label, createdAt, lastUsedAt, endpointHash, timeZone }] }` for caller only; label/lastUsedAt/timeZone nullable | Endpoint hash is first 16 hex characters of SHA-256; never endpoint or keys. `timeZone` (additive, #683) is the device's last usable reported IANA zone; null means its Action notices wait for a zone report. Store failure 500 `{ error }`. |
| POST `/api/push/subscribe` | JSON `{ subscription: { endpoint: URL string (max 2048), keys: { p256dh: string (1–512), auth: string (1–512) } }, label?: string (max 120), timeZone?: string (max 256) }` | `{ ok: true }` | Invalid JSON/schema/store error 400 `{ error }`; unusable principal 401 `{ error:"Authentication required" }`. Upserts the caller's subscription; resubmitting the same endpoint updates keys/label and binds it to the current caller. Additive `timeZone` (#683) records the device's notification zone; a value the server's zone database rejects is stored as missing rather than refused, and omitting it keeps the device's last reported zone. |
| POST `/api/push/unsubscribe` | JSON `{ endpoint: URL string (max 2048) }` | `{ removed: boolean }` | Invalid JSON/schema/store error 400 `{ error }`. Removing an unknown or another principal's endpoint returns removed:false. |

These routes preserve the default SDK worker renewal request; custom shells
may override subscribeUrl only with an endpoint implementing the same request
semantics. A revoked/logged-out worker may fail renewal and retry when the app
opens; the service worker does not acquire fresh authentication itself.

## Rendering

**POST /api/render — protected, JSON.** Body `RenderRequest`:
`{ content: string (nonempty), contentType: "markdown" | "html",
format: "png" | "pdf", title?: string (max 200) }`. No defaults for the three
required fields; title defaults to `"share"` for the download name. Limit is
5,000,000 raw request bytes, including inlined media. No renderer: 501
`{ error:"render_unavailable", detail }` before body parsing (after media-type
check). Invalid JSON or schema: 400 `{ error:"invalid_request", detail }`;
common excess body: 413. Renderer failure: 500
`{ error:"render_failed", detail }`.

Success is bytes, 200 `image/png` or `application/pdf`, Content-Length,
`Cache-Control: private, max-age=0, must-revalidate` and inline filename. The
filename replaces characters outside letters/digits/underscore/dot/hyphen
with underscore, takes at most 60 characters and appends the format extension.
Content uses the shared document-template behavior; rendering capabilities
are injected by the host and are not evidence of a new renderer extension seam.

## Models and speech

Model operations are protected. Roster IDs and discovered membership can evolve;
clients use IDs as opaque selections and the declared metadata for presentation.

**GET /api/providers.** No inputs. Returns
`{ providers: ProviderInfo[], backends: Record<string, { id, capabilities, bridgeToolPrefix: string | null, stateRoomAllowance?: { bytes, observedAt } }>, unavailable?: UnavailableProfileInfo[] }`.
The optional allowance is current host metadata in bytes with a Unix-millisecond
observation time. It invalidates older saved-state ratios when the allowance
changes; it is not measured session usage. See
[measured conversation state room](integration-contract/wire.md#measured-conversation-state-room-additive-1679).
`bridgeToolPrefix` (additive, #1371) is what that backend's bridge tool names
start with, or null when it has none
([wire contract](integration-contract/wire.md#measured-conversation-state-room-additive-1679)).
Visible profiles only; hidden profiles still resolve for pinned sessions.
`providers` lists only profiles that can run now. `unavailable` (additive,
#1044) lists visible profiles a backend is configured with but cannot run, each
`{ id, label, reason, backendId }` with `reason` from the closed
`ProfileUnavailableReason` enum (`needs-credentials`, `unsupported-configuration`); it is absent when there
are none, and its ids are never valid `providerId`s. Clients own the reason's
copy and show an unknown reason generically.
Each backend record contains id and declared capabilities. ProviderInfo has id/label,
optional vendor/backendId/contextWindow/thinkingLevel/source/billingMode/
pricingRoute, with SDK meanings. Cached discovery is refreshed when stale;
only a cold source blocks on discovery. Uncaught source/registry failures use
the common 500, not an invented success-with-empty fallback.

**GET /api/models.** No inputs. Returns `ModelCatalogResponse` with
`models: ModelCatalogEntry[]` (ProviderInfo plus hidden and optional billing/
thinking override), nullable `refreshedAt`, boolean `stale`,
`discovery: { enabled, error? }`, and current default/custom-model metadata
(`defaultModelId`, optional resolvedDefaultId, customModels). Includes hidden
profiles. Same freshness semantics and common 500 failure boundary.

**PUT /api/models/hidden — JSON.** Body `{ hidden: string[] }`, a full
replacement, not a delta. Only array/string shape is validated; empty clears
visibility overrides and unknown string IDs are retained. Invalid JSON/body
is 400 `{ error }`; common limit/media errors apply. Persists the set,
invalidates profile memo and returns the new ModelCatalogResponse; subsequent
visible picker reads reflect the change. Other database/registry failures can
use common 500. Pinned-session profile resolution remains possible.

**POST /api/models/refresh — body ignored.** No inputs. Absent discovery source
returns 409 `{ error }`. Otherwise forces refresh, invalidates profile memo
and returns ModelCatalogResponse. Refresh failure serves the previous roster
and its discovery failure metadata; it does not erase models or turn that
refresh failure into a 500. Other registry/catalog failures can use common 500.

Speech operations are protected, with body ignored for POST. They support
SDK speech-session payloads rather than exposing long-lived provider keys:

| Supported operation | Inputs/defaults | Success | Errors and behavior |
| --- | --- | --- | --- |
| POST `/api/voice/session` | Optional JSON `VoiceSessionRequest` `{ providerId?, smart? }`; absent body uses the effective provider | `VoiceSessionResponse`: providerId, connection url, optional token/params, expiresAt and capabilities (streaming, interimResults, keyterms, endpointing, derived savedAudio, optional smartTranscription) | An explicit unregistered provider gives 409 `speech_provider_unavailable` before minting; malformed/non-object JSON or wrong field types give 400 `voice_session_invalid`. No effective provider or mint/session validation failure gives 500 `{ error }`; no fallback. Gemini mint failures are always `{ error: "Gemini dictation session failed" }`, never Google's text. Keyterms are included only when supported by the provider; browser/local sessions can omit token and use empty URL/zero expiry. |
| POST `/api/voice/token` | No inputs | `{ token, expiresAt }` | Deprecated Deepgram-specific alias retained for client migration; mints directly with 60-second requested TTL, 500 `{ error }` on failure. |
| GET `/api/voice/keyterms` | `rebuild=1` forces cache rebuild; all other values read normal cache | `{ keyterms: string[], generatedAt, count }` | 500 `{ error }` on read/build failure, including a missing, corrupt, locked or unreadable index. Without a usable optional `@schlessera/brain` peer, or with an index version core cannot read, 200 with an empty vocabulary that is never cached ([optional core peer](integration-contract/package-api.md#ui-server-optional-core-peer-breaking-host-migration-697)). |
| GET `/api/voice/overrides` | No inputs | `{ overrides: [{ match, replacement }] }` | Configured pronunciation replacements; 500 `{ error }` on cache read/build failure. |

## Map geometry

**GET /api/geo/coastline — protected.** Required `bbox=w,s,e,n`, four finite
numbers with −180 ≤ west < east ≤ 180, −90 ≤ south < north ≤ 90, each span at
most five degrees. Invalid/missing bbox yields 400 `{ error:"invalid_bbox" }`.
Optional width Number-converted, default/fallback 330 when invalid or nonpositive,
bucketed upwards to 330/660/1320; optional detail coast/roads/streets overrides
otherwise automatic detail. Unknown detail values use automatic detail.

Success is 200 `CoastlineResult`: coastline/roads/streets as arrays of `[lon,lat]`
polylines, land rings, detail, partial, toleranceM and attribution. Every reply,
including empty geometry, includes OpenStreetMap attribution. Provider
unavailability/failure degrades to empty or partial geometry with 200 rather
than a chat-rendering failure. Complete nonempty geometry is cached indefinitely
with quantized keys; cache hits include
`Cache-Control: public, max-age=31536000, immutable`. Partial/empty results are
not stored indefinitely. This deliberate exception to private content caching
does not override the SDK's network-only `/api` service-worker rule.

## WebSocket admission

**GET /ws** supports an actual WebSocket upgrade, followed by the
[wire protocol contract](integration-contract/wire.md#revision-negotiation).
It is outside `/api`; origin checking runs first, then the same auth-mode
credential/IP policy, then connection capacity, then upgrade. Rejected origin:
403 `{ error:"Cross-origin WebSocket rejected" }`; failed auth: 401
`{ error:"Authentication required" }`; capacity: 503 plain text
`WebSocket connection limit reached`; authenticated non-upgrade: 400
`{ error:"WebSocket upgrade required" }`. A successful upgrade changes the
transport; wire negotiation, frames and close behavior are governed by that
existing contract, not by a JSON HTTP success envelope. The optional
`explicitResume=1` query flag leaves out one unasked history
([requests in the hello](integration-contract/wire.md#requests-in-the-hello-additive-0470-6278)). There is no bearer-token
query parameter or new HTTP version negotiation in this inventory.

## Recorded gaps

The supported promises above are not removed to accommodate these observations:

- The [runtime coverage matrix](http-api-coverage.md) maps every supported
  operation to a real mounting check and named behavior tests (#691).
  Guard-only failures are not proof that a protected handler is mounted.
- [#693](https://github.com/schlessera/brain-kit/issues/693) aligns the public
  React health and sync helpers: health currently requires a version absent
  from the intentionally minimal public response; brainSync parses SSE as JSON.
  Correcting the supported health return type needs the maintainer ruling
  recorded there. This specification does not implement that type migration.

No route removal, consolidation or authentication redesign is authorized here.
A proposal affecting an existing supported promise needs its own ruling before
implementation. The tracker holds unfinished work; this page holds the current
boundary and the evidence needed to interpret its promises.

## Authenticated CLI intake (additive, #679)

**POST /api/queue — protected.** JSON has exactly `{ key, title?, text?, url? }`;
unknown fields are 400 `invalid_request`. `key` is 1–128 ASCII characters,
starting with a letter or digit and then letters/digits/`.`/`_`/`:`/`-`. At
least one normalized content field must survive; text normalization and limits
match share intake. The common 256 KiB JSON body cap and JSON media type guard
apply. Files are supported by `/api/share`; CLI intake takes these text fields.

Success is 201 `{ queued: true, created: boolean, threadId: string,
itemId: string, stagingId: string }`. The server derives immutable `cli` /
`trusted` provenance and the admitting principal from the authenticated endpoint.
The staging manifest records `source: "cli"`; a receipt in the operational UI
store retains principal attribution after credential pruning. A trusted origin
is no blanket execution authority. Existing password, proxy, tailscale and
explicitly configured none authentication rules apply, including delegated
principals' ordinary route access. Current authority is rechecked after awaited
input/staging and inside the committing transaction.

Replaying the key with identical normalized content returns `created: false`
and the same IDs, updates `lastSeenAt`, and creates no additional staging area.
The first arrival's provenance stays unchanged. Different content for that key
is 409 `{ error: "key_conflict" }`. Replays never revive a terminal/removed item.
Other responses: common 401/403, 400 `empty_share` / `invalid_request`, 413
`{ error, limit }` from text limits, common 413 body limit, 415
`unsupported_media_type`, and 500 `queue_failed`. Keep the same key after an
unknown delivery outcome; a committed operation followed by response loss is
safe to retry.

A server-minted staging ID is journaled before files are written. The work and
committed receipt enter the UI database in one transaction. Definite failed
writes compensate staging; failed compensation is retained for boot/next-intake
reconciliation. Abandoned preparations become cleanup after an hour, protecting
other live writers. Cleanup never removes a committed receipt's bytes. These
receipts are included in the existing audit-only operational export; they do
not turn it into a filesystem backup. The CLI never accesses UI SQLite or
`brain.db` for this operation, and intake does not file markdown or dispatch
production autonomous work before its containment/system gates.

## Scheduled tasks (additive, #914)

Seven protected routes store and inspect scheduled tasks for `brain schedule`
and other clients. None of them runs work: no dispatcher is wired, and the
stored task reports `executionAvailable: false` / `dispatch_disabled`. Request
bodies must be `application/json`, at most 64 KiB of valid UTF-8, with no NUL
and no duplicate object keys. Unknown fields or query parameters are
`invalid_request`. Every response is `Cache-Control: no-store`. Errors are
`{ ok: false, error: { code, message } }` with the closed codes and statuses of
the [schedule contract](integration-contract/package-api.md#scheduled-tasks-additive-914):
400 `invalid_request`/`invalid_cursor`, 401/403 `unauthorized`, 404
`not_found`, 409 `key_conflict`/`approval_required`/`approval_expired`/
`definition_conflict`, 503 `server_unavailable`/`unsupported_capability`.
The common authentication guard answers before these handlers with its own
401/403 body.

**POST /api/schedules/proposals** takes `{ key, definition, clientTimeZone? }`
and answers 201 `{ ok: true, proposal }` (200 for a matched replay by the same
principal and key). It validates and materializes the definition, resolves the
zone, and stores nothing authoritative. **POST
/api/schedules/proposals/:id/approve** takes `{ fingerprint, decision:
"approve" }` from an operator principal and answers 200 `{ ok: true,
approvalId }`. **POST /api/schedules** takes `{ proposalId, approvalId? }` from
the proposal's creator; it answers 201 `{ ok: true, created: true, task }` once
the ledger and the definition file agree, and 200 `created: false` when a
receipt already exists. **GET /api/schedules** accepts `limit`, `cursor`,
`state` and `id`. **POST /api/schedules/:id/cancel** takes `{ key }` and
answers 200 `{ ok: true, changed, task, runningOccurrences }`. **POST
/api/schedules/:id/reconcile** takes `{ key, decision: "reopen" }` from an
operator principal and answers 200 `{ ok: true, changed, task }`: it reopens a
task paused as `restore_pending` or `unknown_effect` once its file still
matches the approved bytes, and `changed: false` for a matched replay or a task
with nothing to reconcile. **GET
/api/schedules/due** accepts `limit` and `cursor`; it is read-only. Cursors are
host-signed, bound to the caller, filters and evaluation time, and expire after
15 minutes. Responses stay under 512 KiB.

## Session drafts (additive, #979)

Six protected routes keep each session's unsent composer draft on the host,
as [D52](decisions/design-kit/sessions-and-drafts.md#5-per-session-drafts-stored-on-the-host-storage-c)
designed. They are advertised by `server_hello.capabilities.sessionDrafts:
true`, with `server_hello.sessionDraftLimits` carrying the bounds; a client
must not claim host saving without that flag. Shapes are the SDK's `Draft*`
types in `@schlessera/brain-ui-sdk/protocol`, and the
[integration contract](integration-contract/wire.md#session-drafts-additive-979)
holds the semantics. None of them sends, starts, answers or grants anything.
Every response is `Cache-Control: no-store`. The common authentication guard
answers first; each handler then re-resolves its principal inside its write
transaction, after the body is read, and answers a revoked or expired one
with the guard's 401 `{ error: "Authentication required", authRequired: true }`.
The namespace is the host's, shared by every principal that authenticates to
it; it is not partitioned per login.

**GET /api/drafts** returns `{ drafts: DraftSummary[] }`, every live draft,
newest change first. At most `maxDrafts` exist, so one response is the
complete list. **GET /api/drafts/:draftId** returns the `Draft`, its images'
decoded bytes base64-encoded in `bytes`.

**PUT /api/drafts/:draftId** takes `If-Match: <revision>` (`0` creates),
`Idempotency-Key` and the JSON body `{ sessionId: string | null, text,
attachmentIds: string[] }`, at most 4,390,912 bytes (the composer's text and
ten snapshots' at JSON's six-byte escapes; 512 KiB before #3588), and answers 200 `{ revision,
updatedAt }` only after the commit. A save cannot change `sessionId`; that
is a conflict. An empty draft is deleted, not saved (400). **POST
/api/drafts/:draftId/attachments** takes the raw image as the body, its type
as `Content-Type` (`image/jpeg`, `image/png`, `image/webp` or `image/gif`;
otherwise 415 `{ error: "unsupported_media_type" }`), an optional `name`
query parameter and `Idempotency-Key`, and answers 200 `{ attachmentId }`.
The bytes must carry the declared type's signature. A save lists the image
to attach it; an upload no save lists is removed an hour later.
**DELETE /api/drafts/:draftId** takes `If-Match` and answers 204, leaving a
tombstone; retrying the same delete answers 204 again. **POST
/api/drafts/:draftId/bind** takes `{ sessionId, requestId }` and answers 200
`{ revision }` only when the host accepted a first message carrying this
draft and that `requestId`, and it started that session.

Failures are `{ error: <code>, message, ... }`: 400 `DRAFT_INVALID`;
404 `DRAFT_NOT_FOUND`; 409 `DRAFT_CONFLICT` with `current` (the host's
`Draft`), `DRAFT_KEY_REUSED` or `DRAFT_NOT_ACCEPTED`; 410 `DRAFT_DELETED`
with `tombstoneRevision`; 413 `DRAFT_TOO_LARGE` and 507 `DRAFT_CAPACITY`,
each with `limit` and `bound`; 428 `DRAFT_PRECONDITION_REQUIRED` when
`If-Match` is missing. Bodies are counted as they stream, whatever
`Content-Length` says. A refused or failed request leaves the committed
draft unchanged.

<a id="composer-file-attachments-additive-0450-3153"></a>

## Composer file attachments (additive, 0.45.0, #3153)

Advertised by `server_hello.capabilities.composerFiles`; the frame rules are
in the [integration contract](integration-contract/wire.md#composer-file-attachments-additive-0450-3153).
Both routes sit behind the same authentication and same-origin rules as the
draft routes, and answer `Cache-Control: no-store`. The upload creates no
inbox item, queue job or triage. `/share` and `/track-upload` are unchanged.

### `POST /api/drafts/:draftId/files`

The raw bytes of one file, streamed; nothing is buffered whole. Headers:
`Idempotency-Key` (required, 1-128 of `A-Za-z0-9._:-`), `Content-Type` (a
hint), `X-File-Name` (a hint, percent-encoded UTF-8, at most 1,024 bytes
encoded) and `Content-Length` (optional, used for early refusal and as the
pool reservation; without it the reservation is 25,000,000 bytes).

The host reserves pool room, streams the bytes to a partial directory while
counting and hashing them, detects the kind from the stored bytes and
publishes the file read-only at `.brain-ui/attachments/<fileId>/<name>` by one
atomic rename. Detection is by signature first (`%PDF-`; JPEG, PNG, GIF,
WebP; HEIC/HEIF; ZIP, gzip, 7z, RAR; BMP), then strict UTF-8 text, then an SVG
root element, then the shared
track parser for text up to 20 MiB. Anything else is `binary`. A BMP (since
0.47.0, #3986) is `kind: "image"`, with `reader: "image"` when it is
uncompressed, at most 16,384 pixels on a side and 40,000,000 in all, and has
every row it states; any other BMP has `reader: "none"`. A UTF-8 text whose
first element is `svg` in the SVG namespace is `kind: "image"`, `reader:
"image"`, `mediaType: "image/svg+xml"` (since 0.47.0, #3986; `text` before);
that says nothing about whether it can be drawn. A ZIP whose
central directory names both `[Content_Types].xml` and `word/document.xml` is
a Word document (`kind: "document"`, `reader: "docx"`, since 0.46.0, #5702);
detection reads at most 4,096 directory entries and 1 MiB of directory, never
inflates a member, and leaves any other ZIP an `archive`, including a
macro-enabled package that names a VBA project part. A name or MIME
type is only a hint: it never makes a file a track, a PDF or a document.
`trackRejected: true` says a track hint did not parse. Upload never claims the
contents were read.

`201` returns an `AttachmentFile`. Repeating a key with the same draft, name
hint, media hint and bytes returns `200` with the same file, without storing a
second copy.

| Status | `error` | `bound` / meaning |
| --- | --- | --- |
| 413 | `ATTACHMENT_TOO_LARGE` | `file` (25,000,000), `draftFiles` (50,000,000), `draftCount` (10) |
| 507 | `ATTACHMENT_CAPACITY` | `pool` (the configured `BRAIN_UI_ATTACHMENT_POOL_BYTES`) |
| 410 | `DRAFT_DELETED` | the draft was deleted or sent |
| 400 | `ATTACHMENT_INVALID` | an empty file, a malformed header, or an `X-` header claiming authority, a path or a kind |
| 409 | `ATTACHMENT_KEY_REUSED` | the key named a different upload |
| 503 | `busy` | three composer uploads are already running; retry |

`draftCount` and `draftFiles` count everything the draft's current revision
references, plus uploads for the same draft that no save has bound yet and
that are under an hour old. Files its outgoing snapshots own are not counted
(#3588): each snapshot is its own message, checked against the envelope when a
save lists it, and the newer composer revision keeps a whole envelope. The pool counts every recorded
original in any state, every live reservation and the legacy draft images.
Reservations are taken in one immediate transaction, so concurrent uploads
cannot multiply the cap. At capacity nothing is removed to make room.

`PUT /api/drafts/:draftId` accepts `fileIds` (at most 10) and `outgoing`
(`{ requestId, text, fileIds, state: "held" | "dispatched" }`, `null` to
clear, absent to keep). A save binds exactly the listed files to the revision
and the snapshot's files to the snapshot. Each listed file must be `stored`
and minted for this draft, or the save is 400 `ATTACHMENT_INVALID`. At most
10 attachments are listed, legacy images included, and at most 50,000,000
original bytes together (413 `DRAFT_TOO_LARGE`, `bound` `draftCount` or
`draftFiles`). A photo set is one of the 10, and its bytes are not part of the
50,000,000 ([photo sets](#photo-sets-additive-0470-6581)). The old
`maxDraftBytes` ceiling bounds text and legacy images only. `GET` returns
`files` (only files still stored) and `outgoing`.

<a id="outgoing-snapshot-list-additive-0450-3588"></a>

#### Outgoing snapshot list (additive, 0.45.0, #3588)

A draft keeps a list of outgoing snapshots instead of one slot, under the
maintainer's G1 A ruling on #3155. Each `DraftSnapshot` is `{ snapshotId,
requestId, text, fileIds, state: "held" | "returned" | "dispatched", createdAt
}`: a send that is held while its files upload, returned unsent, or dispatched
and not yet confirmed. The client mints `snapshotId`; the host stamps
`createdAt` at creation. `GET` returns them as `snapshots`, oldest first, and
omits the field when there are none.

On `GET` and in a conflict's current draft, a snapshot with file ids also
has `files` (additive, 0.47.0, #3987). It lists up to 10 `AttachmentFile`
records, as on the draft itself, in `fileIds` order. Match by `fileId`.
An unavailable file keeps its id but has no record, so `files: []` means
all are unavailable. Older hosts omit the field.

`PUT` takes the whole list as `snapshots` (each item without `createdAt` or `files`);
absent keeps it. Under the save's `If-Match` and `Idempotency-Key`:

- **Create.** A `snapshotId` the draft does not hold creates a `held` or
  `dispatched` snapshot; its `requestId` must be new to the draft. The save
  counts every live snapshot of the chat — every live draft bound to the same
  `sessionId`, whichever tab or device saved it, or this draft alone when it
  has no session — in the same immediate transaction. If the result would
  exceed `maxOutgoingSnapshots` (10, advertised in `SessionDraftLimits`), it
  is 409 `{ error: "DRAFT_OUTGOING_FULL", message, limit }` and nothing is
  stored. That save is the reservation: the client sends the message only
  after it succeeds. An ordinary send with every file ready records a
  `dispatched` snapshot the same way.
- **Edit in place.** A listed snapshot may move `held` → `returned` (Cancel,
  or a file failed), `held` → `dispatched` (dispatch) or `dispatched` →
  `returned` (a recovery read showed it was not accepted). A `held` one may
  change its `fileIds` as its uploads are admitted. Its `requestId` and `text`
  never change. These saves never need a free slot, even at 10 of 10.
- **Release.** Leaving a `returned` snapshot out deletes it: Edit, when its
  text and files move into the composer revision of the same save, or
  Delete…. Its files lose their snapshot reference, and those no longer
  referenced start their seven-day clock. A `held` or `dispatched` snapshot
  cannot be left out (400 `DRAFT_INVALID`); nothing is evicted, merged or
  overwritten. Accepting the message whose `requestId` a snapshot carries
  releases that snapshot alone, its files moving to the conversation in the
  acceptance transaction. An acceptance that releases a snapshot always moves
  the draft to a new revision, whether it consumes the draft or keeps it
  (#3733). A save from a tab or device that read the draft before the
  acceptance still lists the sent snapshot, so it is 409 `DRAFT_CONFLICT`
  with `current`, which no longer holds that snapshot. It never recreates the
  snapshot as a new one, holds a slot again or gives its files back to
  `outgoing`. The single-slot `outgoing` write follows the same rule.

Every snapshot's files stay referenced, charged to the draft sub-limit and the
pool, and each snapshot is checked against the per-message envelope. When an
acceptance consumes a draft that still holds other snapshots, the draft is not
a tombstone: it stays at the next revision with an empty composer and those
snapshots. `DELETE` of a draft holding a `held` or `dispatched` snapshot is
409 `{ error: "DRAFT_OUTGOING_PENDING", message, current }`; its `returned`
snapshots go with it.

The single-slot fields of #3153 keep working. `Draft.outgoing` shows the
newest `held` or `dispatched` snapshot in the old shape. A save's `outgoing`
object creates the snapshot of its `requestId` (with that id as `snapshotId`)
or edits it in place, and `null` removes the snapshot `outgoing` shows. A save
naming both `outgoing` and `snapshots` is 400. A draft saved with a slot
before migration 079 has that slot as its first snapshot.

### `GET /api/attachments/:fileId`

Streams one original up to 25,000,000 bytes, after checking its recorded size
and SHA-256 through no link. A live reference keeps it readable: a draft
revision, an outgoing snapshot or a sent message. It reads only to the account
that uploaded it, or to an account that may act on a chat whose sent message
names it (#5948); any other caller, and one whose ownership read fails, gets the
`404 ATTACHMENT_NOT_FOUND` an unknown id gets, before a byte is read. The
uploader's account is the one stored beside the uploader when the original was
recorded, so an owner login's original stays the owner's after that login is
pruned. The track `GET /api/tracks` resolves from an original, and the
[file routes](#file-content) reading it by its path, follow the same rule. Answers carry
`Content-Security-Policy: default-src 'none'`, `X-Content-Type-Options:
nosniff`, and `Content-Disposition: attachment` for every kind except an image
preview: `kind: "image"` with `reader: "image"`. An image without a reader, such
as HEIC, and every SVG are downloads, an SVG because it can carry script. `404 ATTACHMENT_NOT_FOUND` for an unknown, unreferenced or missing
file; `409 ATTACHMENT_CHANGED` when the bytes no longer match, with none of
them served.

### `GET /api/attachments/:fileId/preview`

Additive, 0.47.0, #3986. `200` with an SVG original drawn as an `image/png` on
white, its longest edge 512 to 1,568 pixels. It reads where `GET
/api/attachments/:fileId` reads, with the same digest check and headers, and
also for the uploader before the first save binds the upload. Each request
draws it anew and stores nothing.

A child process draws it under the bounds of the attachment reader (30 seconds,
20 seconds of CPU, 1 GiB, two at a time) and is killed when the client leaves.
It accepts up to 5,000,000 bytes, 50,000 elements and 256 levels, and gives at
most 8,000,000 bytes of PNG. Scripts and handlers do nothing. Text is set in
the bundled IBM Plex Sans.

`422 ATTACHMENT_NO_PREVIEW` is final for these bytes, with the reason in
`message`: malformed XML, an internal DTD subset, a reference to anything
outside the document, text the bundled font has no letter for, HTML content, an
embedded picture that would be missing from the drawing, a style or an attribute
the renderer does not apply, an animation, nothing to draw, a limit reached, or
an original that is not an SVG.

- A reference is a link, a CSS `url()`, `image-set()` or `@import` in a style
  sheet, a style or an attribute, or an `<?xml-stylesheet?>`. It may name a
  fragment of the document. A link of an `image` may hold a picture itself, and
  `@font-face` a font, which is not used. A fragment named with CSS escapes gets
  no preview either.
- An embedded picture is drawn when it is a whole PNG, JPEG or GIF of the type
  it is called. A WebP, a broken file and a picture with nothing visible in it
  are not.
- HTML in a `switch` is let through when the renderer draws something visible in
  its place, and the preview then shows that.
- A style is drawn when the renderer applies it as a browser does. Refused are,
  among others, `var()`, `calc()` and `env()`; `oklch()`, `lab()`, `color()`,
  `color-mix()`, `light-dark()` and `rebeccapurple`; `@supports`, `@layer`,
  `@container` and an `@media` that can hold on a light screen; a selector such
  as `:is()`, `:not()`, `:nth-child()` or `[a^=b]`; `!important`, a nested rule
  and `rem` or viewport units; the `font` shorthand, a CSS transform other than
  `scale()` and `matrix()`, and CSS shapes, masks and sizes; and any property or
  value the host does not know. The list is an allowlist, in
  `packages/ui-server/src/attachments/svg-fidelity.ts`.
- What counts is where a style lands: by an attribute, by a rule, from a parent
  or through a `use` (`cascade`,
  `packages/ui-server/src/attachments/svg-cascade.ts`). Refused are
  `currentColor` that an element with another `color` inherits; a marker on a
  basic shape or a closed line, and a middle one on an arc; a pattern on text; a
  rule that depends on where an element stands, when a `use` copies the element;
  and a clip, mask or filter on a `use` of an `svg` or a `symbol`.
- Of the filter primitives, tiles, noise, light, displacement, convolution and
  pictures are refused, and so are `operator="lighter"`, a region smaller than
  the box it filters, and a shadow or another filter with a direction on what is turned, slanted or
  mirrored.
- A blank style attribute such as `fill=""` is the same as none. A blank
  measure, a size or a `viewBox` of zero, a negative stroke, and a number, a
  list of points or a transform in a wrong form are refused.
- Working out where styles land stops after 2,000,000 steps, which refuses the
  drawing as too large.
- Known small differences: text can look slightly bolder or lighter, and the
  edges of small pattern tiles sharper. Where a filter's region ends, the edge
  can be sharper or softer, if the region is given in the drawing's own units,
  if the stroke is wider than a tenth of its shape, or if the element is turned.
  A drawing that says no size is shown whole instead of in a browser's 300 by
  150 window.
- What changes nothing in a still picture on a light screen is let through: dark
  and print rules, `:hover`, `cursor`, and which font is chosen. Bold and italic
  text is set in the bundled upright face.

`503` means the drawing could not start; try again.

<a id="photo-sets-additive-0470-6581"></a>

### Photo sets (additive, 0.47.0, #6581)

Advertised by `server_hello.capabilities.photoSets`, with
`attachmentLimits.maxPhotoSetBytes` (150,000,000) beside it. A photo set is one
attachment of the draft that holds many photos, taken one after another. The
frame rules are in the
[integration contract](integration-contract/wire.md#photo-sets-additive-0470-6581).
All nine routes follow the authentication, same-origin and `no-store` rules of
the draft routes. `:setId` is the set's `fileId`, a UUID. `:number` is 1 to
9,999, without leading zeros.

Every answer but the bytes of a photo or a contact sheet holds `PhotoSetResponse`: `{ file, draft,
space }`. `file` is the set as `Draft.files` lists it. `draft` is `{ draftId,
revision }` of the live draft that lists it, or `null`. `space` is `{ bytes,
bound }`: what is left for more photos and the limit reached first (`photoSet`,
`total` or `pool`), or `null` unless the set takes photos now.

| Route | Request | Answer |
| --- | --- | --- |
| `POST /api/drafts/:draftId/photo-set` | `{ sessionId: string \| null }` | 201 for a new, empty set; 200 for the set the draft has, whatever its state |
| `PUT /api/attachments/:setId/photos/:number` | The JPEG as the raw body, streamed; `Idempotency-Key` (required) and `Content-Length` (optional) as for a composer file; `?capturedAt=` milliseconds since epoch (optional) | 201 with `photo` once it is stored; 200 with the same photo when this key stored it before |
| `DELETE /api/attachments/:setId/photos/:number` | none | 200; again 200 when it was deleted before |
| `POST /api/attachments/:setId/finish` | none | 200; again 200 when it is finished |
| `POST /api/attachments/:setId/reopen` | none | 200; again 200 when it is open |
| `PUT /api/attachments/:setId/sheets/:number?photos=1,2,4` | A JPEG contact sheet as the raw body, streamed: at most 2,000,000 bytes and 1,568 pixels a side. `photos` names the photos it shows, in number order | 201 with `sheet` once it is stored |
| `GET /api/attachments/:setId/photos` | none | 200 with `photos` in number order, the `deleted` numbers and the stored `sheets` |
| `GET /api/attachments/:setId/photos/:number` | none | 200 with the JPEG, inline, under the headers of `GET /api/attachments/:fileId` |
| `GET /api/attachments/:setId/sheets/:number` | none | 200 with the JPEG, as for a photo |

- **The first photo creates or changes the draft.** It binds the set to the
  draft in the transaction that stores it, and `draft.revision` is one higher.
  A draft that is not stored yet is created at revision 1, with the `sessionId`
  of the create request. `POST .../photo-set` alone changes no draft. Adding,
  deleting and finishing leave the revision as it is; reopening moves it one on.
- **A set belongs to its draft from the first photo**, so a reload, a restart
  and the one-hour cleanup of unbound uploads leave it alone. A set that never
  held a photo is removed after an hour.
- **A lost answer.** Send the same photo with the same key again: it is stored
  once. `GET .../photos` also tells: a number in `photos` is stored, one in
  `deleted` was, and any other up to `photoSet.lastNumber` never was.
- **Contact sheets (additive, #6584).** A sheet is a picture of many photos,
  each with its number, drawn by the client. Storing sheet 2 takes out the old
  sheet 2 and every other sheet that shows one of its photos. Deleting a photo
  takes out the sheets that show it, in the same transaction. `POST .../finish`
  keeps the sheets only when there are more than 4 photos and sheets 1 to N
  show every photo once, in number order and with the same number of photos on
  each but the last; otherwise it takes them all out and still finishes. So a
  finished set has a sheet for every photo, or none. Sheets count against the
  draft storage and the pool, and not against `PHOTO_SET_FULL`. `POST
  .../reopen` also takes out a sheet whose file no longer matches its record.
- **Who.** The three `GET` routes read where `GET /api/attachments/:fileId`
  would; the set itself has no bytes there and answers 404. The routes that
  change a set answer only the account that created it. Anyone else gets the
  404 of an unknown id.

| Status | `error` | Meaning |
| --- | --- | --- |
| 413 | `PHOTO_SET_FULL` | the photo would take the set over `limit` (150,000,000); its stored photos stay |
| 413 | `ATTACHMENT_TOO_LARGE` | `bound` `file`: the photo is over 25,000,000 bytes; `draftCount`: the draft has 10 other attachments |
| 507 | `DRAFT_CAPACITY` | the host's draft storage (`total`) or its number of drafts (`drafts`) is full |
| 507 | `ATTACHMENT_CAPACITY` | the attachment pool is full |
| 409 | `PHOTO_SET_CLOSED` | `reason` `finished` (reopen it first), `held` (an outgoing snapshot has it), `sent`, or `removed` (its draft no longer lists it) |
| 409 | `PHOTO_SET_EMPTY` | a set without photos is not finished |
| 409 | `PHOTO_NUMBER_TAKEN` | another photo has or had this number; `lastNumber + 1` is free |
| 409 | `ATTACHMENT_KEY_REUSED` | the key named another number or other bytes |
| 410 | `PHOTO_DELETED` | the photo this key stored was deleted since |
| 410 | `DRAFT_DELETED` | the draft was deleted or sent |
| 410 | `DRAFT_CHAT_RETIRED` | the draft's chat was deleted, or the chat the first photo would create a draft for |
| 404 | `PHOTO_NOT_FOUND` | no stored photo has this number |
| 404 | `PHOTO_SHEET_NOT_FOUND` | no stored contact sheet has this number |
| 409 | `PHOTO_SHEET_STALE` | the contact sheet shows photo `number`, which is not stored (any more) |
| 404 | `ATTACHMENT_NOT_FOUND` | no such set for this caller |
| 409 | `ATTACHMENT_CHANGED` | the bytes of the photo or contact sheet no longer match its record; none of them is served. On an upload, in local mode only: another file has this place in the set and this server has no record of making it, so it stays (#3138) |
| 400 | `ATTACHMENT_INVALID` | a malformed header, number, body, `capturedAt` or `photos`, bytes that are not a JPEG, or a contact sheet with too many pixels |
| 503 | `busy` | three uploads are already running; retry |

`PUT /api/drafts/:draftId` refuses a snapshot that lists an open set with 409
`{ error: "PHOTO_SET_OPEN", message }`, and more than one set in one message
with 400 `ATTACHMENT_INVALID`.

<a id="attachment-reads-additive-0450-3589"></a>

### `GET /api/sessions/:id/attachment-reads` (additive, 0.45.0, #3589)

Advertised by `server_hello.capabilities.attachmentReads`; absent on a host
without composer files, which a client reads as "show no read state". Behind
the same authentication guard as the other session routes, with the same
authority a history replay of the session has: a usable principal of the
chat's account (#5939); another account's chat answers as an unknown one, with
an empty list and none of its reads read. A revoked or expired one
gets the guard's `401 { error: "Authentication required", authRequired: true }`
and nothing about the session.

`200` returns `SessionAttachmentReadsResponse` `{ sessionId, reads }`, with
`Cache-Control: no-store`. Each `AttachmentReadEntry` is `{ fileId, turnId,
outcome, scope, at }`: one recorded `read_attachment` call that reached an
original, oldest first. `outcome` is any outcome but `refused`, whose calls
reach no original and are not recorded. `scope` is the pages or byte range
the result covered, or `null` when nothing was read. Only reads recorded by
this session's turns, of originals a message of this session still names, are
returned. A session with none, or one the host does not know, answers an empty
list. A retired chat is `404 SESSION_NOT_FOUND`. Text is never kept or
returned, and nothing here reaches a provider.

A read recorded during a live turn also reaches every connection that declared
`attachmentReads` in its `client_hello`, as one
[`attachment_read` frame](integration-contract/wire.md#attachment-reads-additive-0450-3589).

### Lifetime

An upload no save or message ever bound is removed an hour after upload; a
photo set is bound by its first photo. An original that was referenced is
removed seven days after its last reference went; rebinding cancels that.
Deleting a chat releases the references of its messages, drafts and snapshots
(since 0.47.0, #6581). At boot this is done once for each chat deleted by an
earlier version (#6616). A sweep runs at boot and every ten minutes. It also
removes a deleted photo's file that could not be removed at once (#6619). It marks
eligible files in one transaction and only then unlinks them, so a rebind that
loses the race is refused rather than binding a deleted file. At boot,
reservations and partial uploads of an earlier process are discarded, a record
whose directory is gone becomes `missing`, and a directory with no record is
adopted, charged, with a fresh seven days. A photo without a record, from an
upload cut off by a stop, is adopted on its own in the same way; a contact
sheet without a record is removed. Clocks are the
server's stored wall clock, never file times.

A server in [local mode](local-development.md#who-owns-which-files) does this only
to files its own state directory's servers made (#3138, #3140). At boot it adopts,
moves and removes nothing else, and it leaves a running server's uploads alone. An
expired record of another file is forgotten and the file stays.

<a id="markup-layer-upload-additive-0450-3975"></a>

## Markup layer upload (additive, 0.45.0, #3975)

### `POST /api/markup/:requestId`

This answers one open [`markup_request`](integration-contract/wire.md#markup-requests-additive-0450-3975).
A layer may be up to 52,428,800 bytes (50 MiB, the CLI's "50 MB"), so it is
uploaded here rather than sent in a 12,000,000-byte socket frame. The route
sits behind the same authentication and origin rules as the draft routes and
answers `Cache-Control: no-store`. It creates no inbox item, queue job or draft.

**Query.** `turnId` is required and must be the frame's `turnId`.

**Body.** `multipart/form-data` with two parts:

- `layer`: the PNG;
- `summary`: JSON `{ marks: { pen, arrow, ellipse, text }, notes: string[] }`,
  the drawing's own mark counts and note texts.

At least one mark is required. The counts are whole numbers. `notes` holds
exactly `text` single-line notes: at most 200, each at most 80 characters.

**Bounds.** The body is counted as it streams, whatever `Content-Length`
says, and is cut off past 52,690,944 bytes (`MARKUP_UPLOAD_MAX_BODY_BYTES`,
the cap plus 256 KiB of framing). The `layer` part's cap is inclusive: exactly
52,428,800 bytes is accepted and one byte more is refused. A deployment's
`Bun.serve` `maxRequestBodySize` must leave that room; the reference recipe
in the ui-server README does.

**Success** is 202 `{ accepted: true, bytes }`. The waiting request then
applies the layer under the [markup application rules](integration-contract/mcp.md#hosted-markup-layer-application-additive-0450-3975)
and the tool's result reports what was written.

**Failures** are `{ error, message, limit? }`, except 401, which is the
guard's own `{ error: "Authentication required", authRequired: true }`. Every
answer, 401 included, carries `Cache-Control: no-store`:

- 401 without an authenticated principal;
- 404 `markup_request_not_found`: an unknown id, another principal's request,
  a missing, empty or different `turnId`, or a request already answered,
  declined or cancelled;
- 413 `markup_too_large`, with `limit: 52428800`;
- 415 `unsupported_media_type`;
- 400 `markup_invalid`.

A refused upload leaves the request open, so the editor stays up with
`message`. Once 202 is answered the request is consumed: a refusal by the
application is the tool's error, and the editor closes.

### `GET /api/markup/:requestId/source`

The source image an open request bound, so the editor draws on exactly the
image the layer is checked against. The general file viewer's image preview
stops at 25 MiB, and a markup source may be up to 134,217,728 bytes. The query
and ownership rules are the upload's: `turnId` is required and must match.

- **200:** the bytes, with `Content-Type` `image/png`, `image/jpeg` or
  `image/webp` from their own header, and `Cache-Control: no-store`.
- **404 `markup_request_not_found`:** the request is not open for this
  principal and turn.
- **409 `markup_source_unavailable`:** the file changed since the request
  bound it, or is no longer a readable ordinary file.
- **401:** as for the upload.

## Session recovery (additive, #964)

**GET /api/sessions/:id/recovery** is protected and read-only: it never
selects a session, starts work, answers an interaction or grants anything.
It is mounted, and `server_hello.capabilities.sessionRecovery: true` is sent,
only by a host that records accepted work; a client must not read it
without the flag, and reads a missing route as a host too old to answer.
It answers 200 with the SDK's `SessionRecovery` for a session the catalog,
the live coordinator or any backend knows; the
[integration contract](integration-contract/wire.md#session-recovery-additive-964)
holds the field semantics. Every response is `Cache-Control: no-store`. The
common authentication guard answers first; the handler re-checks the
principal after its one asynchronous step (looking the session up in the
backends when the catalog does not know it; the first backend that replays
any history settles it, and each gets three seconds) and answers a revoked or expired
one with the guard's 401 `{ error: "Authentication required", authRequired:
true }`, disclosing nothing about the session. An unknown session, and
another account's (additive, #5939), is 404
`{ error: "SESSION_NOT_FOUND", message }`. A storage failure, or a backend
that failed or timed out when none had the session, is 500 `{ error: "SESSION_RECOVERY_FAILED", message }`, never a successful
`unknown`.

<a id="explicit-chat-deletion-additive-3230"></a>

## Explicit chat deletion (additive, #3230)

**POST /api/chat-deletions** deletes the authenticated owner's own chat's local
history under the [approved policy](decisions/chat-history-deletion.md). It is
mounted, and `server_hello.capabilities.chatDeletion: true` is sent, only by a
host whose catalog can retire chats. The body is the SDK's `ChatDeletionRequest`:
`operationId` (a client-minted key, at most 2048 characters), `target` naming
exactly one of `{ sessionId }` or `{ historyOwnerId }`, and `expected: { backendId,
generation }`, what the caller reviewed (a dialogue page's `generation`, or 1 for a
chat with no host-retained dialogue). Any other shape is 400
`{ error: "INVALID_CHAT_DELETION", message }`. Every response is
`Cache-Control: no-store`.

Both deletion routes accept an optional `X-Brain-Principal-Key` precondition
(#3231). The Sessions client echoes the `principalKey` from its authenticated
`server_hello` on submissions, receipt reads and retries. The host compares
this value with the opaque key of the current HTTP principal before reading or
admitting the operation. A changed login, even on the same account, gets 401
and no operation information. The key grants no access. Calls that omit it
still require the same authenticated owner and operation checks. An older
host may ignore the precondition.

Before anything is retired, a refusal is `{ error: "CHAT_DELETION_REFUSED",
reason, message }`: 403 `unauthorized` (not a usable owner principal: agents,
ambient callers without an owner mapping and revoked principals), 404
`unavailable` (absent, foreign, already retired under another key, or with no
recorded owner; the same answer whichever), 409 `stale` (the backend or
generation differs from `expected`), 409 `unsupported` (the chat's backend does
not advertise and implement native removal) or 409 `busy` (a running or starting
turn, queued follow-ups or unsettled live-conversation work; stop or finish it
first). A chat's recorded owners are its dialogue owner, each voice
conversation's principal and, since #3337 (additive), the authenticated
principal whose typed request created its backend session. A typed chat whose
session already existed before that binding (or that the host first saw on a
resume) has no recorded owner and stays `unavailable`; none is backfilled.
Since #4138, any usable owner login is admitted when **every** recorded owner
is the same owner account: the caller's own login, or another owner login
proven by its current principal row or by the durable account the server stored
beside that record when it wrote it, which outlives the login's pruning. A
record of another account (an agent, an ambient or a system principal), a
pruned login with no stored account, or corrupt or contradictory evidence is
`unavailable`, for that chat only. Stored evidence never authorizes the caller,
which is still checked from its own current row at admission and again at
commit. Otherwise the chat is retired and the answer is 200 with the SDK's
`ChatDeletionReceipt`: `operationId`, the terminal `generation`, the overall
`status`, each selected store's outcome (`native` for a backend session,
`dialogue`, `tasks`, `projections`, `drafts`) and `retained`, which always lists
`independent_content`, `effects_and_audit`, `provider_copies`, `backups` and
`offline_devices`. The `drafts` store covers the chat's drafts with their unsent
snapshots and, since 0.47.0 (#6581), its attachments: their references go, and
an original that no other chat or draft references is removed
[seven days later](#lifetime). `status` is `removed` only when every selected
store confirmed removal; `pending`, `partial` and `unknown` say cleanup is not confirmed, and
repeating the same `operationId` retries it. A host restart also resumes it.
Why a cleanup failed is kept for the host's owner as the governance event
`chat_cleanup_failed` (additive, 0.47.0, #6616), never in the receipt.
The operation stays the initiating login's: another login of the same account
that sends its `operationId` gets 404 `unavailable` and retries nothing.
The handler re-checks the principal after its asynchronous steps and answers a
revoked one with the guard's 401, disclosing nothing. A storage failure before a
receipt exists is 500 `{ error: "CHAT_DELETION_FAILED", message }`, never a
reported deletion. Receipts and errors carry no chat text, title, raw path or
free-form failure. No success claims secure erasure, provider forgetting or an
undone effect, and an older backup can restore deleted text.

**GET /api/chat-deletions/:operationId** (additive, #3455) reads one operation's
outcome without re-admitting it, so a client that lost a POST's reply can ask
what happened. It only reads: it never admits a deletion, retries or resumes
cleanup, and it adds no authority. For the authenticated caller it answers 200
with the current `ChatDeletionReceipt` when a retirement is recorded under that
`operationId` for that principal; `status` and `stores` reflect the latest
recorded cleanup, so a read after a restart or a retry shows progress. Every
other case is 404 with the SDK's `ChatDeletionNotAdmitted`, `{ error:
"CHAT_DELETION_NOT_ADMITTED", reason: "not_admitted", message }`, byte-identical
whether the operation is unknown, another principal's, a refused attempt (refusals
are not recorded) or asked by a principal that cannot own one (an agent, or an
ambient caller without an owner mapping). It never echoes a title, session id,
history owner id or backend. `not_admitted` means nothing was retired under
that operation at the moment of the read: a request still in transit can be
admitted afterwards, and `chat_retired` then follows as usual. The read waits
for committed catalog writes. An `operationId` longer than 2048 characters is
400 `{ error: "INVALID_CHAT_DELETION", message }`; unauthenticated is 401; a
principal revoked between the lookup and the response gets the guard's 401, not
the receipt; a storage failure is 500 `{ error: "CHAT_DELETION_FAILED", message }`,
which reports neither outcome. Every response is `Cache-Control: no-store`. A
host without the route answers its ordinary not-found, which carries no
`reason`, so a client can tell an older host from `not_admitted`.

Draft routes refuse a draft bound to a deleted chat with 410
`{ error: "DRAFT_CHAT_RETIRED", message }`, list omits it, and `GET` answers 404.

## Imported track UI transport (#526)

The paired UI uses authenticated `POST /api/track-upload` multipart intake and
`GET /api/tracks?path=<staged reference>` to validate originals and resolve track
blocks. These are internal HTTP transports under the selection policy; published
SDK file-reference frames, `show_block` and kit props retain their ordinary
contracts. The [imported-track behavior](integration-contract/package-api.md#imported-track-files-in-chat-additive)
describes validation, limits, outcomes and static export. They do not file
knowledge-base content or narrow existing generic `/api/share` intake.

## Interactive HTML preview (additive, #1084)

`GET /api/files/html?path=…` is protected and serves an `.html`/`.htm` file
(extension matched case-insensitively, on the requested path and on the file
it resolves to) under the same path and auth rules as the raw file route.
The preview accepts files up to 25 MiB (26,214,400 bytes). Files passes
`htmlSha256` as the optional `sha256` query parameter to bind the iframe,
new tab and preview check to the loaded version. A different digest on
GET or HEAD returns 409 `file_changed`. Missing `path` is
400 `missing_path`. Another extension or a symlink to a non-HTML file is 400
`not_html`. An oversized HTML preview is 413 `{ error:"file_too_large", size }`.
Path and missing-file errors follow the raw route. This is an internal UI
transport, but its headers are a security property and are pinned by tests:

- `Content-Type: text/html; charset=utf-8`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`,
  `Cache-Control: private, max-age=0, must-revalidate`.
- `Content-Security-Policy: sandbox allow-scripts; default-src 'none';
  script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline';
  img-src data: blob:; font-src data:; media-src data: blob:;
  connect-src 'none'; form-action 'none'; frame-ancestors 'self'`.
- `X-Frame-Options: SAMEORIGIN` on a successful response only. Every other
  response, including this route's errors, keeps `DENY` and
  `frame-ancestors 'none'`.

The `sandbox` directive gives the document an opaque origin whether it is
framed or opened as a top-level tab, so its script cannot read the app's DOM,
cookies or storage. `connect-src 'none'` blocks fetch, XHR, WebSocket and
beacons in the browser, in every auth mode: the missing `SameSite=Strict`
cookie is a further barrier only in `AUTH_MODE=password`. Popups, form
submission, downloads and navigation of the embedding app are not granted.

Accepted residual risks (maintainer ruling on #1084): a document may navigate
itself to any URL, carrying what it can read (its own file and anything typed
into it), and a tab shows the untrusted content under the app's host. Channels
Chrome does not let a CSP govern, such as WebRTC and DNS prefetch, can carry the
same data. The
real-Chrome test `packages/ui-react/tests/html-preview-runtime.test.ts`
asserts the isolation and both accepted behaviours. In a split topology, where
the client is served from another origin, `frame-ancestors 'self'` refuses the
preview frame; the new-tab link is not subject to framing rules.

## Public HTML links

The Files controls use three internal routes on the authenticated app. They
require the host owner and send `Cache-Control: private, no-store`. The two
mutations require the exact browser Origin, including the scheme. Behind a
trusted TLS proxy, preserve Host and forward the scheme.

- `GET /api/files/links?capability=1` returns `{ enabled }` without any links.
  An invalid configured origin adds `configurationError: "invalid_origin"`
  for the authenticated owner. With sharing configured under an unsupported
  authentication mode, the host operator sees `configurationError: "unsupported_auth"`
  if the host recognizes that operator as its owner. A temporary UI database reports
  `configurationError: "ephemeral_database"` because it loses snapshots
  on restart. An unconfigured host stays silent. Without
  the query it returns `{ enabled, links }` with each active snapshot's `id`, source
  `path`, public `url` and `createdAt` in epoch milliseconds. Links from a
  previous sharing origin have `inactive: true` in place of `url`. A copy
  with missing or invalidated parts has `unavailable: true` in place of
  `url`. A detected checksum mismatch also records `checksumFailedAt` in
  epoch milliseconds. The owner can revoke any of these to release storage.
  If the private app uses the share hostname, even on a different port,
  both reads report `enabled: false` and `configurationError: "same_hostname"`.
  The list returns only `id`, `path`, `createdAt` and `revokeOnly: true` for
  each copy. Existing links may still be public. The owner can revoke them
  but cannot publish or copy a URL on that hostname.
- `POST /api/files/links` accepts JSON `{ path, sha256 }` up to 16 KiB. The
  server checks the lowercase hex SHA-256 of the loaded file against the
  bytes it will publish. The preview path, extension and 25 MiB limit apply.
  Composer originals are excluded. Success returns 201 with the link record.
  A changed file returns 409. The limit of 100 links or 128 MiB of snapshots
  per brain returns 429. Revoke a link to free space.
- `DELETE /api/files/links/:id` returns 204 even if the link is already gone.
  The id cannot be used to view the public file.

The [separate public handler](integration-contract/package-api.md#asynchronous-ui-startup)
accepts unauthenticated GET and HEAD at `/s/<token>`. The token contains 32
random bytes encoded as base64url. The path never includes a file name.
A valid link serves the frozen HTML inline until revoked. The reader
checks the SHA-256 of each stored part before sending it. A failure during
a download stops the stream without sending the affected part. A confirmed
checksum mismatch makes the copy unavailable on subsequent requests. If
the database cannot record the failure, the running host keeps the link
hidden and retries the write until it succeeds or the owner revokes it.
The handler returns a common 404 for other methods, paths, hosts and unknown
or revoked links. It has no application routes or fallback.

The public response uses the [preview sandbox](#interactive-html-preview-additive-1084)
with `frame-ancestors 'none'`, `base-uri 'none'`, `X-Frame-Options: DENY`,
`Referrer-Policy: no-referrer`, `Cache-Control: private, no-store` and
`X-Robots-Tag: noindex, nofollow, noarchive`. Share only HTML intended for
recipients to read in full. Its scripts can navigate the tab, including to a
destination carrying the link, its contents or text entered into the page.
Anyone with the URL can forward it. Revocation stops future access and cannot
erase copies someone has already saved.

<a id="keep-in-brain-internal-0460-5704"></a>

## Keep in brain (internal, 0.46.0, #5704)

`POST /api/files/keep` is protected, internal UI transport for the file
viewer's Keep in brain action: its payload carries no independent-client
guarantee, but its authority, refusals and write path are pinned by
`packages/ui-server/tests/scratch-keep.test.ts`.

- Only the host's owner may call it (`requireHostOwner`, the public-link
  routes' rule); a delegated agent, a proxy user or no principal gets 403.
  The body is JSON `{ source, destination, replace? }` up to 8 KiB; an unknown
  field is 400 `invalid_request`. Responses send `Cache-Control: no-store`.
- `source` is a repo-relative path under `.brain/scratch/`, reached without
  following a link, of a regular file no larger than 25 MiB (26,214,400
  bytes). Anything else is refused: 400 `source_not_scratch`, 404
  `source_missing` (a pruned file), 422 `source_not_file` (a link, a folder,
  a FIFO or a device) or 413 `source_too_large` with `limit`.
- `destination` is a repo-relative brain path. It is refused with 422 when it
  leaves the brain (`destination_outside_brain`), is malformed
  (`destination_invalid`), lies under `.brain/`, `.brain-ui/`, `.brain-index/`,
  `.brain-cache/`, `workspaces/` or `context/hygiene/` (`destination_brain_internal`, the
  locations the media review's Keep a permanent copy also refuses), or under any `.git` folder at any depth (the brain's own or a nested checkout's, which the change journal does not record), a root
  `.env*` name, any `PROTECTED_TIER_A` or `PROTECTED_TIER_B` entry or the
  policy's `protect` entries (`destination_protected`, compared without
  case; the `protect` entries come from the policy reader turns are admitted
  with, so an invalid edit keeps the last valid policy's entries). A link anywhere on the path is `destination_symlink`; a file where a
  folder belongs is `destination_parent_not_folder`; a folder or other
  non-file at the destination is `destination_not_file`.
- An existing regular file at `destination` is 409 `destination_exists`
  unless `replace: true`, which the viewer sends only after the owner
  confirms; the existing file is never read to decide this. A file the change
  journal cannot retain before it is replaced (over its 64 MiB recovery copy
  bound, or kept only as facts) is 422 `destination_not_retainable` and is
  left as it is. A change under the write is 409 `destination_changed`.
- The write holds the writer gate exclusively, as the media review effects
  do, then the brain and git locks. It waits at most 15 seconds for the gate
  and is otherwise 503 `busy`. A user journal turn with the owner's principal
  covers the destination; a replaced file's pre-image is retained first, and
  a journal that cannot record it is 503 `journal_unavailable`. The copy is
  written beside the destination and linked into place (a rename when
  replacing), then observed and the turn finished. It is not committed by the
  route: it is a working-tree change like any other owner edit. The next
  `brain sync` commits a text file such as Markdown or HTML, and holds a media
  file (an image, a PDF) or one over the tracked-size limit for media review,
  as it does any new media file, until the owner tracks it there. A Markdown
  copy is indexed after the locks are released; the answer waits at most 20
  seconds for that index, which carries on if it takes longer.
- Success is 201 `{ path, bytes, sha256, replaced, journal, indexed }`, where
  `journal` is `recorded` or `incomplete` and `indexed` is a boolean for
  Markdown (`false` when the index failed or had not finished within the
  bound) and `null` otherwise. Every refusal is `{ error, message }` and
  writes nothing.

<a id="gmail-message-body-internal-0460-4207"></a>

## Gmail message body (internal, 0.46.0, #4207)

One internal route lets the chat's Gmail components show the whole text body
of a message a
[host Gmail tool](integration-contract/mcp.md#host-gmail-tools-additive-0460-4207)
read returned, beyond what the model's result held (at most 24,000 characters since #6012), without putting it in the
model's context. Its raw path and payload carry no compatibility guarantee;
its authority and disclosure rules are security properties pinned by
`packages/ui-server/tests/ws-google-details.test.ts` and
`packages/ui-server/tests/google-tools-host.test.ts`.

### `GET /api/sessions/:id/google/gmail/messages/:message/body`

**Authority.** The caller must be the chat's owner account, by the same rule
as the GitHub detail routes; anyone else gets 403 (`forbidden`, `not_owner`).
The route then reads the session's recorded history from its owning backend
and serves only a message id that a successful `brain_google_gmail_read`
result in it returned, in either view: a thread's messages, a message, or a
draft's message. Anything else, a retired chat included, is 404 (`not_found`,
`not_in_session`) and sends Google nothing; an id that is not a Gmail message
id is 400 (`invalid_input`, `message`). The read is decided again under the
brain's current policy, as a read of that message: the caller's principal is
the owner (else 403 `policy_denied`, `not_owner`), Google is enabled (else 503
`unavailable`), and the message's thread is checked against
`google.gmail.hidden_labels`, so a thread hidden since the turn read it
answers 404 `not_found` with no reason, as a missing one does. It is not
routed: the host sends Google only an id Google minted, and nothing returns to
a turn.

**Google's read approval (#5278).** Google asks before every message read.
The route raises no card. When Google asks, the chat's live session grant for
reading emails (`gmail.message.get`, made by "Allow for this session" on a
read card in that chat; [read grants](integration-contract/http.md#google-read-grants-additive-4207))
answers `ALLOW_ONCE`, exactly as it would a turn's read: the same checks
while the answer is prepared (the caller still owns the chat with a valid
login, the request is live, the grant's policy hash is that of the policy the
route decided with and still the host's current one, and the credential is
unchanged), one of the grant's 100 answers, and one session-only
`google_read_answered` record ([wire](integration-contract/wire.md#google-read-approvals-additive-4207))
whose `turnId` names this request, not a turn. Once the grant is reserved,
an End, withdrawal or void applies to the next read, not this one; and once
the answer is prepared it is sent, even if the login is revoked or the request
cancelled while the host fetches its access token, when the route answers 401
or nobody and the body reaches no one. While any label is hidden,
the read of the message's thread for its labels is a thread read Google asks
about too, and only the chat's grant for reading threads answers it. With no
grant that can answer, Google gets no answer, and the route refuses 403
`approval_denied` with reason `no_session_grant` and a message saying how to
make one; while any label is hidden it answers 404 `not_found` instead, as a
missing message does. When the chat's grants cannot be read, the host cannot
tell whether one would answer, so Google gets no answer and the route refuses
403 `approval_denied` with reason `approval`, never `no_session_grant` (or 404
`not_found` while any label is hidden, #5542). When Google asks nothing, the read runs as before.

`200` returns `GMAIL_MESSAGE_BODY_SCHEMA` `{ message_id, body_text,
body_length, body_truncated }` with `Cache-Control: private, no-store`, which
every answer of the route carries
([Google routes are private](integration-contract/http.md#google-routes-are-private-5604)): the text body
up to `GMAIL_DETAIL_LIMITS.bodyChars` (1,048,576 characters), marked
untrusted, or `null` when the message has none. Failures are `{ error: { code,
reason, message } }` (`GOOGLE_DETAIL_ERROR_RESPONSE_SCHEMA`) with the tools'
codes: 503 `unavailable` or `transport_incompatible`, 429 `rate_limited`, 403
`policy_denied`, `forbidden` or `approval_denied` (reason `no_session_grant`:
Google asked and the chat holds no grant that can answer; reason `approval`:
an answer the host could not stand behind, such as a credential that changed
while it was prepared or grants it could not read, or Google refusing after it: `createGoogleToolsHost`,
`packages/ui-server/src/google/host.ts`), 404 `not_found`, and 502
`upstream_error` or `too_large` (#6012: Gmail's MCP server answered over the
transport's response cap). A revoked or expired login gets the guard's 401.

**Display data only.** A response is never added to the session's provider
conversation, not journaled as turn input, and records no taint. A read the
host decides records one `google_call` audit event (`tool`
`gmail_message_body`, `actor` `user`), which is never safety evidence. Its
`approvals` entries record how each of Google's requests was answered:
`grant`, or `none` with the host's reason; never `card`.
Reading it changes nothing the next turn sends.

<a id="github-detail-pages-internal-0450-3796"></a>

## GitHub detail pages and avatars (internal, 0.45.0, #3796)

Two internal routes let the chat's GitHub components load what a
[host GitHub tool](integration-contract/mcp.md#host-github-tools-additive-0450-3797)
result left out, without putting it in the model's context. Their raw paths
and payloads carry no compatibility guarantee; their authority and disclosure
rules are security properties pinned by
`packages/ui-server/tests/github-details.test.ts` and
`packages/ui-server/tests/ws-github-details.test.ts`. The paired client is
`fetchGithubDetailPage` and `githubAvatarUrl` in `ui-react`
(`packages/ui-react/src/lib/github-details.ts`).

**Authority.** The caller must be the chat's owner account: any login of the
principal the chat's ownership records name, by the safety route's
same-account rule (#3952). A delegated agent, another account or a chat whose
ownership is unknown gets 403 (`forbidden`, `not_owner`). The route then reads
the session's recorded history from its owning backend and serves only an
object (`owner/repo#number`, compared without case) that a successful
`brain_github_*` result in it returned: an issue or pull request read, a search
item, or a write's created object. Anything else, a retired chat included, is
404 (`not_found`, `not_in_session`) and sends nothing to GitHub. It is not a
GitHub proxy: each part maps to one fixed path under `https://api.github.com`,
called with `BRAIN_UI_GITHUB_TOOLS_TOKEN` and never `GITHUB_TOKEN`.

**Display data only.** A response is never added to the session's provider
conversation, not journaled as turn input, and records no taint or other
governance event. Reading details changes nothing the next turn sends.

### `GET /api/sessions/:id/github/:owner/:repo/:number/:part?cursor=`

`part` is one of `comments`, `reviews`, `review-comments`, `commits`, `files`
or `checks`; anything else is 400 (`invalid_input`, `part`). Every part but
`comments` belongs to a pull request; asked of an issue it is 404
(`not_found`, `not_pull_request`). `cursor` is the previous page's
`next_cursor`, opaque; a cursor this host did not issue is 400
(`invalid_input`, `cursor`). `200` returns `GITHUB_DETAIL_PAGE_SCHEMA`
`{ kind: "detail_page", repository, number, part, items, total_count,
next_cursor, fetched_at }` with `Cache-Control: no-store`. A page holds at
most `GITHUB_DETAIL_PAGE_SIZE` (30) items, oldest first, in the tools'
contract types: `GithubComment`, `GithubReview`, `GithubReviewComment`,
`GithubCommit`, `GithubChangedFile` (a summary, never a diff or content) and
`GithubCheckRun` (check runs, then the head commit's statuses). Untrusted text
is marked as in the tools' payloads. Every `html_url` is taken from GitHub and
passes `githubDirectUrl` for its kind, the session's object and the item's own
id or sha, or is `null`; the route never builds one.

Failures are `{ error: { code, reason, message, reset_at } }`
(`GITHUB_DETAIL_ERROR_RESPONSE_SCHEMA`), with the tools' codes: 503
`unavailable` (`no_credential` or `credential_rejected`), 429 `rate_limited`
with `reset_at` and `Retry-After` when GitHub names the reset, 404 or 403
`not_found` / `forbidden` with reason `github` when GitHub no longer shows the
object to the credential, and 502 `upstream_error`. A revoked or expired
login gets the guard's 401.

### `GET /api/sessions/:id/github/avatars/:login?size=`

Serves the avatar of a login that appears in the session's GitHub results, or
in a detail page served for that session, so the browser never contacts
GitHub. The host fetches `https://avatars.githubusercontent.com/<login>` at the
smallest of 32, 64, 128 or 256 pixels covering `size`, with no credential or
cookie, following redirects only within that host. It accepts only PNG, JPEG,
GIF or WebP judged by the bytes, not the upstream content type, up to 512 KiB
and 1024 pixels a side, and answers them with their sniffed type,
`X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src
'none'; sandbox` and `Cache-Control: private, max-age=3600`. Images are kept
in a bounded in-memory cache (256 entries, 8 MiB, six hours) that evicts its
least recently used entry and never writes to disk, `brain.db` or the brain.
Every failure, including a login not in the session and a caller who does not
own it, is an empty 404, and the component shows initials.

## Untrusted file marks (internal, #2673)

The four `/api/files/untrusted` operations are protected, internal UI
transport: their payloads carry no independent-client guarantee, but their
authority and disclosure rules are security properties and are pinned by
`packages/ui-server/tests/untrusted-marks.test.ts`.

- A mark is a host record in the UI database keyed by the normalized
  brain-relative path, never a `brain.db` row or frontmatter key, so it
  survives a restart and `brain index --force`. A moved or deleted file keeps
  its old-path record; nothing follows a rename.
- `PUT` with JSON `{ path }` needs the read access `GET /api/files/content`
  already grants and a regular file at the path: a missing path or directory
  is 404 `not_found`, invalid path syntax 400 `invalid_path`. It answers
  `{ status: "marked" | "already_marked", mark }`. Marking grants nothing else.
- `DELETE ?path=` is the human owner's alone (an `owner` or `ambient`
  principal, the storage routes' rule); any other principal gets 403
  `owner_required`. It clears present and retained missing records and answers
  `{ status: "cleared" | "already_cleared" }`. It never removes a session's
  recorded taint.
- `GET ?path=` answers `{ path, marked: false, canClear }` or
  `{ path, marked: true, markedAt, missing, markedBy?, canClear }`. A reader
  asking about a path with no readable file gets 404 `not_found`, whether or
  not a record is retained there.
- `GET /list` answers `{ marks, canClear }`, missing records first and then
  newest first. The owner sees every record; any other principal sees only
  records whose file it can currently read. Only the owner's rows and details
  carry `markedBy: { label, you }`; other principals' responses omit the field.

## Selectable dictation providers

`GET /api/voice/providers` returns `VoiceProvidersResponse`: `providers[]`
contains `{ id, label, destination?, capabilities }`; `dictation` contains
`{ saved, savedUsable, host, effective, source, smart, revision }`. Ids absent
from selection are `null`, `savedUsable` is false when nothing is saved, and
`source` is `saved | host | only | none | unavailable`. Discovery is authenticated,
`no-store`, and never mints credentials or probes providers. Labels default to
ids; saved-audio support comes from the optional provider method.

The registered set is fixed at construction. The saved choice wins if registered;
if removed, it blocks dictation without fallback. With no saved choice, use the
host default, otherwise the sole registered provider, otherwise none. Multiple
providers without a default require a deliberate choice. `/voice/capabilities`
keeps its response shape and reports this effective provider.

`GET /api/voice/dictation/settings` returns `DictationSettings`
`{ defaultProvider: string | null, smart: boolean, revision: string }` and a quoted
revision `ETag`. Defaults are `{ defaultProvider: null, smart: true, revision: "0" }`.
Corrupt/invalid operational KV `voice.dictation` rows use those defaults; storage
uses a numeric revision. `PUT` accepts `{ defaultProvider, smart? }` (`smart`
defaults true); `null` clears the saved choice. Send `If-Match: "<revision>"`
(the unquoted revision is also accepted). Only human `owner`/`ambient` principals
may write; others receive 403 `{ error: "owner_required" }`. Unknown providers
return 400 `speech_provider_unknown`, invalid bodies 400 `dictation_settings_invalid`,
missing If-Match 428 `dictation_settings_stale`, and stale writes 409
`dictation_settings_stale` with `current`. A successful write returns 200 with the
new settings/revision and ETag. Reads and writes are `no-store`; neither mints a
session, changes a running take, nor touches conversation settings or history.

`POST /api/voice/session` resolves a supplied `providerId` exactly, before minting,
regardless of current defaults. It snapshots identity/capabilities for the response.
`smart` overrides the saved mode for this request; only a provider declaring
`smartTranscription` receives `mode: "smart" | "verbatim"`. Omitted mode uses the
saved switch (initially true). A failed exact mint returns generic 500
`{ error: "Voice session failed" }` without provider diagnostics or credentials.
Bodyless legacy requests retain their previous response/error shape.

## Live-conversation service default

`/api/settings/voice` (below, under personas) also carries the saved brain-wide
default live-conversation service (#3616) as top-level
`{ defaultProvider: string | null, revision: number }` (`VoiceLiveSettings`),
beside `persona` with its own revision. Nothing saved reads as
`{ defaultProvider: null, revision: 0 }`; a corrupt or unknown
`voice.live.defaultProvider` row in the ui-server settings store reads the same.
A saved id the host no longer registers stays saved until changed here.

`PUT` saves it from `{ defaultProvider: string | null, revision: number }`,
where `revision` is the one last read and `null` clears the default; send it
alone, or beside `persona` (the live default is then saved first). The route
has its own owner-only write guard, checked before the body is read: only the
brain owner's human session (password or passkey) or the ambient human
principal passes, and any other principal gets 403 with an empty body. A
malformed pair is 400 `{ error: "LIVE_SETTINGS_INVALID" }`; an id that is not
registered is 400 `{ error: "LIVE_PROVIDER_UNKNOWN" }`; a stale revision is 409
`{ error: "LIVE_SETTINGS_CHANGED", message, current }`. A successful write
returns 200 with the whole settings body and sends `live_settings` on every open
WebSocket connection ([wire](integration-contract/wire.md#live-service-selection-additive-3616)).

Neither read nor write reports a credential, key presence or endpoint, opens a
provider, captures audio or reads chat history. A save takes effect at the next
explicit Start and never retargets a running conversation. The ordinary model
default (`/api/models/default`) and the dictation choice
(`/api/voice/dictation/settings`) are separate settings with their own routes
and revisions.

## Live-conversation personas

Personas are Markdown files at `_voice/personas/<id>.md` in the brain, where
`id` matches `[a-z0-9-]{1,48}` and never changes:

```md
---
schema: 1
name: "Ithaca steward"
voices:
  gemini-live: "Kore"
  gpt-live: "marin"
---
Calm, brief, plain words. Speak like a ship's steward reporting to Odysseus.
```

`name` is 1–40 characters after trimming, without control characters. `voices`
maps a live service id to that service's voice id; a missing key means the
service default, and keys for services this host does not register are kept.
The body is the instructions: plain text, line endings normalized to LF and
trimmed, at most 6,000 UTF-8 bytes. A file over that, with unreadable front
matter or with `schema` other than 1 is listed with `invalid` and cannot be
selected; so are usable files beyond the 20th by name. Standard is built in,
read-only and has no file. Core excludes `_voice` from the content index, so
persona text never reaches search or agent context.

Every route is `no-store` and needs a human session of the brain (owner or
ambient); others receive `403` with an empty body.

- `GET /api/voice/personas` returns `{ personas: LivePersonaSummary[] }`:
  Standard first, then by name. Summaries carry `id`, `name`, `voices`,
  `instructionBytes`, `revision` (sha-256 hex of the file), and `builtIn` or
  `invalid` when they apply, never the instructions.
- `GET /api/voice/personas/:id` returns `LivePersona` (the summary plus
  `instructions`) or 404 `PERSONA_NOT_FOUND`.
- `POST /api/voice/personas` takes `{ id?, name, voices, instructions }`. Without
  `id` one is derived from `name`. It returns 201 with the persona, 400
  `PERSONA_INVALID` with a `reason`, 409 `PERSONA_EXISTS` or 409 `PERSONA_LIMIT`.
  A new persona is not selected.
- `PUT /api/voice/personas/:id` takes `{ baseRevision, name, voices,
  instructions }` and replaces the file atomically. A revision mismatch returns
  409 `{ error: "PERSONA_CHANGED", current }`; Standard returns 409
  `PERSONA_READ_ONLY`.
- `DELETE /api/voice/personas/:id?baseRevision=<revision>` returns 204. When the
  persona is selected, the selection is saved as Standard first and the file is
  deleted only after that write succeeds.
- `GET /api/settings/voice` returns `{ defaultProvider, revision, persona: { value, revision },
  livePersona: LivePersonaStatus }` (the first pair is the
  [live-service default](#live-conversation-service-default)). `PUT` takes `{ persona: { value, revision } }`;
  a missing or invalid persona returns 400, a stale revision 409
  `{ error: "LIVE_PERSONA_CHANGED", persona, livePersona }`. The selection is the
  `voice.live.persona` server setting with its own revision; a corrupt row reads
  as Standard at revision 0.

Writes go through the brain's files with an atomic replace, inside a
directory chain opened without following links; storage that is unavailable or
redirected returns 503 `PERSONA_STORAGE`. An edit made directly to a file is
equally valid and applies from the next Start. Nothing here opens a provider,
the microphone or a running conversation, which keeps the persona frozen at its
Start ([wire](integration-contract/wire.md#live-conversation-personas-additive-0450-3617)).

## Saved-audio transcription

The protected `GET /api/voice/capabilities` returns `VoiceCapabilitiesResponse`
(`{ providerId, capabilities }`) with `savedAudio` derived from the optional
provider method. It calls neither a provider nor `createSession`. Unavailable
selection gives the existing 500 `{ error }` response. Responses are `no-store`.

`GET`, `PUT` and `DELETE /api/voice/recordings/:recordingId/transcription`
require a recording UUID and a currently usable account principal. Owner
logins and admitted ambient accounts are allowed; agents/system principals
receive 403 `owner_required`. A different proxy account receives 404
`transcription_not_found` for a known id on every method; unauthenticated
requests receive 401. Authority is rechecked after the body and after provider
completion. The account identity is the same host/root key as `/api/vpn-check`,
never a browser-supplied key or the transient login id.

`GET` returns 200 `RecordingTranscription`, or 404 when no receipt exists.
`PUT` takes raw audio with `Content-Type` (`audio/webm`, `audio/ogg`, `audio/mp4`,
optionally `codecs=opus`) and lowercase 64-digit `Content-SHA256`. The server
computes SHA-256 itself. Empty bytes or an invalid/mismatching hash produce 400;
unsupported media gives 415. A streamed or declared body above **10,041,155
bytes** gives 413 even without an honest Content-Length. This is a ten-minute
byte budget, not a duration proof. The cap is `ceil(52783 / 3.154 * 600)`:
the highest byte rate from six additional V1 `track-ended` runs (three each,
Chromium 153/Firefox 155, pinned Playwright 1.63.0, 2026-10-08). Firefox's
highest run had 52,783 bytes over 3,154 decoded milliseconds. Other browser
boundaries remain unmeasured; this receipt is not physical-device coverage.

The [saved-audio integration contract](integration-contract/package-api.md#saved-audio-transcription-additive-1021)
specifies the receipt fields, errors, retry decision and permanent retention.
`PUT` responds 200 with the stored receipt, including provider failures; a
failed plain replay gives 409. `?retry=<failed attemptId>` is the only retry
request, with at most three user retries and no automatic provider calls.
`Speech-Provider: <id>` binds upload admission to exactly the disclosed provider,
before reading the audio and before claiming a receipt. An unknown id returns
409 `speech_provider_unavailable`; a streaming-only provider returns 501
`saved_audio_unsupported`. Neither claims or dispatches. Without this header,
legacy uploads resolve the effective provider at request admission. A retry
naming a different provider returns 409 `transcription_provider_mismatch` with
its original receipt and never dispatches. Plain repeats, tombstones, unknown
outcomes and the retry ceiling retain their existing semantics.
`DELETE ?disposition=accepted|discarded` returns 200 with a `consumed` receipt;
an invalid disposition gives 400. It removes text, retains the immutable id
and hash, and inserts a hashless tombstone if no upload has claimed yet.

## Human-started hygiene review (additive, #1027)

`GET /api/hygiene/review` reads durable review state and its pending Action.
`POST /api/hygiene/review` accepts `{ operation: "start" | "pause" | "resume" | "refresh" }`.
Refresh reads the current canonical finding through read-only targeted CLI selection.
A new fingerprint atomically replaces the card and retains a `superseded` receipt
on the terminal old card. Position/counters and Markdown remain unchanged; old
preview/confirmation requests refuse. Missing/changed findings remain pending
with stale evidence, and unavailable checks remain refused. An unchanged fingerprint
returns the same card. Refresh preserves Pause and cannot re-admit a cap-retired card;
use Resume. Full [refresh semantics](integration-contract/package-api.md#human-started-hygiene-review-additive-1027)
bind independent clients.

`GET /api/hygiene/review` and the `POST` command response add
`privateDetailAccess: { itemId }` only when this caller may read the pending
card's private managed-worktree details. `GET /api/hygiene/review/details/:itemId`
returns those recorded facts to the owner principal and 403 to every other
principal; it is `no-store`, reads only recorded facts and changes nothing. See
[the owner-only details](integration-contract/package-api.md#owner-only-private-worktree-details-additive-0440-2734).

`POST /api/hygiene/review/preview` accepts a stored `itemId`, `optionId`,
`expectedVersion`, bounded handler `input` and an optional `requestId`, which
the response echoes. A media preview runs one scan per server: the same
principal's newer preview aborts the older one, and another principal's gets
the `preview-busy` refusal in a 200 body. Owner/ambient operation authority
is rechecked against the durable principal. These routes run only deterministic
CLI operations; confirmation uses the existing `inbox_resolve` WebSocket path.
See [the wire shapes and error codes](integration-contract/package-api.md#human-started-hygiene-review-additive-1027).

## Local roadblock report (internal, #1672)

**GET /api/governance/roadblocks** is authenticated, read-only and `no-store`.
It counts only the episodes the caller's own `query_activity` counts (#5946): an
episode is its turn's run's, and reaches that run's account; one no turn names,
or whose turn no record places, is host material, for the host's owner only.
Its optional `hoursBack`, `limit` and `remedy` parameters and JSON result match the
[`query_activity` roadblocks scope](integration-contract/mcp.md#chat-ui-in-process-tools-mcp__brain-ui__).
The endpoint rejects duplicate, empty, fractional or out-of-range parameters
with 400, refuses unauthenticated requests with 401, and returns a named 500
error if storage cannot be read. Its window includes events whose recorded
`at` is between now minus `hoursBack` and now, both endpoints inclusive;
future events are excluded. Each ranking is limited after aggregating the
whole window. Malformed or unsupported-version episodes are counted as
unavailable rather than exposed or silently counted as known waste.

This is a host-local aggregate over the durable governance store; neither
workers nor the brain CLI open that store. Detail pruning does not remove
session-retained roadblocks. Session deletion and unbound-event retention
still apply. It returns normalized signatures, counts and example turn ids,
without raw failure inputs or resolving-path payloads, and sends no external
telemetry. Use `hoursBack=168` for a week of retained turns.

## Governance events (additive, #1651)

**GET /api/governance/events** is protected and read-only. It returns the
machine-readable records the host keeps of every sandbox or governance
intervention in a turn: promotions, policy blocks and confirmations, read-only
refusals, provider-mask refusals, quarantines, budget and scope limits, egress denials, `strict`
fallbacks, revert conflicts, outward actions, taint, unavailable providers,
worker resource limits and
classified roadblocks ([decision](decisions/governed-writable-workers.md#roadblocks-and-governance-events-tracked-not-noise)).
Nothing renders them to the user. They live in the server's own database, never
in `brain.db` or the brain, and are kept with the session's catalog row rather
than with the pruned Activity span detail: pruning span detail leaves them, and
deleting a session deletes them. An event whose turn never named a session (a
new conversation refused before it started, a crash before `session_info`) has
`sessionId: null` and is kept for 90 days, except `taint` and
`taint_exposure`: unresolved safety evidence has no time-based eviction. The
newest `google_availability` event is also kept past those 90 days, as the
baseline the host compares its next Google availability change with (#5612
item 67); an older one ages out as before, and one past the 90 days goes in
the same insert as the newer event that replaces it (#5612 item 73). A
content-free once-only turn/session binding survives catalog removal and
refuses contradictory binding or late writes under a retired session identity.
Explicit chat retirement retains governance under its existing independent
audit owner; it does not claim those audit records were erased.

Query parameters, each optional and combined with AND: `session` (one session
id), `turn` (one turn id), `kind` (repeatable or comma-separated kinds from the
table below; an unknown kind is 400), `after` (an event id; only later events
are returned) and `limit` (1–500, default 100). The answer is 200
`{ events, nextAfter }`, ordered by `id`, with `Cache-Control: no-store`.
`nextAfter` is the last event's `id` when the page is full, so more may follow,
and `null` otherwise. A malformed parameter is 400 `{ error }`; a storage
failure is 500 `{ error }`.

Each caller reads only its account's events (additive, #5946): an event of a
chat reaches the principals that may act on that chat (`mayActOnSession`, the
rule every session route asks), and an event with `sessionId: null` is host
material, for the host's owner only. Both are chosen before `limit`, so a full
page holds `limit` events the caller may read and `nextAfter` pages over those
alone. `session` naming another account's chat answers exactly as an unknown
id: 200 `{ events: [], nextAfter: null }`
([contract](integration-contract/http.md#governance-reads-and-a-turns-apify-spend-answer-only-the-callers-account-additive-5946)).

Each event is `{ id, sessionId, turnId, at, kind, schemaVersion, actor, model,
profile, payload }`:

- `id` is a positive integer, increasing in write order.
- `sessionId` and `turnId` name the session and turn the event belongs to, or
  are `null`. An event written before its session had a catalog row gains the
  `sessionId` when the turn's `session_info` arrives. For `revert_conflict`,
  `turnId` is the reverted turn.
- `at` is epoch milliseconds.
- `actor` is who caused it: `interactive`, `voice` or `autonomous` for a turn
  of that posture; `user` for a person acting outside a turn, such as a revert;
  `server` for the server acting on its own, such as boot reconciliation; and
  `external` for a change made outside any turn or server path.
- `model` is the turn's model id and `profile` its worker profile
  (`governed`, `strict` or `restricted`); either is `null` when it does not
  apply.
- `payload` is an object whose fields depend on `kind` and `schemaVersion`.

The server validates every payload against its kind's schema when it is
written, so a stored record always matched its version. A payload change that
is not purely additive bumps the kind's `schemaVersion`; stored events keep the
version they were written with and are returned as stored. Clients must ignore
unknown kinds and unknown payload fields, and should read a payload only for a
`schemaVersion` they know. Until a release emits a kind, its version 1 payload
may still change.

Collection metadata on new tool/proxy taint rows is a strict optional object:
`{ id, epochId, operationId, signalId, exposureId, detector, exposure, provenance, admission? }`.
IDs are host-minted opaque ASCII `[A-Za-z0-9_-]`, 1–128 bytes;
`operationId` may be null. The detector names follow the version 1 inventory in
[the reviewed plan](https://github.com/schlessera/brain-kit/blob/801259f5d90fe8f2a13ca81484e013240da05639/docs/plans/reviewable-session-safety.md#detector-contract-and-coverage).
`exposure` is `open`, `finalized` or `interrupted_unknown`. Verified proxy
provenance is `{kind: web_origin, origin: {scheme, host, port}, verifiedBy:
host_transport}` or `{kind: tunnel_authority, authority: {host, port}, verifiedBy:
host_proxy}`; unverified tool/repository provenance is `null`. Admission records
`{trusted: false, policyHash: <SHA-256>|null, trustRevision: "0"}`. Source trust
is disabled. A separate terminal event records host-proven delivery completion;
a display frame or opaque tunnel close cannot establish it.

The host's durable projection includes all unresolved identities and explicit
coverage/failure facts, independently of this paginated governance history.
Legacy/no-row and unsupported histories are restricted. Collector metadata alone
never proves complete coverage: a new host-bound session needs every mandatory
versioned acknowledgement. Old rows remain readable as stored. No safety query,
review/clearing endpoint or mutation capability is enabled by these additions.
Provider dispatch refuses unsettled or failed input recording at the host relay,
including when a runtime continues after a hook failure.

### Governance event kinds

Counts and byte sizes are non-negative integers. Amounts are non-negative
finite numbers. A policy `rule` is `{ list, index, pattern, reason? }`: the
policy list that matched, the entry's position in it, its pattern and its
reason. `policyHash` is the governing policy's hash, or `null` under the
built-in defaults. `source` on a limit is `policy` or `default`. Tool inputs
are capped at 8192 characters, and `inputTruncated` says whether the recorded
`input` was cut. Before an `input` is stored, anything in it shaped like a
credential is replaced with `[redacted]`. Like session history, events can be
read by any authenticated principal.

| Kind | Version | Fields | Meaning |
| --- | --- | --- | --- |
| `safety_admission_expired` | 1 | `toolUseId`, `evidenceRevision`, `trustRevision`, `authorityEpoch`, `reason`, `safetyCause` | A waiting or claimed safety-bound approval was withdrawn before dispatch. The server commits this terminal fact before settling the backend wait or publishing the coordinator's `expired` result. Revisions describe the card's original root host snapshot (never the causal view's local revision); `reason` is `safety_changed`, `turn_ended`, `grant_storage_failed` or `operation_cancelled` (the underlying network connection closed before the user answered, #4966). A `safety_changed` withdrawal adds the optional `safetyCause` (`recording_pending`, `recording_unavailable`, `authority_changed`, `call_invalid` or `evidence_changed`) when its reason is a safety admission refusal text (additive in 0.46.0, #5711). Storage failure stops the turn with an explicit failed terminal outcome, without claiming durable withdrawal. This grants no replay and changes no historical approval. |
| `egress_connection` | 1 | `connectionId` (optional), `dispatched` (optional), `failureReason` (optional), `recipientAdmission` (optional), `recipientApproved` (optional), `approvalScope` (optional, #3595), `standingRecipient` (optional), `trustedSource` (optional), `host`, `port`, `method`, `path` (optional), `bytes`, `accounting`, `durationMs`, optional inference clocks (`admitMs`, `bodyMs`, `credentialMs`, `dispatchMs`, `headersMs`, `firstChunkMs`, `loopLagMaxMs`), optional provider usage (`inputTokens`, `cacheReadTokens`, `cacheCreationTokens`), `outcome`, `inference` (optional), `provider` (optional, #3246), `managedReference` (optional, #3613), `reason` (optional) | A completed, denied, failed or cancelled proxy connection. HTTP has a path and conservative wire accounting; opaque CONNECT has no path or plaintext claim. Only the concrete inference relay sets `inference: true`, only a validated provider-relay operation sets `provider: true`, and only the fixed host GitHub acquisition wire sets `managedReference: true`. Optional `approvalScope` (`once`, `origin`, `session` or `legacy`) records which tainted-destination approval scope admitted the connection; a connection admitted with `once`, `origin` or `session` does not pollute `contactedHosts`. Each operation supplies its own exclusive tag. These host records grant no contacted-host authority to a tainted session's worker traffic. Managed acquisition retains ordinary recipient restrictions and claims no model-content delivery or repository trust. Headers, query strings and content are absent. |
| `network_grant` | 1 | `grantId`, `scope`, `origin` (optional), `transport` (optional), `scheme` (optional), `host` (optional), `port` (optional), `grantedClasses`, `historyGeneration`, `toolUseId`, `principalId` | A host-owned standing `origin` or `session` network grant created by approving a tainted-destination `Network` card while safety coverage is complete (#3595). Active for the chat's current `historyGeneration` while safety coverage remains complete (`coverage.state === "complete"`), unresolved taint classes remain a subset of `grantedClasses` and no `network_grant_revoked` event exists for `grantId`. Never overrides `network.deny`, voice restrictions or managed GitHub acquisition isolation. |
| `network_grant_revoked` | 1 | `grantId`, `principalId` | Explicit owner revocation of a session's standing network grant via `DELETE /api/sessions/:id/network-grants/:grantId` (#3595). Affects later connections only. |
| `steering_change` | 1 | `path`, `sequence`, `beforeHash`, `afterHash`, `taintSourceEventId`, `overlappingTurnIds`, `tainted` (optional) | One observed steering change, attributed to its turn. Hashes identify retained regular-file versions or are `null`; the source is the current unresolved taint event or `null`. New observations may carry `tainted: true` for effective restriction, including unknown coverage without an attributable source. Historical rows retain their original attribution. Shared windows remain shared, not exclusive writer claims. As served (additive, #5948), `overlappingTurnIds` names only the caller's account's turns, by the account rule over each turn's chat, and an optional served-only `otherAccountOverlaps` counts the others, absent when there are none; the stored event is unchanged. |
| `policy_change` | 1 | `requestId`, `baseHash`, `proposedHash`, `sections`, `outcome` | Explicit user-approved policy publication. Actor is `user`; outcome is `updated`; hashes identify the exact reviewed and written bytes. |
| `scratch_overage` | 1 | `bytes`, `pinnedFiles`, `pinnedBytes`, `overageBytes` | Scratch remains above its cap after a prune that preserved retained links. Counts are remaining bytes and pinned files/bytes; `overageBytes` is the excess. A background pass has actor `server` and no session or turn; unbound retention applies. |
| `promotion` | 1 | `source`, `destination`, `bytes`, `originalLink`, `rewrittenLink` | A linked turn-temp file was copied into `.brain/scratch/turns/<turnId>/` and its link rewritten. `destination` is brain-relative. |
| `promotion_refused` | 1 | `source`, `originalLink`, `reason`, `bytes`, `limitBytes` | A linked turn-temp file was not copied and its link was left unchanged. `reason` is `file_too_large`, `turn_too_large`, `not_regular_file`, `symlink`, `multiple_links`, `missing`, `io_error`, `scratch_unavailable` (`.brain/scratch/` was not usable for the turn) or, additive (#6062), `google_note_rule` (the Gmail note rule refused the file's bytes in the brain, or could not check them); `bytes` and `limitBytes` may be `null`. |
| `turn_temp_purge` | 1 | `truncated`, `all`, `force`, `paths`, `removedEntries`, `freedBytes`, `skippedLinked`, `skippedOther`, `usedBytes`, `limitBytes` | The agent purged its turn temp with the `turn_temp` tool (#1703). `truncated` states whether the bounded walk stopped early, leaving paths for another call. `all` is a purge of everything rather than of the named `paths` (the first 50, as the agent wrote them; empty with `all`); `force` removed named files the answer links. `skippedLinked` names the linked files kept for promotion (the first 50), `skippedOther` counts paths not removed for another reason (outside turn temp, missing, unreadable), and `usedBytes` and `limitBytes` are the turn temp's use and allowance after the purge. |
| `policy_block` | 1 | `tool`, `input`, `inputTruncated`, `rule`, `policyHash` | A tool call refused by a `commands.deny` rule. |
| `policy_confirm` | 2 | `tool`, `input`, `inputTruncated`, `rule`, `decision`, `policyHash` | A tool call that matched a `commands.confirm` rule. `decision` is `approved`, `declined`, `timed_out`, `cancelled` or, from version 2, `host_stopped` (the host itself stopped the turn while it waited; #4565). Version 1 rows never carry `host_stopped`. |
| `read_only_refusal` | 1 | `path`, `protection`, `code`, `tool`, `alternative` | A write refused because the path is protected or the profile is read-only. `protection` is `tier_a`, `tier_b`, `policy_protect`, `strict_profile` or `restricted_profile`; `code` is `EROFS`, `EACCES`, `EBUSY` or `null`; `alternative` is the allowed route the refusal named. |
| `provider_mask_refusal` | 1 | `tool`, `path`, `rule`, `policyHash` | A host bridge tool refused a path that the turn's provider folder masks hide: a document read (`brain_read_base`), an application or share completion, an image mask, an inbox addition or a policy proposal. `tool` is the tool as the agent called it, `path` the brain-relative path it named, and `rule` the `providers` entry whose selector maps onto the masked folder (`list` is `providers`; `pattern` is the folder path selector, or `type <name>` for a type translated onto the folder). One event per refused call; nothing was read or written ([decision](decisions/governed-writable-workers.md#data-to-provider-routing-g2)). |
| `quarantine` | 1 | `path`, `tier`, `entry`, `bytes`, `trigger`, `objectId` | A protected file that appeared during a turn was moved into the journal quarantine. `tier` is `A` or `B`; `entry` is `file`, `directory`, `symlink` or `other`; `trigger` is `turn_end` or `boot_recovery`; `objectId` names the quarantined copy. |
| `quarantine_reconciliation` | 1 | `trigger`, `reconciledTurnIds`, `quarantined`, `masked` | One reconciliation pass. `trigger` is `boot_recovery` or `launch`; `masked` lists the paths a launching worker saw masked. |
| `budget_warning` | 1 | `scope`, `unit`, `limit`, `observed`, `source` | A warn limit was crossed. `scope` is `turn`, `session` or `day`; `unit` is `usd` or `tokens`. |
| `state_room_warning` | 1 | `usedBytes`, `allowanceBytes`, `observedAt` | A resumed conversation's measured state reached its existing 75% warning threshold. The numbers and Unix-millisecond timestamp are the same observation sent with its result and history. One quiet event per session, backend and allowance; it does not change admission or start a continuation. |
| `budget_block` | 1 | `scope`, `unit`, `limit`, `observed`, `source`, `stage` | A block limit was reached. `stage` is `admission`, `mid_turn` or `sdk_backstop`. |
| `scope_cap` | 1 | `cap`, `limit`, `observed`, `overshoot`, `frozen`, `outcome`, `source`, `measurement` (optional), `result` (optional) | A per-turn cap was reached. `cap` is `files_changed`, `minutes`, `tool_calls`, `free_space_floor` or `turn_bytes`; `overshoot` is how far past the cap the turn went, in the cap's unit; `outcome` is `paused`, `continued`, `stopped`, `voice_stopped` or `turn_ended`. `paused` records the confirmed freeze before the user decides; retained turn scope receipts record its eventual decision or interruption. A free-space overshoot is the measured deficit below its floor. Optional `result: "index_capacity"` identifies the independent host-default index ceiling, with `source: "default"`; the existing `cap` enum stays unchanged. Optional `measurement: "unknown"` identifies an unreadable index size; `observed` and `overshoot` are then zero compatibility placeholders, not measurements. |
| `egress_denial` | 1 | `host`, `port`, `method`, `reason`, `taintReason` (optional), `bytes` | The egress proxy refused a connection. `method` is set for plain HTTP; `reason` is `denied_host`, `not_allowlisted`, `byte_cap` or `taint_allowlist`; `taint_allowlist` includes a tainted destination the user declined (#3430). Additively since #5709, optional `taintReason` names the proxy's taint refusal reason (`taint_not_allowed`, `taint_not_approved`, `network_approval_expired` or `network_approval_unconfirmed`) when `reason` is `taint_allowlist`, and is omitted for non-taint refusals and historical rows. |
| `strict_fallback` | 1 | `path`, `reason` | A turn ran under `strict` instead of `governed` because a protected path is a `symlink`, a `hardlink` or a `mount_point`. |
| `revert_conflict` | 1 | `conflicts`, `restored` | A revert skipped paths that changed after the reverted turn. Each conflict is `{ path, state }`, with `state` one of `changed`, `deleted`, `created` or `type_changed`; `restored` counts the paths it did restore. |
| `outward_action` | 1 | `tool`, `input`, `inputTruncated`, `action`, `target`, `historyRewrite`, `tainted`, `decision`, `rule`, `google` (optional) | An action outside the brain in the user's name, allowed or not. `action` is `git_push`, `gh_write`, `mcp_tool`, `http_write`, `outward_host_connect`, `google_write` (irreversible Google admission, requiring strict `google: { callId, operation, effect: "irreversible" }`, per-use decision, null rule and false historyRewrite/inputTruncated) or `compute_run` (a hosted external compute job start, #3108, its `target` the instance id); `decision` is `policy_allowed`, `approved`, `declined` or `refused`; `rule` is the matching `outward.allow` rule or `null`. Since #5793 the owner's [Google disconnect](integration-contract/http.md#google-disconnect) deletes every `google_write` row of a chat the owner does not keep; a kept chat's, and every other action's, stay. |
| `google_reversible_action` | 1 | `callId`, `tool`, `operation`, `effect`, `target`, `tainted`, `decision`, `admission`, `inverseId` | Reversible Google admission, never completion: effect is reversible; decision is allowed, approved, declined or refused. Allowed requires policy, remembered_approval or session_allowance admission; every other decision has null admission. Allowed/approved requires an inverseId; declined/refused requires null. Metadata only; snapshots live in session-owned storage. Refusals count as roadblocks; these receipts never change safety. Since #5793 the owner's [Google disconnect](integration-contract/http.md#google-disconnect) deletes them with every chat the owner does not keep. |
| `taint` | 1 | `source`, `tool`, `detail`, `occurrence` (optional) | Each independent observed untrusted-input signal, including later signals while already restricted. A host identity deduplicates only exact delivery retries; changed-body reuse refuses. `legacy_unknown` denotes unknown search-result provenance. `source` is `web_fetch`, `web_search`, `staged_share`, `chat_attachment`, `workspace_read`, `mcp_document`, `user_marked`, `egress_connection`, `fetching_command`, `unclassified_command`, additively since #3162 `apify_result` (Apify catalog text or Actor results returned to a turn; `tool` names the `brain_apify_*` operation), additively since #3797 `github_result` (issue, pull request or search text a host GitHub tool returned; `tool` names the `brain_github_*` tool), additively since #4207 `google_result` (a host Gmail or, since #4222, Calendar tool returned a `content` view. `tool` names the `brain_google_gmail_*` tool or `brain_google_calendar_read`. `detail` gives the operation and, for Gmail reads, the target, such as `gmail.thread.get thread`. A `structured` result records nothing), or `compute_output` (a collected external compute job's output, #3108). Additively since #3685, Pi's host-owned `get_search_content` records `web_fetch` and `source_check` records `web_search`. |
| `taint_exposure` | 1 | `occurrenceId`, `state` | A separate terminal observation for an open occurrence: `finalized` only after a completed bounded HTTP response, otherwise `interrupted_unknown`. Opaque CONNECT closure never establishes source finalization. This observation authorizes no safe verdict. |
| `google_call` | 1 | `callId` (optional), `tool`, `operation`, `view`, `outcome`, `corrects` (optional), `code`, `reason`, `approvals` (optional), `effect` (optional), `target` (optional), `decision` (optional), `admission` (optional), `decisionEventId` (optional), `standingFailures` (optional), `confirmations` (optional), `omitted` (optional), `cause` (optional) | Additively since #4213, optional `confirmations` records Google's confirmations of the call's writes (#4211 scope 6), metadata only, at most 51 (26 before #6003: two per message of a trash's undo's 25, and one asked again): `tool` (the MCP write tool), `choices` (the machine choices Google offered, at most 16; none for an unreadable request), `answeredBy` (`card` once the host sent `ALLOW_ONCE` for the call's own approved, unedited card; `undo`, additively since #4217, once it sent `ALLOW_ONCE` for the owner's undo's own request; either, since #5599, also for one chosen and never sent, with `withheld: true`; `none` otherwise), `choice` (`ALLOW_ONCE` or null) and `reason` (null, or why no answer went: `card_less`, `declined`, `edited`, `allow_once_not_offered`, the live re-check's refusal reason, the failure that kept an allowed answer from being sent such as `cancelled` or the credential's reason, or the transport's own `confirmation_unreadable` and `confirmation_repeated`); additively since #5599, an `ALLOW_ONCE` chosen and never sent (refused as it was about to leave, or failed before it) follows [the rule for an answer that never left](integration-contract/mcp.md#host-gmail-tools-additive-0460-4207): optional `withheld: true`, the `answeredBy` that chose it (`card` or `undo`), `choice` null and that reason, where a line recorded before has `none`. Google's message, question and choice labels are never kept. An unreadable Calendar write confirmation can add `validation` (#6339), a fixed [validation category](integration-contract/mcp.md#calendar-changes-additive-0460-4226). Older records have no category. Additively since #4212, bounded fixed-message standing-store diagnostics report a card fallback or an unkept standing choice; sensitive detail remains in host logs. Additively since #4211, optional correlation and decision metadata links a call to its decision receipt; absent legacy fields remain unknown. A Gmail write's line carries that metadata as its decision receipt records it (#5604): `effect`, `decision`, `admission`, `decisionEventId` and `target`, which is the draft's id for a prepared draft update or send, null for a prepared draft create or reply, and the operation otherwise (`gmail.modify`, `gmail.trash`, or a draft save refused before its preparation). That draft id is the only Google id the event carries; its read diagnostics (`approvals`, `confirmations`, `omitted`) carry none. Additively since #4207: one host Google call and how it ended, recorded after it answered, for every call the host decides: a model's `brain_google_gmail_*` call (`actor` `interactive` or `voice`) or the owner's [Gmail message body](#gmail-message-body-internal-0460-4207) read (`tool` `gmail_message_body`, `actor` `user`, no turn). Additively since #4217, the owner's [Gmail undo](#gmail-undo-internal-4217) records one per request (`tool` `gmail_undo`, `actor` `user`, no turn): `operation` is the undone write's, `effect` `reversible` (a direct Undo request for Calendar is refused with `effect` `irreversible`, #4226), `callId` the undo's own, `target` the undone write's `callId`, and `confirmations` keeps any confirmation Google asked for the undo's write: `answeredBy` `undo` (additively since #4217) once the host sent `ALLOW_ONCE` for the undo's own request, otherwise `none` with `reason` `not_undo_request` (not the request in flight with its own tool and arguments, or one already confirmed), `allow_once_not_offered`, or the live re-check's refusal reason at the decision; one chosen and never sent is `undo` with `withheld: true` since #5599, under the same rule. Its `approvals` keep the reads Google asked about during the undo: `answeredBy` `undo` (additively since #4217) for a precondition read of the undo's own target, or, since #5599, a draft update's undo's read-back of its own draft, answered `ALLOW_ONCE` once each and recorded as sent only once that answer was sent; a declined one `none` with `reason` `not_undo_target`, `undo_reads_closed` (asked while none of the undo's reads is approvable), `allow_once_not_offered` or the live re-check's refusal reason at the decision. An `ALLOW_ONCE` chosen and never sent (refused as it was about to leave, or failed before it, such as `cancelled` or the credential's reason) follows [the rule for an answer that never left](integration-contract/mcp.md#host-gmail-tools-additive-0460-4207): `undo` with `withheld: true` since #5599, `none` with that reason in a line recorded before. `operation` is the catalog operation (`gmail.search`, `gmail.thread.get`, …), or null when the call's input did not parse; `view` is the view a returned result carried (`structured` or `content`), null for a refusal; `outcome` is `returned` or `refused`, with the refusal's `code` and `reason`. Additively since #5573, `callId` is the call's own opaque id (`[A-Za-z0-9_-]`, 1–128 characters), carried by every line of that call and by no other call's; lines recorded before #5573 have none, and a Gmail write's line carries the id its decision receipt names (#4211). `outcome` is also `withheld` since #5573: a returned result withheld after its line was recorded, because the turn's model recipient changed while the line was written, records that line's correction: a second line with the same `callId`, `outcome` `withheld`, `view` null, and the withholding's `code` and `reason`. Additively since #5604, optional `corrects` `approvals` marks a line that corrects the same call's earlier line after an answer chosen for one of its reads was withheld once that line was written (an unawaited pre-read of a write, refused `admission_closed`): it repeats that line's `callId`, `tool`, `operation`, `view`, `outcome`, `code` and `reason`, with the call's `approvals` as they ended; each line keeps its `approvals` as they stood when it was written. A call the [disconnect](integration-contract/http.md#google-disconnect) fence takes while one of its lines is being written records no further line. A Gmail write (#5756) or Calendar write, including a compensating change (#4226), cancelled after possible dispatch records one line, `outcome` `refused` with `outcome_unknown`/`cancelled`, unless the disconnect's purge already began, and an owner's Gmail undo the fence takes records none. Additively since #5573, optional `cause` says why a refusal's `reason` holds where the reason alone does not: `credential_unclassified` on a `training_recipient_unknown` refusal whose turn's relay credential has no billing class (a login and a key together, or no credential the host recognises); the model-facing result carries the reason only. Additively since #5547, a model request refused because its chat holds Google results its recipient may not receive records a line though no Google call was made: `tool` `google_retained_history`, `operation` and `view` null, `outcome` `refused`, the training refusal's `code` and `reason`, and `cause` `retained_google_data`. Optional `approvals` contains metadata-only read answers: `tool`, `answeredBy` (`card`, `grant`, `search`, `thread`, `write`, `undo`, `none`; `thread`, additively since #6038, is a thread read's page read its call's own listing answered; `write`, additively since #5517, is a read a Gmail write answered for itself: a repeat in its re-preparation, or its draft's read-back; `undo`, additively since #4217, is a precondition read of an owner's undo's own target, approved by the Undo click), `choice` (sent value or null), host-owned `reason` (or null) and, additively since #5576, optional `withheld: true` for an allowing answer that was chosen but never left, under [one rule](integration-contract/mcp.md#host-gmail-tools-additive-0460-4207) for a turn's answers and, since #5599, an owner's undo's. Additively since #5604 item 67, a `card` answer withheld once its card was told carries optional `toolUseId`, the card's own host id (1–200 characters, never a Google id), from which `session_resume` replays the card's withheld mark ([wire](integration-contract/wire.md#tool-resolution-receipts-additive-957)); every line of a call, its corrections included, is filed under the chat the call started in, the one its card was shown in, even when the turn's chat changes while the card waits (#5604 item 75). Since #5612 a turn's allowing answer is recorded as it is sent: its request's last check, after the wait for its token, checks again that the turn is current and its owner's, its policy and chat are unchanged, a grant is unexpired and (#5612 item 45) the Google connection the answer was decided under is still the home's, and an answer that no longer holds is withheld with `reason` `stale_authority`. Since #5612 a model request refused at its dispatch is answered only after this line is recorded or its failure reported, waiting at most 30 seconds and no longer than the request or its relay; a line still unsettled then leaves the request refused, nothing having been sent. A model request refused at its admission (#5612 item 46), the model lent to pi's web search's included (#5612 item 53), waits for its line the same way, at most 30 seconds and no longer than the request or its turn, its owner's warning before it unbounded. Write availability refusals (`transport_incompatible/writes_unavailable`: a host without Google write state, or without a factory for the operation) record no event. Optional `omitted` records unreadable hits withheld from a successful search while labels are hidden: `{ count, causes: [{ code, reason }] }`, with 1–25 causes and an equal count; each code uses the existing lowercase/underscore format (1–64 characters), and each nullable reason is at most 64 characters. It is absent without hidden labels or omitted reads, carries no target ids, and stays outside model-facing results and provider history. It records no mail content, is never safety evidence (the safety projection reads only `taint` records), and a failure to record it changes no answer. |
| `google_mark_unreadable` | 1 | `read`, `sessionId`, `errorClass`, `message` | Additively since #5537 and #5553: a read of a chat's Google data mark (#5124) failed, so the reader restricted that chat as one holding Google data and kept the cause here. `read` is `activity_turn` (a turn's Activity recorder, which then keeps no model text for the turn; the event carries the turn and its `actor`) or `chat_deletion` (a Google disconnect's deletion of the chat, at its commit, which is then refused as `unavailable`; `actor` `user`, no turn). Additively since #5612, once per chat and `read` while that pair is among the 4,096 most recent the host process recorded (a pair pushed out by newer ones records again at its next failure): `model_request` (a model request's check of the [Google results the chat holds](integration-contract/mcp.md#host-gmail-tools-additive-0460-4207), which refuses the request `training_record_unavailable`; the turn and its `actor`), `live_history` (a live conversation's read of the chat's marks, which withholds the chat's Google text; `actor` `voice`, no turn) or `live_confirmation` (a live conversation's read of its voice provider's confirmation for the accounts the marks name, which withholds the same text; `actor` `voice`, no turn), and additively since #5612 item 27 `extraction_judge` (the extraction judge's read of the marks of the chats a turn's history carries, which sends the judge nothing; the turn and its `actor`), and additively since #5612 item 52 `host_log` (a host log record's read of the chat's mark outside a turn's recorder, on a session resume or on a follow-up the backend refused once its turn ended, which then keeps no failure text; a follow-up's turn and `actor` `interactive`, a resume's with no turn). `sessionId` names the chat, `errorClass` is the error's class and code (at most 64 characters) and `message` its message, cut to 500 characters; the event's `at` is when the read failed. It holds nothing Google returned, and a failure to record it changes neither restriction. |
| `google_availability` | 1 | `state`, `reason`, `previous` | Additively since #5612 item 60: the host's Google availability changed into, between or out of a refusal by the Google home's check, a `home_*` reason other than `home_unset` (no home is configured, so no check ran; a host that does not use Google records nothing) (`GET /api/status`'s [Google availability](integration-contract/http.md#google-status)). `state` (`available` or `unavailable`) and `reason` are what it changed to, `reason` `null` when available and otherwise the reason `/api/status` reports, a home reason or, where the refusal ended while Google stays unavailable for another reason, that one (for example `token_missing`); `previous` is the home reason it left, or `null` when it entered one. One event per change: the host compares each change with the last one this brain recorded, so a restart that finds the home as it was records nothing, and one that finds it fixed records the refusal's end. `actor` `server`, no session or turn, so it is kept for the unbound retention, except that the newest one stays past it as that comparison's baseline (#5612 item 67); the event's `at` is when the change was seen. The host-log WARN for the change stays, and a failure to record the event is a host-log WARN of its own, once per change. Since #5612 item 67 a change that could not be recorded stays queued in the host's memory and is tried again, in the order the changes were seen and before any later one, at the next change or after a growing wait of at most five minutes; a restart drops what is still queued, which the host log holds. Since #5612 item 72 a retry whose dedupe key already holds another change, or the same change with another `at`, is refused as a conflict and recorded under a fresh key; a retry of the same change stays one row. Since #5612 item 74 a last recorded change that cannot be read is read again at each later change and after a growing wait, never taken as none: until it is, a change into a refusal is recorded with `previous` `null` (which may repeat a begin recorded before the start) and any other change waits for the read, with one host-log WARN when the last change becomes unreadable and one when it is known again. Since #5612 item 80 at most 32 changes stay queued, the one that cannot be recorded included: past that, those between it and the newest are collapsed into one change from it to the newest (`previous` its home reason, or nothing at all where the newest leaves Google as it does), with one WARN, and a stop that drops queued changes logs a WARN naming them. |
| `chat_cleanup_failed` | 1 | `lifecycleId`, `store`, `errorClass`, `message` | Additively since 0.47.0 (#6616): the host could not finish cleaning up a [deleted chat](#explicit-chat-deletion-additive-3230). The chat stays deleted, and what is left is found again at the next start. `lifecycleId` names the deletion and `store` what was being cleaned (`dialogue`, `tasks`, `projections` or `drafts`); each is `null` when the failure came before it was known. `errorClass` is the error's class and code (at most 64 characters) and `message` its message, with credentials redacted, cut to 512 bytes. `actor` is `server`, with no session and no turn. The same failure of the same cleanup is kept once, however often the host starts. It holds no chat text, and a failure to record it changes nothing about the cleanup. |
| `provider_unavailable` | 1 | `provider`, `capability`, `command`, `degradedTo` | A worker command needed a provider whose key the host withheld from the worker. Recorded from the token the CLI prints ([CLI contract](integration-contract/cli.md#withheld-provider-keys-additive-0440-1666)), one event per distinct token in a tool result and at most 20 per turn. `capability` is `embeddings`, `completions`, `reranking` or `image`; `command` is the shell command, or the tool's name for any other tool; `degradedTo` names the fallback used (`keyword_search`, `keyword_index`, `lifecycle_order`) or is `null`. The token is text in tool output, so the event is a diagnostic, not proof. |
| `resource_limit` | 1 | `limits`, `fatal` | A worker hit a resource limit. Each limit is `{ limit, source, value, events }`: `limit` is `processes`, `memory`, `pids`, `file_size`, `data`, `cpu` or `open_files`; `source` is `rlimit` or `cgroup`; `value` is the configured limit; `events` counts the hits the source reported, or is `null`. `fatal` says whether the worker died of it. |
| `compute_abandon` | 1 | `jobId`, `principalId`, `reason`, `lostRecord` (optional) | The authenticated owner's decision to accept an uncertain job, or with `lostRecord: true` a job whose record is permanently lost. The host records it outside the turn before acting. Activity reports the actual cleanup outcome. |
| `roadblock` | 1 | `category`, `family`, `signature`, `failures`, `resolution`, `remedy`, `waste`, `eventIds` | One classified roadblock episode, written when its turn ends ([classification](decisions/governed-writable-workers.md#roadblocks)). An episode opens at a failed step and closes at the next successful call of the same `family`, or at turn end. `family` is the tool family: `shell:<program>` (with the subcommand for multi-command programs, such as `shell:git push`), `file_write`, `file_read`, `search`, `web`, `brain_write`, `subagent`, `mcp:<server>:<tool>` or `tool:<name>`; a governance event with no call has `budget`, `scope`, `network`, `policy` or `outward`. `category` is `tool_error`, `shell_nonzero`, `fs_denied`, `permission_denied`, `policy_block`, `budget`, `scope_cap`, `network_refused` or `retry`. It is `retry` when the episode repeated a near-identical failed input, and otherwise the first failure's category. `signature` is the grouping key `<family>\|<target>\|<category> <detail>` of the first failure, for example `file_write\|.brain/*\|fs_denied EROFS .brain/*`. The target is the command's program and, for multi-command programs, its subcommand (`<script>` for a program run by path); the directory a path sits in, by its last name, when that is one of the brain's structural or write areas (`<dir>` otherwise); or a URL's scheme (`https-url`). A signature therefore never carries file names, arguments, hosts, user-chosen directory names or absolute roots. The detail after the category is the error code and target area, `exit <code>`, or the deciding rule or limit, so equal signatures mean the same roadblock. A denied call's detail is `denied`, or `safety <cause>` when it was a safety admission refusal, naming its `SafetyAdmissionCause` (additive in 0.46.0, #5711); a governance record attached to such a call adds its event id without replacing that detail. Each failure is `{ toolCallId, signature, category }`, where `toolCallId` is `null` for a governance event with no call. `resolution` is `{ toolCallId, signature }` or `null`. `remedy` is `guidance` when a call the turn could already make resolved the episode. It is `abandoned` for exactly one unresolved failure with no retry followed by an eligible later success; repeated unresolved failures or turn-temp workarounds remain `capability`. `waste` is `{ tokens, costUsd, ms }`, measured from the first failed call's start to the resolving call's start; unresolved waste stops at the first successful call starting strictly after the last failure was known, otherwise at turn end. That accounting boundary does not create semantic resolution. Usage is sampled at that boundary; final usage cannot fill an earlier bound. Unknown tokens or cost are `null`, never 0. `eventIds` names the governance events the episode drew on. |

## Policy proposal receipts (additive, #1662)

`GET /api/policy-proposals/:turnId/:requestId` reads the existing request for
its authenticated principal. Optional `session` must match its bound session.
It returns `PolicyChangeReview`: request/turn/path, state, quoted rationale,
exact nullable `baseHash`, `proposedHash`, frontmatter/body diffs, `bodyChanged`,
changed section names, message and validation warnings. It is never cached.
Missing or other-account receipts return 404; absent/revoked authentication
returns 401. Invalid identities return 400. There is no HTTP approval or write.

States are pending, writing, updated, declined, stale, invalid, refused and
unknown. Stale and failed revalidation consume the approval and write nothing;
a new proposal is required. A lost completion receipt remains unknown.
Check again reads this same request, never repeats the write. Receipts survive
runtime tool output and are joined to the original tool slot in kept history.

`GET /api/agent-policy` returns `AgentPolicyRead`: policy path, hash/source,
validation errors/warnings, interactive/voice policy minimums, protected paths
and nullable `workerLimits` (the recorded worker-host status's enforced/absent
resource facts). It uses the same `GovernedTurns.facts` reader/cache as admission.
It returns 503 when shared facts are unavailable or changed during the read.
It does not treat parsed cost/scope/network policy values as already enforced,
and it does not imply a running turn changed its frozen policy.


### Shared-window conflict choices

The retained journal details may add `conflict: { versions, latest }` to a
changed path. Each link names an existing after-observation by turn and sequence;
it never names an arbitrary object hash. Two distinct observed versions within
one overlapping window are required. Merely sharing a single observation does
not identify conflicting writers.

The existing authenticated user history POST accepts `action: "keep_version"`
or `"keep_both"`, with `path`, selected `version`, reviewed latest `expected`,
and `otherVersion` for keep both. Each reference is
`{ turnId, sequence, side: "after" }` from that same path and original turn.
Malformed references return 400; unavailable/expired or changed selection
returns 409; the raw file is compared again at application. Receipt `resolution`
records the explicit selection; generated numbered siblings appear in its paths.
These actions reuse the existing queue, identity-bound readback, partial
receipts, journal and user Undo. No additional endpoint, automatic merge or
agent permission is introduced. The reader calls versions observed, never
exclusive "mine" or "theirs" ownership.

## Storage inventory

The server uses the installed `@schlessera/brain/storage` metadata reader. It
never executes Git, the brain CLI, repository configuration, hooks or filters
for inspection. Only fixed Git administrative location markers and approved
host roots participate in discovery.

These six operations require a current `owner` or `ambient` principal. Agent,
delegated and restricted access is refused (403); unauthenticated/revoked access
is refused (401 by normal authentication). Authorization is checked again at
coordinator access and after asynchronous inspection. Every response is
`Cache-Control: private, no-store`, the app's refusals before the route
included ([contract](integration-contract/http.md#private-routes-5604)).
Mutations retain the existing origin and JSON body protections.

`GET /api/storage` returns SDK `StorageStatus` version 1 without starting work:
state, active scan ID, nullable latest/previous observations, last failure and
limits. `POST /api/storage/scans` accepts only `{}` and returns 202 with status.
It coalesces one scan per app instance; a new scan is limited to once every five
seconds. Roots, credentials and scan budgets are never request parameters.
`DELETE /api/storage/scans/:id` returns 202 while cancellation is being reaped;
an inactive identity returns 409. Initiator revocation cancels its scan.

`GET /api/storage/scans/:id/entries` accepts optional `rootId`, `parentId`
(empty means root rows), `owner=all|brain|app|operator`, `type=pdf`, nonnegative
integer `largerThan`, `search`, `sort=name|size`, `metric=allocated|logical`,
`direction=asc|desc` and opaque `cursor`. Search matches case-insensitive entry
names and admits at most 128 UTF-8 bytes with no control characters. Ordering
applies to all matches before paging; unknown byte values sort last. Explicit
size ordering defaults descending, name ordering ascending; absent presentation
parameters retain the original root/path order. PDF matching is filename based and
case insensitive; byte thresholds are strictly greater than. A page has at most
200 entries, a next cursor, stale flag, match count and object-union subtotals.
Cursors bind the scan and filters and expire after 60 seconds; changed/expired
cursors return 409, malformed cursors/filters 400. Unknown/evicted scans return
404. Cache retains at most two observations and 96 MiB serialized data, each
at most 48 MiB, for at most ten minutes. One scan admits at most 100,000 entries,
32 roots and 35 seconds of collection; child cancellation is awaited. Kernel
uninterruptible I/O cannot have a hard wall-clock completion guarantee.

`GET /api/storage/scans/:id/tree` accepts `parentId` (a root or directory ID;
absent/empty selects all roots), `owner`, `search`, `sort`, `metric`, `direction`
and `cursor`. It projects the retained scan without filesystem reads, returning
SDK `StorageTreePage`: parent, breadcrumb names/IDs, at most 200 immediate child
nodes, full match count and subtotals. Search matches immediate child names;
default ordering is descending allocated size. A node's `totals` contains its
subtree object union; `area` assigns each object to one matching sibling in stable
root/path order. Alias names remain visible without inflating the displayed area.
The page's `totals` union covers all matching nodes, including later pages.
An explicit, non-actionable `metadata` node accounts for the current directory's
own allocation; file roots retain file identity. Partial/unknown owners remain
partial/unknown even with no matching rows. Tree cursors also bind the operation
and cannot be reused for flat entries. Projection has a three-second checked
CPU deadline over the bounded cached scan; incomplete topology, an unavailable
parent or an out-of-view parent returns 503 rather than omitting descendant bytes.

The server resolves the installed host core package’s public metadata entry
outside the brain, with explicit roots and no inherited secrets. It never
launches the brain repository’s selected executable on the host.
Missing/incompatible inventory support produces partial/unavailable evidence
rather than falling back to CLI execution or internal imports. Metadata workers
inspect only exact configured stores, reject redirects below roots and mount crossings, and
never read attachment/database/backup contents for sizing. Backend setup is not
triggered by inventory. Explicit host backup/Git roots are described in server
configuration; no remote or host-wide filesystem discovery is performed.

Root IDs, object IDs and versions are opaque per app lifetime. Absolute paths,
configuration contents and credentials are excluded. All/Brain/App/Operator
are overlapping ownership views over an object union, never additive totals.
Filesystem identity reconciles shared capacities; unsupported equivalence stays
unknown. Capacity rows are never summed. `measured` and `other` remain null
because shared extents do not establish exclusive attribution. Statfs caller
availability is not quota headroom. Native retained stores and private temporary
usage remain explicit unknown rows where their owners cannot provide a safe
measurement. Limits, permissions, unsupported metadata and live changes preserve
partialness; unknown values never become zero or a logical-size fallback.

`GET /api/storage/scans/:id/entries/:entryId/references` inspects a retained
canonical file observation through the supported core query API. One inspection
per app runs at a time, with a five-second cancellation deadline and 1 MiB output
cap. The result is SDK `StorageReferenceEvidence`: up to 200 indexed source paths
and index timestamps, truncation, observation time, and explicit unchecked scope.
Index timestamps do not prove current source freshness. Unavailable index support
returns unavailable evidence; an empty observed list never proves no references.
No file body is read for inventory, type filtering or this index inspection.

Inventory endpoints do not authorize deletion, expiry, maintenance or recovery. The complete
Storage pane is delivered separately with its approved removal journey.

## Storage maintenance (additive, #2011)

These four operations require the same current human-owner authority as Storage
inventory. GETs and cancellation additionally bind receipts to their initiating
principal. Authorization is checked at admission, after waiting for owner locks,
before worker launch and before output publication. Every response is
`Cache-Control: private, no-store`, the app's refusals before the route
included ([contract](integration-contract/http.md#private-routes-5604));
origin and JSON protections remain in force.

`GET /api/storage/maintenance` returns `{operations, limits}`. Each row has a fixed
`id`, label, owner, scope, effect, availability/reason, headroom disclosure and
nullable latest receipt. The only operation IDs are `pack-git`, `prune-scratch`
and `cleanup-staging`. These delegate respectively to core's existing
non-destructive packing, pin-refreshed scratch pruning, and the inbox's settled
staging cleanup. They do not run the general inbox drain or retention tick.

`POST /api/storage/maintenance` accepts only `{id, operation}` in at most 4096
bytes. IDs contain 16–96 ASCII letters, digits, `_` or `-`. It returns 202 with
the durable receipt. Repeating the same identity/principal/operation reads that
receipt; mismatched reuse is 409. Only one admitted Storage operation per brain
runs across database connections. Another identity while one is active returns
409. Requests cannot choose roots, executables, commands or retention policy.

`GET /api/storage/maintenance/:id` returns the original receipt; missing or
other-principal receipts return 404. `DELETE` on the same path returns 202 with
that receipt and requests cancellation. Cancellation stops further admission and
interrupts the bounded worker; it does not promise rollback of committed effects.
Current inbox item acknowledgement can finish before later items stop.

SDK `StorageMaintenanceReceipt` contains identity, operation/owner/scope,
request/start/completion timestamps, state, reason, headroom, nullable before/after
observations and owner outcome. States are `waiting`, `running`, `complete`,
`partial`, `refused`, `cancelled` and `unknown`. Interrupted started work remains
unknown unless the owner supplies a durable item outcome; readback never blindly
re-dispatches it. Failed refresh suspends scratch deletion; retained pins and
pinned overage survive. Live, unacknowledged or recovery-gated staging remains
with its existing owner. There is no new cleanup/expiry schedule.

Before/after observations separately retain affected stores and capacities,
coverage and basis. They explicitly permit concurrent writers. File counts and
packed-object counts are never converted into reclaimed bytes. Unknown headroom
is null; old/new Git packs may coexist and required temporary bytes are workload
dependent. `headroom.requiredBytes` is always null. A `pack-git` receipt adds
core's conservative preflight need as `headroom.packingRequiredBytes`, reported
by that run; every other case, including a row's own headroom, carries null
([pack headroom](integration-contract/http.md#storage-maintenance-pack-headroom-additive-4540)). Existing worker admission controls its temporary space. A known zero
capacity refuses packing, and receipt admission failure starts no owner action.
No other recovery store is purged to make room.

The worker has a five-minute deadline and a combined 1 MiB output ceiling;
termination awaits its existing cleanup. Kernel uninterruptible I/O cannot carry
a hard completion guarantee. Each staging pass considers at most 200 eligible
rows. Receipts reserve at most 64 KiB each, with bounded item detail and explicit
truncation; the per-brain admission ceiling is 1024 receipts. Reaching it refuses
new IDs with 503 and retains all existing receipts. This is a resource admission
bound, not a new retention expiry. Lost completion persistence retains intent and
readback describes uncertainty. Invalid input is 400, oversized bodies 413,
non-JSON input 415, and unavailable owners/admission 503 or a refused receipt.

Packing requires content core 0.44.0 or newer. Older installations produce
an explicit refusal; the ordinary server CLI minimum is 0.45.0. Hosted CLI
operations use only the qualified credential-free maintenance worker; unsupported
hosts do not fall back to executing repository code on the host.

## Recoverable attachment removal (additive, #2012)

The seven `/api/storage/removals` operations require current owner/ambient human
access, and every response is `Cache-Control: private, no-store`, the app's
refusals before the route included
([contract](integration-contract/http.md#private-routes-5604)). Missing authentication is 401;
delegated callers are 403. Receipts belong to their initiating principal and an
unknown or another principal's identity returns 404. Origin protections apply
to writes; JSON is mandatory for POST. No agent tool gains deletion authority.

GET returns SDK `StorageRemovalCapability`: `available`, `reason`, fixed limits
and `latest` receipt or null. Unsupported native recovery/worker hosts report
unavailable. POST `/reviews` accepts exactly `{id, paths}` and POST
`/undo-reviews` exactly `{id, sourceId, paths}`. IDs use 16–96 ASCII letters,
digits, `_` or `-`; at most 32 distinct canonical relative paths, 4096 bytes per
path, 32 components, 64 MiB per file and 128 MiB of eligible file bytes are
admitted. Review bodies are bounded to 140,000 bytes. Paths do not choose roots,
executables, commands, sidecars or a wider scope. One review per coordinator
runs at a time, with a 60-second deadline and a ten-minute confirmation window.

POST `/inspection` accepts exactly `{paths}` under the same owner, path, worker,
writer-gate, deadline and response bounds. It returns `StorageRemovalInspection`:
current `observedAt`, `files`, `complete`, `unchecked` and `selectedFileBytes`.
It neither allocates a durable receipt nor exposes an identity or fingerprint
that can be confirmed. Inspecting files therefore cannot consume the operation
receipt budget. Selection still requires a fresh durable review before removal.

Review returns a durable `StorageRemovalReceipt` in `review` state. Its review
contains the identity, action, optional source identity, opaque fingerprint,
observation/expiry times, selected logical file bytes, unchecked scopes and
per-file eligibility/reason, raw hash/size, Git state, current reference evidence
and recovery state. File bytes are not promised freed space. Originals are
`requires-retention` until execution actually retains them; Undo reviews say
`retained` only for an available original. Excluded targets remain visible.

Eligibility is limited to ordinary single-link non-executable attachments with
supported media, PDF, office/archive or ebook suffixes. Hidden paths, policies,
scripts, workspaces, configured other-owner stores, symlinks, hard links and
nested mounts remain ineligible. Unknown protection or current recovery coverage
refuses effects. Ordinary journal exclusions are preserved, including ignored
files. Filename eligibility does not establish document validity or safe preview.

The consequence worker scans at most 10,000 directory entries, 2000 Markdown
files, 8 MiB of Markdown overall and 512 KiB per file; it records up to 200
reference sources per selected file. Git subprocesses have two-second/1 MiB
bounds; the enclosing credential-free worker has a 30-second/256 KiB output
bound. It does not initialize brain config and discards every output, including
incidental Git writes. Current parsed Markdown references are independent of
index freshness. Retained conversations, external consumers, hidden/symlinked
content, other workspaces and unsupported link syntax remain unchecked. Incomplete
local evidence is ineligible; absence of observed links never proves no consumers.

POST at `/api/storage/removals` accepts `{id, fingerprint}` in at most 4096 bytes
and returns 202. It confirms exactly that review; mismatched or expired reviews
are 409. Repeating an admitted identity reads its receipt without repeating any
file effect. Removal and Undo serialize across processes through the existing
exclusive writer gate and brain/Git locks. Active turns finish before validation;
nested shared maintenance can still finish while removal waits. Current
principal authority, selected versions, topology, protection, ordinary retention
coverage and consequences are rechecked after admission and before effects.
Unknown external writers outside the managed admission system are not coordinated
by these locks; this is not an arbitrary filesystem cleanup service.

Verified before-bytes use the existing charged native journal/CAS. The original
and durable item intent precede unlink; admission, quota or ENOSPC refusal leaves
the source intact. No new ignore override, retention policy, Git-history removal,
reference rewriting, sidecar cascade, commit or push is introduced. Undo gets a
new review/identity and uses retained bytes only while their owner still provides
them. It checks the reviewed parent chain and creates only an absent destination;
a replacement is never overwritten. A failed copy removes only its own incomplete
inode, preserving the retained original.

GET `/:id` returns the original receipt. DELETE `/:id` requests cancellation and
returns 202; later items stop while the current critical acknowledgement finishes.
Receipts distinguish `not-started`, `applying`, `removed`, `restored`, `changed`,
`protected`, `failed` and `unknown` items. Operation states are `review`, `waiting`,
`running`, `complete`, `partial`, `refused`, `cancelled` and `unknown`. A killed
owner or lost acknowledgement remains explicit uncertainty, never inferred
success or a replay. Confirmed successes survive mixed batches. `undoAvailable`
and `undoReason` are recomputed from the original's current retention ownership;
expired or unavailable detail visibly removes the Undo offer.

Before/after observations separately record current content, journal, Git,
operational database and volume availability, with timestamp, basis, coverage and
concurrent-writer qualification. `index` is separately `not-requested`, `complete`
or `unavailable`; refresh publication is restricted to the fixed disposable
`brain.db` files, so configuration code cannot publish changes to unselected
content through this refresh. Commit/sync remain `not-requested`, Git history unchanged by
this operation and backups unmeasured. Deletion can initially increase allocation.

The operation's queue and effects have a five-minute cancellation deadline;
index refresh and after-measurement each have an independent 36-second bound.
Individual raw hashes have a 15-second deadline. Kernel uninterruptible I/O cannot
guarantee a hard return time. Public receipt and private version metadata each
reserve 256 KiB through the existing journal allocation owner. The per-brain
admission ceiling is 128 identities; reaching it refuses new reviews with 503 and
retains existing receipts. This is an admission bound, not a new retention expiry.
Invalid requests are 400, oversized bodies 413, wrong content type 415, contention
409 and unavailable evaluation/recovery/admission 503 or an explicit refused/failed
receipt. The Storage pane is delivered by its complete UI issue.

## Storage history and pressure guidance

`GET /api/storage/history` and `GET /api/storage/guidance` require the same
current human-owner authority as inventory. They accept no body or options,
answer every request with `Cache-Control: private, no-store`, the app's
refusals before the route included
([contract](integration-contract/http.md#private-routes-5604)), and never
collect filesystem inventory.
Unauthenticated callers receive 401; delegated principals receive 403; an
unavailable operational read returns 503. Unknown evidence is a nullable or
explicit unavailable field in a successful response, never a zero.

History returns SDK `StorageHistoryResponse`, version 1: state, pause reason,
pending status, last actual observation time, serialized payload bytes, limits
and at most 186 named observations. Each observation identifies its UTC tier,
actual start/end, source, collector version, opaque scope, basis, coverage and
gap/reason. Its at most four capacities carry nullable total/used/free/available,
three owner attribution views and a separately deduplicated union. History has
no paths, filenames, content, credentials or persistent display names. The
private compact encoding is not a wire contract. The 256 KiB ceiling applies
to that canonical persisted payload; named HTTP expansion and SQLite pages/WAL
are separate charges. Limits are 64 six-hour, 90 daily and 32 Monday-weekly slots.

Guidance returns SDK `StorageGuidanceResponse`, version 1: current/unknown/
unavailable state, highest retained severity, pause/pending status, last actual
observation time, scope-limit flag, up to four capacity pressure records and
untracked current inventory IDs. Each pressure record retains independent
capacity, forecast and owner-refusal causes, recovery time and opaque episode.
Current authorized inventory supplies optional store display labels. Its
nullable evidence identifies observed rate windows and short/long conditional
capacity scenarios; unavailable scenarios carry a reason, never a guessed
number. `non-depleting` does not mean unlimited capacity. Unknown state can
retain Low/Critical severity until the cause-specific recovery rules are met.
Older retained complete observations keep their own timestamps even when newer
partial evidence changes pressure.

Notification status uses existing browser-managed permission. It includes
strict local 22–08 quiet hours, up to 100 subscription zone/quiet summaries and
200 episode receipts, with separate truncation flags. It exposes neither
endpoints nor credentials. Receipts distinguish pending, sending, accepted,
known failure, unknown and suppressed. Accepted means transport submission;
unknown is terminal for automatic retry. Three attempts per episode/subscription
are the maximum, with one/five-minute delays only after known non-delivery.
Restored episodes never regain notification authority. See
[Storage history](storage-history.md) for sampling, recovery and physical costs.

## Storage events timeline

`GET /api/storage/events?identity=&since=` returns SDK `StorageEventsResponse`,
version 1: a bounded timeline of storage events for the chart's markers. It
requires the same current human-owner authority as history, answers every
request with `Cache-Control: private, no-store`, the app's refusals before the
route included ([contract](integration-contract/http.md#private-routes-5604)),
and never collects inventory. Unauthenticated
callers receive 401 and delegated principals 403. The only options are
`identity`, a 32-character lowercase capacity identity, and `since`, a
non-negative integer; anything else is 400.

Each event has `seq`, `at`, `kind` and `phase`:

- `pressure` (`start`, `step`, `recovery-started`, `end`): a warning episode on
  one capacity, with the severity after the event and `episode`, the `seq` of
  its `start`. `recovery-started` is the first recovery attempt after a start
  or step.
- `refusal` (`refused`, `succeeded`): an owning operation's write refusal on a
  capacity, recorded once until a matching successful write resolves it.
- `scope` (`changed`): the capacity's opaque store scope and the scope it was
  last observed with, whether or not that observation was fresh evidence.
- `maintenance` (`requested`, `finished`): one of the caller's own maintenance
  receipts. `finished` carries the receipt's terminal `state` and `reason`.

`at` is the time of the observation, owner report or receipt that caused the
event, not the time it was stored, so an episode's start stays its real start.
Owner reports that wait for the same history write are replayed for the
timeline one by one in time order: a refusal opens its target's refusal, a
later success resolves it, and a warning they start begins at the first
refusal on the capacity. A success that arrives before its target has any
refusal is not evidence. A report older than a refusal already committed for
its target, such as another writer's late flush, changes nothing, so a
resolution always follows the refusal it closes, and a resolution the
pressure state does not hold after the write is not emitted. When one write receives more than 512 owner reports,
refusal and pressure events are paused instead of timed from partial evidence.
Events are recorded when they happen. An episode already open before the host
recorded events is not emitted, and no start time is invented for it. The
same holds for anything else open by then: a refusal is never resolved and a
maintenance receipt never finished without its recorded opening event, and a
capacity's first scope observed afterwards is its starting point, not a change.

`seq` is the recording order. Responses list every retained event with `seq`
greater than `since` (default 0) in `seq` order, and `next` is the greatest
`seq` returned, or `since` when none is. Pass `next` as the following `since`;
an event recorded later with an earlier `at` still arrives. With `identity`,
the response holds that capacity's pressure, refusal and scope events plus all
of the caller's maintenance events, which have no capacity. Sort by `at` to
plot.

Each kind keeps at most 256 pressure, 128 refusal, 64 scope and 512 maintenance
events per brain (256 runs), chosen so the worst case, every kind full with
16-digit numbers, a 96-character receipt identity and a 64-character reason,
stays within the 262,144-byte payload cap. A kind at its limit, or paused for
dropped owner evidence, stops recording: `paused` marks it true, every earlier
event remains, and the other kinds, pressure policy and maintenance keep
working. Nothing is deleted to make room.

A maintenance run can appear in the timeline, in `GET /api/storage/maintenance`
(the latest receipt per operation) and in `GET /api/storage/maintenance/:id`.
Match them by the event's `receipt`, which is the receipt's `id`, and `phase`:
`requested` is the receipt's `requestedAt` and `finished` its `completedAt`.
Never match by time. Distinct events can share an `at` (an owner refusal and
the warning it starts do, and two runs can), but never a `seq`, and a receipt
has at most one event per phase.

### Session safety sidecars

`GET /api/sessions/:id/safety?limit=50&cursor=...` is an authenticated,
read-only view of host evidence. `limit` is an integer 1–100; cursor is absent
on the first page and opaque on subsequent pages. The query is at most 8192
bytes. A successful `SafetyPage` has `version: 1`, canonical `identity`,
`snapshotId`, input `cursor` (null initially), decimal-string `highWater`,
`projection`, up to 100 immutable records, `nextCursor`, `snapshotComplete`
and `detailPruned`. Responses are `Cache-Control: no-store` and at most 262144
UTF-8 bytes. No request invokes a verdict, policy writer, backend turn or
provider transcript write.

Optional `entries=1` includes the host-owned `entry:{kind:"tool",toolUseId}`
only where recorded. The same choice is required on every cursor page; its
subscription inherits it. No other `entries` value is accepted. The default
response retains the original strict version-1 record shape. Correlation
requires both the exact host turn and tool identity; opaque network input and
unknown legacy attribution remain separate named turn events. Minimal entry
identity survives detail pruning; retirement removes it with the evidence.

The live principal must belong to the retained history's account (#3952). A
principal id always matches itself. Two different ids match only when both
resolve to the same account partition in every auth mode, which today means
two owner logins; a delegated, ambient or system principal matches only
itself, and a missing or unresolvable principal matches no other id, unless
the history recorded the owner account beside it when it was written: an owner
login's history stays the owner's after that login is pruned (#3962). A cursor
stays with the one login that read it: another login's cursor is refused as
expired (409). The existing native-history and dialogue APIs keep their
visibility rules.
Unknown/unowned legacy safety collections return explicit unavailable; known
legacy collection gaps never imply normal. Revoked/expired callers receive
401, malformed queries 400, expired/generation-changed or membership-gap cursors 409, capacity
503, and absent/retired/unavailable evidence 404. Safety refusals carry
`{version:1,reason}` without records; pre-handler auth keeps its existing error
envelope. An older host's absent route means unavailable, never normal.

Each cursor is an unguessable server-side position bound to this host process,
principal, exact target, canonical generation, snapshot, high-water and last
sequence. Its lifetime is five minutes; restart invalidates it. Every page
retains the first page's aggregate and high-water despite later verdicts or
input. Adoption that changes pre-watermark collection membership invalidates
the snapshot with `gap`, including at final delivery after an awaited read;
the client obtains a fresh snapshot. Newly pending input or a local recording
loss also fences final delivery of an older unqualified view, even when the
durable failure notice rolls back without advancing the evidence revision.
Fresh reads expose the restrictive local overlay. Detail pruning invalidates earlier cursors; a fresh snapshot returns
explicit bounded stubs retaining occurrence IDs. The final page means that
snapshot has been assembled, separately from detector completeness. Read
[revisioned delivery](integration-contract/wire.md#session-safety-history-additive-3604)
for reconnect, subscription and client rules.

### Individual safety review

`POST /api/sessions/:id/safety/reviews/prepare` prepares exactly one finalized
occurrence. `POST /api/sessions/:id/safety/reviews/:requestId/commit` commits or
reads back that host-issued handle. Both accept only this strict JSON body:

```json
{
  "version": 1,
  "session": {
    "sessionId": "ithaca",
    "historyOwnerId": "voyage",
    "historyGeneration": "1"
  },
  "occurrenceId": "harbour-notice",
  "expectedEvidenceRevision": "12",
  "verdict": "safe"
}
```

The path and body session must agree. IDs are 1–128 ASCII letters, digits,
underscore or hyphen; revisions are canonical unsigned 64-bit decimal strings.
Bodies are at most 16384 UTF-8 bytes. Query parameters, additional fields,
caller principals/channels, ranges, arrays and standing rules are refused.
An arbitrary caller-generated request ID never prepares a mutation.

Only a live password-mode owner authenticated by password or passkey may
mutate. A signed delegated cookie remains insufficient. Proxy, tailscale and
local/no-auth identities remain read-only. These browser operations require
`application/json` and a present exact matching HTTP(S) `Origin`; fetch metadata
does not override a missing or foreign Origin. The host stamps the reviewer
and channel and binds the prepared body to the served database, principal,
authentication epoch, exact session generation and occurrence. The brain key
uses the existing host-seeded canonical-root partition identity, so two roots
sharing a UI database cannot commit or replay one another's prepared handles.
Live authority
is checked inside the acquired FULL writer transaction after queue/lock waits,
including for receipt replay, and again at response delivery. Retirement and
revocation take precedence over retry readback.

Success is `200` with `{version:1,receipt,currentProjection}`. `receipt` is the
immutable `SafetyReviewReceipt`: `version`, nullable `requestId`/`operationId`,
exact `session`/`occurrenceId`, `stage: prepared|verdict_committed|refused`,
`verdict: unresolved|committed`, nullable historical `projection` and nullable
`reason`. Refused receipts carry no historical normal projection.
`currentProjection` is a separate fresh aggregate, including local pending
input and recorder failure. For example, retrying A's committed receipt after
B and C arrive returns A's original fact alongside two unresolved occurrences;
it never rewrites that fact or clears B/C. The expected evidence revision is
the global history/review revision, separate from scoped admission revisions.

Nonfinalized, already-resolved, stale, conflicting or expired handles return
`409`; unknown/foreign/retired targets return non-disclosing `404`; authority
refusals return `403`, capacity or recording-failure receipts `503`. Refusals
include bounded `{code,reason,retryable:false}` beside the receipt response;
before a receipt exists only that error envelope is returned. Oversized bodies
return `413`, malformed bodies `400`, and non-JSON media types `415`. The
existing auth middleware retains its unauthenticated/expired-cookie `401`
envelope. Every route response is `Cache-Control: no-store`.

Handles expire after 900000 ms; terminal receipts retain their original result
for 86400000 ms after completion. Existing per-principal/brain request and
prepaid verdict bounds apply. The transport additionally allows at most 32
in-flight service requests per principal and 256 per brain. Canonical history
membership includes durably adopted provisional collections, with the same
principal, generation, finalized-exposure and permanent retirement fences in
the writer and SQLite trigger. Resolving a known event cannot repair unknown
detector coverage, recording loss or another unresolved event. No model/voice
tool, WS mutation frame, Settings rule or provider transcript edit is added.

### Per-host safety review (#5979)

`POST /api/sessions/:id/safety/reviews/host/prepare` prepares one decision for
one host's inputs. `POST /api/sessions/:id/safety/reviews/host/:requestId/commit`
commits or reads back that host-issued handle. Both accept only this strict
JSON body:

```json
{
  "version": 1,
  "session": {
    "sessionId": "ithaca",
    "historyOwnerId": "voyage",
    "historyGeneration": "1"
  },
  "host": "harbour.ithaca.invalid",
  "occurrenceIds": ["harbour-notice", "harbour-tides"],
  "expectedEvidenceRevision": "12",
  "verdict": "safe"
}
```

`occurrenceIds` names 1 to 100 distinct inputs, the ones the owner was shown
for that host. A larger request, an input named twice and any other field are
refused whole with `400`. The host derives each input's host from its own
record: the canonical host of a web origin the host transport verified or of a
tunnel the host proxy labelled; scheme and port never split a host. Every named
input must belong to that session and generation, carry such provenance for the
named host, be finalized, unresolved and not trusted at admission. One input
that fails refuses the whole request, at prepare and again inside the commit's
FULL transaction, and nothing is recorded: there is no partial result.

The commit records one decision: one immutable `safe_decision` record per named
input, all with the same `requestId`. Nothing the request does not name is
covered, so an input that arrives later stays unresolved. Authority, Origin,
JSON, path/body session agreement, handle expiry, receipt retention, capacity,
replay and the status codes are those of the individual review above, and so
are the refusal codes. The receipt is the individual one with `host` and
`occurrenceIds` in place of `occurrenceId`. An individual handle never commits
through this route, nor a per-host handle through the individual one
(`request_conflict`). The call is offered in `server_hello.safetyHostReview`
([wire contract](integration-contract/wire.md#per-host-review-one-decision-for-one-hosts-inputs-5979)).

### Source-turn group safety review (#6023)

`POST /api/sessions/:id/safety/reviews/group/prepare` prepares one decision for
the inputs of one source, recorded by one detector, in one turn.
`POST /api/sessions/:id/safety/reviews/group/:requestId/commit` commits or
reads back that host-issued handle. Both accept only this strict JSON body:

```json
{
  "version": 1,
  "session": {
    "sessionId": "ithaca",
    "historyOwnerId": "voyage",
    "historyGeneration": "1"
  },
  "group": "source_turn",
  "occurrenceIds": ["harbour-ledger", "harbour-manifest"],
  "expectedEvidenceRevision": "12",
  "verdict": "safe"
}
```

The body names no source, detector or turn: the host derives each named input's
group from its own record, the `source`, `detector` and `turnId` the safety
read reports, and refuses the whole request with reason `group_mismatch` unless
all of them share one. Every other rule is the per-host review's above: 1 to
100 distinct inputs, each of that session and generation, finalized,
unresolved and not trusted at admission; one failing input refuses the whole
request at prepare and again inside the commit's FULL transaction, with
nothing recorded; the commit records one `safe_decision` per named input under
the request's ID and never covers an unnamed or later input; the same
authority, Origin, JSON, replay, conflict and status codes. The receipt is the
per-host one with `group: "source_turn"` in place of `host`. A group handle
never commits through the per-host or individual route, nor theirs through
this one (`request_conflict`). The call is offered when
`server_hello.safetyHostReview.groupKinds` lists `"source_turn"`
([wire contract](integration-contract/wire.md#source-turn-group-review-one-decision-for-one-sources-inputs-in-one-turn-6023)).

### Per-host "Save rule" (#5985)

`POST /api/sessions/:id/safety/reviews/future/host/prepare`, `/future/host/commit`
and `/future/host/status` are the per-host counterparts of the combined
single-input endpoints below. Prepare takes the per-host review body plus
`ruleOccurrenceId` and `future`, with 0 to 100 inputs; the host derives the
rule's selector from its own record of `ruleOccurrenceId`. Commit publishes and
proves the rule, then commits the bound per-host decision, or saves the rule
alone (`stage: "rule_saved"`) when no input was named. Status reads a host's
retained operation by `{ version: 1, session, host }`. Fences, lifetimes and
error envelopes are the single-input operation's
([wire contract](integration-contract/wire.md#per-host-save-rule-5985)).


The authenticated status response also includes `journalCleanup` (#3815):
current retained-checkpoint counts and bytes, plus `lastFailure`, a durable
historical cause even when cleanup failed before the first turn. The historical
record survives successful cleanup; current retained charges are reported
separately. It is never part of public `/health`.

## Human trust Settings publication

The four `/api/trust-settings` operations are internal paired Security settings
transport. Their exact review/receipt shapes and limits are described in the
[publication contract](integration-contract/package-api.md#human-trust-settings-publication).
The list GET exposes sanitized policy facts to authenticated callers, with
`mutationAllowed` reporting live owner availability. Prepare, commit and
per-request receipt reads require a live password/passkey owner; mutation also
requires a present exact same-origin Origin and bounded JSON. Principal, voice and channel
claims in a body supply no authority. Every answer, receipts included, is
`Cache-Control: private, no-store`, the app's refusals before the route
included ([contract](integration-contract/http.md#private-routes-5604)).
Receipts are scoped to the served brain and requesting owner, and readback
never repeats a write.

Publication reuses the protected policy writer without an agent turn. Prepared
state, reviewed bytes/base, publication proof and partial/unknown completion
survive restart. Saved rules alone do not establish runtime capability;
repository create/edit independently verifies fixed-endpoint metadata at review
and again inside the publication observation window. Browser IDs cannot
self-verify; unknown or changed identity withholds the write. Approved owner
boundaries derive from this operation's durable publication proof and are not
inferred from matching policy bytes. Owner-scope review explicitly covers
future repositories currently in that namespace. `capabilities.repositoryRules`
is true only on a host whose immutable reads apply saved repository and owner
rules and whose native owner root is qualified; there, a published repository
or owner rule's receipt reports `committed` and `enforced` ([repository rules](decisions/repository-rules-immutable-reads.md));
origin/tunnel capabilities are independently advertised.
Removal/readback remain available for existing rules. Revision exhaustion refuses
before protected publication. No historical trigger is resolved by these routes.

### Session code changes (#4295)

The session/draft `code-changes` GET/PUT routes are specified in the
[integration contract](integration-contract/http.md#default-workspace-inspection-and-code-changes-preference-4295).
They use the same authenticated identity and principal-scoped draft binding as
profile preferences. PUT accepts exactly `{ enabled: boolean }`; all replies
are `Cache-Control: no-store`. Existing sessions default to false. Saves
survive resume and apply only to the next admission; enabled sessions retain
the existing writable-workspace protections. Ordinary workspace files keep
per-file journaling; covered Git checkouts retain one endpoint receipt per
checkout, as defined by the [history contract](integration-contract/http.md#checkout-change-receipts-4297).

### Combined selected-trigger and future-source review

The three supported POST endpoints under
`/api/sessions/:id/safety/reviews/future/` use the individual review's live
password-mode owner, exact Origin, JSON and session-generation fences.
`prepare` binds one finalized host-attested origin or explicit tunnel to exact
reviewed policy bytes and the original single-verdict request; with
`future.scope: "host"` the rule names that input's host on any port instead,
and with `future.scope: "domain"` the domain the host computes for it from the
shipped Public Suffix List. With `future.scope: "repository"` it binds one
finalized immutable repository read and saves an incoming-only rule for the
repository its own verified record names (#3615). `commit` requires
the request ID, review ID and reviewed-bytes hash; publication proof precedes
any verdict. `status` is a read-only POST accepting version, session and
occurrence ID, not a GET endpoint. It returns retained operation completion,
separate live restriction and current rule presence, or JSON null after receipt
retention expires. Neither status nor retries republish a rule. Uncommitted
verdict handles are redacted. The complete envelopes, partial/unknown semantics,
legacy capability encoding and browser correlation requirements are specified in
the [combined-review wire contract](integration-contract/wire.md#combined-single-trigger-and-future-source-review-3611).

### Google approval management (internal, #4212)

All four routes require a currently authorized human owner (the same Google
owner check as approval cards). Every answer is `Cache-Control: private,
no-store`, the app's refusals before the route included
([Google routes are private](integration-contract/http.md#google-routes-are-private-5604)).
They never grant authority. Missing authentication returns 401; a non-owner
returns 403; storage failures return 503. POST requires JSON and accepts only
`{ id: string }`: malformed JSON or shape returns 400, non-JSON content type 415, and an oversized body 413.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/api/google/approvals` | `{ approvals: [...] }`, only this principal and brain; rows contain `id`, `principal_id`, `brain_id`, `account_identity`, `operation`, `entity`, `approved_at`. The host lists them read-only, opening the ledger as `brain google approvals` does (#5599): it changes no row, leaves a log a stopped writer left to the next write, and lists none from a missing ledger without creating it. |
| POST | `/api/google/approvals/revoke` | `{ revoked: boolean }`, matching only this principal, brain and approval id. |
| GET | `/api/sessions/:id/google/allowances` | `{ allowances: [...] }`, current principal's live rows in this owned session. |
| POST | `/api/sessions/:id/google/allowances/revoke` | `{ revoked: boolean }`; body `id` is a `granted_card_id`, revoking all entities granted on that card in this principal's session. |

Session routes also check current chat ownership and retirement; unavailable
or foreign sessions return 404. An allowance row contains `session_id`,
`principal_id`, `brain_id`, `account_identity`, `operation`, `entity`,
`host_epoch`, `policy_hash`, `granted_card_id`, `granted_at`, `expires_at` and
`remaining_items`. Times are epoch milliseconds. Lists exclude old host epochs,
expired grants, changed policies and normal-policy sessions. Revocation of an
absent or foreign grant returns false without exposing its existence.
These display/management responses never become provider history.

Google allowance listing is read-only: it filters invalid or unrestricted sessions without deleting stored grants. Its taint signal includes the same pending and lost-in-scope state as engine admission.

### Calendar compensation (internal, #4226)

The [journal contract](integration-contract/http.md#calendar-compensation-additive-4226)
defines the two requests. The server checks the owner and live chat for both.
The approved request records a new irreversible action and its own
`google_call` metadata. It references the original call without putting
event text in the audit.

### Gmail undo (internal, #4217)

Both routes are internal UI transport for the turn journal's Undo
(`createGoogleUndoRoutes`, `packages/ui-server/src/routes/google-undo.ts`;
the engine is `createGoogleUndo`, `packages/ui-server/src/google/undo.ts`).
They require the current Google owner (the same owner check as the other
Google owner routes) and ownership of a live chat. Every answer is
`Cache-Control: private, no-store`, the app's refusals before the route
included ([Google routes are private](integration-contract/http.md#google-routes-are-private-5604)).
Missing authentication is 401, a non-owner
403, an unavailable, foreign or retired chat 404, a host without Gmail write
state or a storage failure 503. POST requires JSON and accepts only
`{ inverseId: string }`: malformed JSON or shape is 400, a non-JSON content
type 415 and an oversized body 413. The full shapes are in
[the HTTP contract](integration-contract/http.md#gmail-undo-additive-4217).

| Method | Path | Result |
| --- | --- | --- |
| GET | `/api/sessions/:id/google/inverses` | `{ inverses, truncated, unknown: { count, changes } }`: the chat's newest 1,000 recorded inverses, each with `undo: { available, reason }`, and every change whose outcome is unknown, expired ones included, with the messages and drafts it may have touched and their count, and, additively since #5604, why and when host start set a change's unreadable record aside (`setAside`). Additively since #5774, an inverse whose undo was used, and an unknown change an undo left, carry `reads`: each Google read request that undo answered. |
| POST | `/api/sessions/:id/google/inverses/undo` | One undo's result, HTTP 200 whether it ran or was refused: `{ ok: true, inverseId, operation, restored, reads? }` or `{ ok: false, inverseId, error: { code, reason, message }, partial?, mayHaveChanged?, reads? }`. `reads` (additive, #5774) names each Google read request the undo answered: its tool, the id it named, Allow once or declined, the host's reason, and whether the answer was withheld. |

An undo is the owner's own action on screen. Nothing it reads or writes
returns to a model, so it raises no approval card and passes no training gate.
The Undo click is the consent for exactly that undo: the host answers Allow
once when Google asks to confirm the undo's own write (the same tool and
arguments, once per request), when Google asks to approve a precondition
read of the undo's own targets (once each, while the precondition is read), and
when Google asks to approve a draft update's undo's read-back of its own draft
(once, while the undo runs, #5599) or a trash's undo's re-read of each of its
messages (once each, while the undo runs, #6003); anything else Google asks during the undo
is declined. It runs only a
`confirmed`, unexpired and unused inverse: an `unknown` one, expired or not,
refuses and names what may have changed; a used, running or expired one
refuses; a draft create's refuses because Google's Gmail MCP server cannot
delete a draft. It reads its precondition through the host's own Gmail
transport and refuses, saying what changed, with nothing written when the
precondition fails. A label write whose answer is not the state its inverse
restores (every label put back, none taken away, neither Trash nor Spam unless
it puts one back) leaves the undo `unknown`, never undone: the precondition is
read for the whole batch first, so a target can change before its own write
(#5599). Of two concurrent requests for one inverse exactly one
runs. Each request records a `google_call` audit event (`tool` `gmail_undo`,
`actor` `user`, no turn).

### Google settings (internal, #4218)

Settings › Google's own routes (`createGoogleSettingsRoutes`,
`packages/ui-server/src/routes/google-settings.ts`; the module is
`packages/ui-server/src/google/settings.ts`). They require the current Google
owner, read again after the body and immediately before any network work or
write, and again after their work. Every answer carries
`Cache-Control: private, no-store`, a 415 and the app's refusals before the
route ([Google routes are private](integration-contract/http.md#google-routes-are-private-5604))
included. Missing authentication is
401, a non-owner 403 and a failure 503. POST requires JSON: malformed JSON or shape is 400, a
non-JSON content type 415 and an oversized body 413. Refusals answer
`{ error, code }`. The full shapes are in
[the HTTP contract](integration-contract/http.md#google-settings-additive-4218).

| Method | Path | Result |
| --- | --- | --- |
| GET | `/api/google/status` | `{ account, endpoints, checking, policy, voice, refusal? }`: the credential's own check (never a request to Google), the scopes the grant holds against what the policy needs, the endpoints the policy turns on with their last check, the policy file's `google` block and the voice confirmation's binding. Once per change it sees since the owner's last read (a service newly turned on, the account newly available), it starts the endpoint check under the reader's authority without waiting for it, and answers `checking: true` (#6014). `refusal` is present only on a local server that does nothing the policy says ([contract](integration-contract/http.md#google-settings-additive-4218), #3136). |
| POST | `/api/google/endpoints/check` | Strict `{}`. `{ endpoints }`, one per endpoint, each `answered`, `not_answered` or `refused` with the host's reason code, and for `answered` the allow-listed tools its catalog lacks (`missingTools`, #5599) and of those the ones it lists in a shape the host does not accept (`incompatibleTools`, #5604); one check per host at a time, a second request joining the running one; 409 `google_unavailable` with the credential's reason, sending nothing, while the credential is unavailable, and with `disconnected` or `shutting_down`, keeping nothing, when the disconnect fence or shutdown stopped it. |
| POST | `/api/google/policy` | Strict `{ edit, baseHash }`. The pending review of the complete proposed policy: `{ turn_id, request_id, review }`. Writes nothing. |
| POST | `/api/google/policy/:turnId/:requestId` | Strict `{ approve }`. The proposing owner's one answer: the review's `PolicyChangeReview`; a repeat reads the recorded outcome. |
| POST | `/api/google/training-confirmations/confirm` | Strict `{ recipient, account }`: a voice provider's training confirmation for the policy's account, the row as recorded; refuses a model recipient, another account, and a restricted or disconnected account ([contract](integration-contract/http.md#google-training-confirmations-additive-5127)). |

### Session network grants (#3595)

`GET /api/sessions/:id/network-grants` lists the non-revoked standing (`origin`
or `session`) tainted-destination network grants for the authenticated owner's
session: `{ sessionId, grants }` (`SessionNetworkGrantsResponse`), where each
grant is a `NetworkGrantView` (`grantId`, `scope`, optional `origin`,
`transport`, `scheme`, `host`, `port`, `grantedClasses`, `suspended`,
`createdAt`). Grants from an older history generation and revoked grants are
omitted; grants whose `grantedClasses` no longer cover the session's current
unresolved taint classes, or whose session safety coverage is incomplete
(`coverage.state !== "complete"`), carry `suspended: true`.

A new chat is announced before its catalog row is stored. This read, the
owner's reads of the chat's Google read grants and Google inverses, and its
safety history (`GET /api/sessions/:id/safety`, WS `safety_read`) wait for that
one write, within the 10 s storage budget, and then make every access check
again (#6829). A write that fails or is overdue leaves the usual answer for an
unknown chat; no other chat's or account's read waits for it.

A safety history read also waits, within the same budget, for each write already
submitted that can change what it says or who may read it: the chat's own safety
records, turn bindings, reviews, history adoption and deletion, the end of the
reader's login, and any write whose chat is not known. An overdue one answers
`unavailable`, never the page from before it. A write known to be another chat's
is not waited for (`safetyWritesSettled`,
`packages/ui-server/src/governance/safety-writes.ts`).

`DELETE /api/sessions/:id/network-grants/:grantId` revokes one active grant for
that session, records a `network_grant_revoked` governance event, broadcasts an
updated `network_grants` frame to subscribed connections and answers `200` with
`{ revoked: true, grantId }`. Revocation affects later connections only; already
dispatched connections are not recalled.

Both routes require an authenticated live principal belonging to the session's
account (`401` unauthenticated/revoked, `400` malformed identifier, `404`
unknown/retired session, another account's session (#5939; it was `403`), or
unknown/inactive grant) and return `Cache-Control: no-store`.
