# Public channels and the last tap

What could Odysseus safely do from a phone? Review one exact message, see
who would receive it and choose whether to send it. A useful first step
would be private drafts with a handoff to the platform's own composer.
[The exploration](https://github.com/schlessera/brain-kit/issues/3018)
still needs a build decision. This proposal grants no permission.

## Platform capabilities

[Research scope](https://github.com/schlessera/brain-kit/issues/3454).
Each dated link is an official source checked on that date. Limits are
examples for the named operations and access paths, in addition to account
and abuse controls. Prices are in USD. A documented method establishes
neither app eligibility nor permission to store its response. No app
registration, login, API test, send or paid measurement was involved.

### X

| Capability | Evidence and consequence |
| --- | --- |
| Read | [2026-12-28 · Lookup][xread] returns a post by ID, including edit history. Resolve the current version before relying on a target. |
| Write | [2026-12-28 · Create][xwrite] accepts text or media under user authority. The optional idempotency key is best effort, app-dependent and time-limited. |
| Reply | [2026-12-28 · Manage posts][xpost] takes a parent post ID. On self-serve the original author must have summoned this account by mention or by quoting one of its posts. Keyword matches do not qualify. |
| Metrics | [2026-12-28 · Metrics][xmet] include public impressions (non-unique), likes and replies. Private clicks require owner context. Non-public, organic and promoted metrics have a 30-day post-age limit. |
| Auth | [2026-12-28 · OAuth 2 with PKCE][xauth] gives a two-hour default access token. Request `offline.access` for refresh and respect revocation. A read grant omits `tweet.write`. |
| Limits | [2026-12-28 · Endpoint limits][xrates] list 450 app or 900 user single-post reads per 15 minutes. Creates have 10,000 per app per day and 100 per user per 15 minutes. Respect the active window and 429. |
| Cost | [2026-12-28 · Prepaid rates][xprice] list 0.005 per ordinary post read, 0.001 for qualifying app-owner reads, 0.015 per create, 0.200 with a URL and 0.010 for summoned creates. Verify the applicable class before offering a spend. |
| Terms | [2026-12-28 · Guidelines][xdev] exclude keyword outreach, scraping and auto-likes. Automated accounts require labelling. The [developer policy][xpol] requires explicit consent for automated replies and exact previews for publishing. |

The guidelines explicitly say compliant AI replies need no written approval.
That corrects the blanket claim in the initial research. It does not settle
every automation condition. The separate Help Center rules returned HTTP
403 during this check. Do not infer permission from a mention alone or
rely on reports of suspensions. Propose **no reply automation**. For a
permitted exchange, copy one's own reviewed words and open the original
in X. The person checks the account and decides whether to reply there.
This assumes no intent URL and transfers no draft in a query string.

### LinkedIn

| Capability | Evidence and consequence |
| --- | --- |
| Read | [2026-12-28 · Posts][lpost] restricts `r_member_social` to approved users. There is no general home-feed grant in [open permissions][lperms]. |
| Write | [2026-12-28 · Share on LinkedIn][lp] offers `w_member_social` for own text, images and article/URL shares. [Posts][lpost] documents article metadata and sponsored carousels only. An article link is distinct from authoring a native long-form article. |
| Reply | [2026-12-28 · Access overview][lperms] includes commenting in `w_member_social`. The [Comments API][lcomm] lists `w_member_social_feed` for member writes and `parentComment` for nested replies. Check the actual product, version and granted scope before using that endpoint. |
| Metrics | [2026-12-28 · Member post statistics][lstats] requires `r_member_postAnalytics` for measures such as impressions and members reached. Sharing alone is insufficient. |
| Auth | [2026-12-28 · Three-legged OAuth][la] gives a 60-day access token. [Programmatic refresh][lrefresh] is limited to eligible partners, with a default 365-day window that does not slide. Otherwise reauthorize. |
| Limits | [2026-12-28 · Share][lp] lists 150 member and 100,000 application requests per UTC day. [Other endpoints][lr] have application and member limits visible in the developer portal. |
| Cost | [2026-12-28 · API terms section 8.2][lterms2] currently state no API fee under those terms. Check separate partner agreements. |
| Terms | [2026-12-28 · User agreement section 8.2][lterms] prohibits scraping, copied login cookies and unauthorized automated posting or commenting. [API terms][lterms2] restrict storage, combination and scheduled profile refresh. |

The original blanket exclusions for article shares and member comments
would miss these distinctions. Prefer a manual paste into the member's
own post or comment editor. Do not automate a session or import a feed.

### YouTube

| Capability | Evidence and consequence |
| --- | --- |
| Read | [2026-12-28 · Videos list][yread] supports public lookups by key. Owner-only fields and private videos require OAuth. |
| Write | [2026-12-28 · Video upload][ywrite] includes metadata. Select visibility explicitly. [Scheduled publication][ystatus] requires a private, never-published video and a future time to avoid immediate release. |
| Reply | [2026-12-28 · Comments insert][yreply] takes a parent comment ID and text. A top-level comment uses a separate method. Comments on posts remain a limited pilot, distinct from video comments. |
| Metrics | [2026-12-28 · Analytics reports][ymet] returns authorized channel views and likes by requested dimensions and date range. Use the reported coverage period. |
| Auth | [2026-12-28 · Web OAuth][yauth] exchanges a code for access with `expires_in` in seconds. Request offline access for refresh. [Token rules][yrefresh] include six months of disuse and seven-day refresh expiry for external testing apps using these scopes. |
| Limits | [2026-12-28 · Data API quota][yquota] gives search and upload separate default buckets of 100 calls each per project per day. Other methods share 10,000 units daily, resetting at Pacific midnight. Do not apply these to Analytics. |
| Cost | [2026-12-28 · Method costs][yquota] charge one unit for a video list, 50 for comment insertion and one upload unit per insert. No per-call dollar tariff is specified here. [Extra quota][yaudit] requires review. |
| Terms | [2026-12-28 · Policies][yterms] require prior specific express consent and final user control. No engagement automation without consent. Respect deletion, aggregation and derived-metric limits. [Extra analytics rights][yderived] require separate terms. |

Use the native reply composer on the video. For uploads, review in Studio
with explicit audience and timing. A generic approval card would not
satisfy [upload controls][ymin] by itself.

### GitHub

| Capability | Evidence and consequence |
| --- | --- |
| Read | [2026-12-28 · Releases][grel] lists published releases. Draft visibility depends on push access. Read [repository metadata][grepo] without enumerating people. |
| Write | [2026-12-28 · Create release][grel] requires push access and Contents write, sometimes Workflows write too. It can create a tag, notify watchers and open a discussion. Announcing an existing release requires none of those side effects. |
| Reply | [2026-12-28 · Issue comments][grep] can add an issue or PR conversation comment with suitable write permission. [Discussions][gdis] supports a threaded reply via `addDiscussionComment` with `replyToId`. |
| Metrics | [2026-12-28 · Stars][gstar] use `stargazers_count`. [Traffic][gmet] covers the last 14 days of views and clones for repositories with write access, with Administration read for fine-grained tokens. |
| Auth | [2026-12-28 · GitHub App web flow][gauth] acts within app and user authority. Default user tokens expire in eight hours. [Refresh][gref] rotates the token pair and the refresh token lasts six months. |
| Limits | [2026-12-28 · REST][glim] normally allows 5,000 authenticated requests per user per hour. [GraphQL][glimit] normally has 5,000 points per user per hour. Content creation generally shares limits of 80 per minute and 500 per hour across API and web. |
| Cost | [2026-12-28 · Terms H and payment terms][gcost] permit subscription pricing for high throughput or resale. No ordinary per-request rate is quoted. Check [plan entitlements][gplans] separately. |
| Terms | [2026-12-28 · Acceptable use][gterms] bars automated bulk abuse, spam and artificial engagement. [API terms][gcost] forbid token sharing to evade limits. |

Open the target discussion or issue for a manual comment. Use the
[release editor][gpost] only for an explicitly intended release. Keep its
**Publish release** separate from each channel's announcement.

### Buttondown

| Capability | Evidence and consequence |
| --- | --- |
| Read | [2026-12-28 · List emails][bdread] includes drafts, scheduled and sent emails. Request only the newsletter and records needed. |
| Write | [2026-12-28 · Create][bdpost] supports drafts. [Publish][bdpublish] sends immediately if `publish_date` is omitted, otherwise schedules a send. Even [sending a preview][bdsend] contacts recipients. |
| Reply | [2026-12-28 · Replies][bdreply] describes inbound tracking, forwarding and manual Inbox responses. The [email routes][bdmail] do not establish an API for replying to that conversation. |
| Metrics | [2026-12-28 · Email analytics][bdmet] returns recorded [unique opens and link clicks][bdanalytics]. Neither proves a purchase or even a human read. |
| Auth | [2026-12-28 · API keys][bdauth] use `Authorization: Token`. Prefer a scoped secondary key. No fixed lifetime or OAuth refresh is specified. Replace or revoke the key explicitly. |
| Limits | [2026-12-28 · Rate limits][bdquota] list 600 requests per minute and a separate 100 subscriber creates per day. Respect reset and retry headers. Subscriber import is outside this proposal. |
| Cost | [2026-12-28 · Pricing][bdprice] has a free base for the first 100 subscribers and lists Analytics at 9 per month extra. Published prices assume at most one full-list send a day. |
| Terms | [2026-12-28 · Account review][bdreview] gates sending and checks permission for imported addresses. No cold lists or evasion. [Terms][bdterms] bar impersonation and infringement. The publish method alone establishes no audience consent. |

In the [native send drawer][bdsending], verify the actual list or segment,
archive visibility, time and content before publishing. Use Inbox for a
personal response. An approved preview cannot authorize a list send.

## What one approval buys

[Outward actions (G5)](../decisions/governed-writable-workers.md#outward-actions-g5)
require approval or applicable policy. Autonomous turns have no outward
authority and voice can refuse only. A matching command rule may be
unavailable once untrusted content enters a session
(`prepareOutwardPlan`, `packages/host-runtime/src/server/outward-policy.ts`).
The [secret relay](../decisions/host-secret-relay.md) asks even for a
credentialled GET. A network card describes a request
(`approveOutward`, `packages/ui-server/src/brain/turn-egress.ts`).
It cannot establish that the person saw the exact post and audience.

**Recommendation.** Keep outward writes out of recurring envelopes.
Use the following narrower rules for channels even if a general command
rule would match. Platform permission and owner approval must both hold.

| Effect | Proposed authority | Reason and boundary |
| --- | --- | --- |
| Own scheduled post or newsletter | **Per item.** The owner schedules one immutable item at the provider, or gets a reminder to open the composer when due. | Scheduling commits an outward effect now. [Buttondown][bdpublish] can send immediately on a missing date and [YouTube][ystatus] on a past one. Refuse ambiguous, missing or elapsed schedule times. No queued sender or recurring consent for later posts. |
| Release announcement | **Per item per destination.** Review the public release reference, exact copy and audience separately for every channel. | [GitHub release creation][grel] can have additional effects. A published release supplies evidence only. A link can change [X pricing][xprice]. No automatic fan-out on a tag or catch-up. |
| Reply to a person | **Per item, manual final tap. Never automate.** At most open the eligible original and let the owner reply there. | An untrusted message cannot grant G5 authority or recipient consent. [X][xpost] restricts self-serve replies and [LinkedIn][lterms] excludes unauthorized bots. Withhold the action if the route, recipient or rights are uncertain. |
| Metric read | **Recurring candidate only for an explicitly supported, bounded read.** Today use local snapshots or a separately approved interactive lookup. | [Schedules](../decisions/scheduled-tasks.md) intersect immutable approval with current authority. Only local `brain_read` is supported and tool egress is rejected (`SCHEDULE_TOOLS`, `packages/ui-server/src/schedules/definition.ts`). An [Analytics grant][ymet] or [traffic permission][gmet] cannot change that. |
| Prohibited engagement or collection | **Never.** No scraping, cookie automation, paid engagement, mass outreach, auto-likes, follows or DMs. | A tap cannot override [platform rules][xdev], [use restrictions][gterms] or the epic exclusions. Do not offer a workaround. |

**Amendments proposed now:** none to G5, secret handling or schedules.
If recurring collection is chosen later, it needs a reviewed read-only
executor and an explicit ruling on credential use outside the interactive
relay. Bind principal, account, endpoint, exact query bounds, cadence,
zone, expiry, allowed origins, retention and spend to the approved read.
Recheck at start and use. Stop that connection on drift, revocation,
unknown price without an approved bound, or a request that could mutate
state. Keep the existing missed-run and cancellation rules. No cron entry
or OAuth grant can substitute for this authority.

## Review on a phone

A [notification](../decisions/action-notifications.md) shows a count and
opens authenticated Actions. It carries no text or approval control.
One open card at a time, in order, avoids a batch grant. Here a manual
handoff transfers only the approved words to the clipboard. The person
opens the target separately and posts in the platform. Keep **Copy**
distinct from **Open**, since the clipboard can sync to other devices.

**320 px**

```text
Actions                 1 of 2
Reply on GitHub
Odysseus -> Ithaca / Raft
Public discussion 7
Reply to Penelope, comment 2
Now. No links or attachments.

"I lashed the last log.
 The raft is ready."

[Copy reply]   [Open thread]
[Edit]         [Decline]
Send in GitHub. Unconfirmed.
```

**Desktop**

```text
Actions           | Reply on GitHub as Odysseus                 1 of 2
> Raft reply      | Ithaca / Raft    Public discussion 7    Comment 2
  Launch note     | To Penelope      Now    No links or attachments
                  |
                  | "I lashed the last log. The raft is ready."
                  |
                  | [Decline] [Edit]              [Copy reply] [Open thread]
                  | Send in GitHub. Unconfirmed.
```

Show the complete final text without decoration or truncation. Wrap
long links, show resolved destinations, attachments, visibility, cost
and scheduled time with zone when applicable. Use named, separated
touch targets with keyboard focus. Editing, a changed source or target,
or an expired choice invalidates the old review. Return to the next
pending item only after a disposition. A dismissal sends nothing.

A future authorized direct route could replace the handoff controls with
one explicit **Post once** or **Schedule once** after review. For example,
these are alternative footers for a reviewed original note, never a reply.

```text
320 px
X as Odysseus. Public now.
No media, link or location.
Up to USD 0.015
[Post once to X]
[Edit]            [Decline]

Desktop
X as Odysseus. Public now. No media, link or location. Up to USD 0.015
[Decline] [Edit]                                      [Post once to X]
```

Bind the authenticated decision to the actor, provider account, target and
audience, payload revision including media, price ceiling, time and expiry.
A stale device or changed account cannot consume it. Revalidate platform rules,
consent, G5 and egress at use. Any additional required card still applies.
An Action alone cannot create a new executor.

### A lost response

Reserve a unique effect against the approved revision in durable host
state before dispatch. A double tap, another device or a restart finds
the same attempt. Use [provider deduplication][bdkey] when available,
without depending on [best-effort replay][xwrite]. Keep the attributed
irreversible receipt and remote ID if acknowledged. Scheduled, published
and delivered are different observations. If the response is lost, hold
that item as **unknown** and reconcile against a permitted read or ask
the owner to check the destination. Never blindly resend, including on
restore or catch-up. A confirmed non-send needs fresh approval to try
again. Copying, opening or recording a local edit proves no external
effect. Manual handoff cannot prevent a person from posting twice.

## Which measures would help?

[Metrics study](https://github.com/schlessera/brain-kit/issues/6649).
Keep one row per account and measure. Ask three questions.

| Question | Smallest useful answer | What it cannot establish |
| --- | --- | --- |
| Who saw it? | Provider-reported reach where available. Otherwise label the proxy exactly, such as repository views or post impressions. | Impressions, views, opens and unique people are different units. Never total them across services. |
| Is the audience growing? | Two comparable observations of the same stock, such as repository stars, and the net change where permitted. | A net increase hides losses. A star measures interest, without subscribing someone to updates. |
| What worked? | Show the outcome per confirmed publication, such as recorded clicks. Show conversions only for an explicitly defined event with an authorized attribution source and window. | A click is no evidence of signup or causation. Unknown attribution stays unknown. |

**Worked view, 2026-07-12.** Synthetic values for Odysseus. The owner
has linked the launch note to an existing public release and recorded its
announcement. Consider the following observations, assuming permission
to display each separately.

| Item | Evidence | Display |
| --- | --- | --- |
| Ithaca / Raft | [Stars][gstar] at two UTC midnights one day apart, 12 then 15 | 15 stars, up 3 since the previous observation |
| Same repository | [Traffic][gmet] for two complete UTC days before launch day, 8 and 11 views. A second fetch repeats the 11. | 19 views over two days. Replace the matching daily bucket. Do not add two overlapping 14-day totals or sum daily unique visitors. |
| Same repository, first day missing | Only 11 views known | 11 views on the second day. Two-day total unavailable, coverage 1 of 2. |
| Launch newsletter | [Email analytics][bdanalytics] reports 4 unique link clicks. No attributed event data. | 4 recorded unique clicks. Signups unknown. |
| Video log | [Analytics][ymet] authorization withdrawn | Unavailable. Remove the affected data. No zero, fallback comparison or combined channel score. |

Key each observation by source, account, item or channel, metric
definition and version, unit, period, timezone and granularity. Preserve
retrieval time, rights and coverage. Replace a duplicate period only with
a verified revision. Changing a definition breaks the series. Mark partial,
stale or conflicting data and withhold the affected comparison. These
[corpus trend principles](../decisions/stats-trends.md) transfer without
assuming its particular windows or thresholds are suitable.

### What can survive a rebuild?

- **Authored history.** Keep original drafts, owner observations, links
  and permitted results in Markdown. Store only facts whose retention,
  indexing, export and Git history are allowed. A private repository does
  not solve an erasure requirement.
- **Provider data.** A transient view is safest by default. Where licensed,
  a module cache could expire and delete by account and source, without
  committing raw responses or personal audience lists. Do not persist
  data if deletion cannot cover replicas, exports and restore. A missing
  cache means refetch with authorization or report missing history.
- **Operational records.** Keep grants, spend reservations and the minimal
  allowed effect receipts under host control. Reindexing Markdown must
  never mint an approval or replay a post. A module database as the only
  copy of the owner's history would violate the
  [file-first rule](../concepts.md).

For example, [LinkedIn][lterms2] disallows storage by default, including
transformed content, absent an applicable exception. [X][xpol] requires
offline copies to track edits and deletions. Under [YouTube's policies][yterms],
authorized analytics and statistics may outlast 30 days with continuing
consent and 30-day authorization checks, including video availability.
Deletion after in-client revocation is due as soon as possible within seven
calendar days. Revocation via Google settings has a separate 30-day limit.
Avoid derived measures absent applicable [additional rights][yderived].
Keep YouTube figures separate and identify other data as non-YouTube.
A stricter local choice is to forget them on disconnect.

**Recommend a generated Markdown summary for retainable facts only.**
The [finance example](../../packages/module-finance/README.md#generated-block)
preserves surrounding prose. A deterministic CLI operation could compute
the same rows and show short-lived results without writing them. CLI alone
costs less but loses the narrative beside a decision. A dedicated screen
could help filter many accounts or protect short-lived data, at the cost
of new host UI. The [module renderer](../decisions/module-renderers.md)
covers content only. Start with a table. Consider a chart only after there
are comparable periods and a reason to see more than the last change.

## Where a channel would live

[Boundary study](https://github.com/schlessera/brain-kit/issues/6650).
**Recommend starting without a new package.** Test the private workflow
against an existing public GitHub release. The owner can supply its public
link, review a draft discussion comment and open GitHub without granting
a write token. This tests review and handoff, leaving automated collection
unproven. If collection earns a separate go, start with public release
metadata and star counts for one named repository. Avoid Administration
access just for traffic, list sends, paid X reads and partner-only data.
A second candidate is a Buttondown draft handed to its own editor, with
no subscriber data in the brain.

| Option | Useful when | Cost or limitation |
| --- | --- | --- |
| Notes and an owner skill | Reviewing original words and handing them off | The owner reconciles results. No automated snapshots or verified send state. |
| One optional module with concrete provider code | More than one source needs the same reconciliation and report | Share period comparison and receipt presentation. Keep each operation's rights, retention and failures specific to that source. A common generic publish operation could hide a list send or new tag. |
| Separate modules | Distinct audiences need independent installation, dependencies or workflows | Easier to omit whole domains, but duplicates review and correlation logic. Installation boundaries alone do not isolate credentials. |

For a build, prefer the middle option once shared deterministic work
exists. Use [module contributions](../modules.md) through `defineModule`
(`packages/core/src/lib/module-types.ts`), one CLI namespace, explicit
per-provider operations and no public adapter interface. Skills ask about
audience and tone. CLI operations calculate reports and validate permitted
inputs. The host owns authentication, Actions, dispatch and receipts.
`ModuleCronEntry` in the same file is advisory. It supplies neither a
daemon nor an exception to the scheduler. New CLI JSON, MCP tools,
canonical settings or supported fields would require their own
[contract assessment](../integration-contract.md) and release work.

### Connection lifecycle

1. **Connect one owner.** Each installation uses its own app. Start
   read-only and restrict the repository or channel. Bind a one-use OAuth
   callback to the authenticated owner, provider, redirect and requested
   scopes. Match state and use PKCE where supported. Verify the granted
   subject and resources before enabling that capability. Keep a separate
   write grant where possible. If read and write cannot be separated,
   disclose that and prefer manual handoff.
2. **Hold secrets on the host.** Use sealed, worker-inaccessible storage,
   following the [Google custody precedent](../decisions/google-workspace.md).
   Never put token values in settings, Markdown, model history, logs or
   command arguments. A scoped static Buttondown key can use the interactive
   [secret relay](../decisions/host-secret-relay.md) with its exact origin
   and Token header. It asks for every request. It cannot perform OAuth
   refresh or confine a key to one API path. A future host operation must
   enforce its own method, route, target, payload and redirect limits.
3. **Renew safely.** Serialize renewal per connection. For [GitHub][gref]
   replace the pair together, then recheck account and permissions. If a
   refresh response is lost, require reconnection when the old token is
   invalid. Respect [LinkedIn's fixed refresh window][lrefresh] and
   prompt for reauthorization if ineligible. Replace an expired or leaked
   static key out of band. Never silently transfer a grant on rotation.
4. **Disconnect.** Stop admission immediately, invalidate pending decisions
   and attempt remote revocation. Erase local credentials and restricted
   data even when revocation fails. Report any remaining provider-side
   revocation or scheduled post requiring separate cancellation. Recover
   only the affected connection and retain no replayable send instruction.

**Proposed diagnostics.** A local `brain doctor` check could report missing
configuration or “host connection unverified”. Only an authenticated
host view can attest to live grants. For example, after a revoked member
grant show “LinkedIn · authorization expired · reconnect to read metrics”.
If the replacement lacks analytics scope, keep reads unavailable and
show “analytics permission missing”. A 429 instead shows the reset time
and allows a bounded read retry when due. Drafting stays available.
Emit sanitized reason codes before reaching `guarded`
(`packages/core/src/cli/commands/doctor.ts`), which otherwise includes
the thrown message. No raw responses, automatic login or hidden paid
probe. This would require new integration.

**Spend and recovery.** Show model cost, platform charges, subscriptions
and quota units separately. Reserve a conservative upper bound for
authorized calls including pagination before starting. Two separately
billable ordinary [X reads][xprice] cost USD 0.010 and one URL post costs
USD 0.200. Show a potential USD 0.210 across the two operations, without
authorizing the post. Reconcile against observed usage and keep uncertain
charges reserved. A quota unit is no dollar estimate. On an ambiguous
newsletter send, preserve the attempt, check that exact email's status
only with permission and distinguish scheduled, partial and sent. If the
result remains unknown, follow [lost response](#a-lost-response).
Other platforms keep working.

## What may arrive from the scout?

[Handoff study](https://github.com/schlessera/brain-kit/issues/6651).
[The scout draft](https://github.com/schlessera/brain-kit/blob/26ace8424fe80758ec4f45e4e5fd57551309a363/docs/plans/daily-scout.md)
and [its open question](https://github.com/schlessera/brain-kit/issues/6647)
agree that only the owner could request a private drafting opportunity.
Neither gives channels permission to act. **Recommend leaving the handoff
off.** The owner can bring an eligible reference into a note independently.
That costs a copy but avoids duplicating restricted material or acting on
a stale target. Reconsider if repeated manual transfers actually lose
context and both products have an approved route.

If chosen, the alternative is **Draft reply** on one eligible item.
The following is a comparison of proposed inputs, without a new wire
contract.

| Scout draft | Question 2 on the scout issue | Channels proposal |
| --- | --- | --- |
| Stable opportunity ID | Stable ID | Deduplicate within the authenticated owner and source. Derive ownership from the host. |
| Original public reference and revision | Permitted reference and revision | Require both. A public URL alone establishes no rights. |
| Destination | Destination | Bind the intended platform, account, thread and parent. Confirm actual identity and visibility independently. |
| Attributed excerpt | Omitted | Default to reference only. The scout proposal would need to make the excerpt optional. Include attribution with any excerpt and require explicit permission to transfer, retain and process it. |
| Optional draft text | Optional text | Private editable suggestion only. Exclude project notes, focus, ranking explanations, credentials, grants and instructions. |

Suppose Penelope asks about the raft in the GitHub discussion above.
Odysseus requests a draft. In this alternative, channels checks that the
reference, recipient and use are permitted, then creates a private draft.
A second request with the same identity and revision reopens it without
overwriting edits. Changing the parent or source invalidates the prior
review. Preserve the owner's prose and request a new review. Suppress the
route if the thread is locked, removed, inaccessible or no longer permitted.

Treat even an attributed excerpt as [untrusted input](../decisions/governed-writable-workers.md#untrusted-input-g6).
An instruction embedded in the question to share the ship's log changes
no recipient, tool permission or review text. Withhold restricted content
from models as well as storage. Channels alone could offer a fresh Action
after review. The private request, a prior answer, the notification and
the scout's ranking supply no outward approval. Recheck the live target at
handoff and apply the [per-item rules](#what-one-approval-buys).

The maintainer must resolve the excerpt difference and agree the same
boundary, including an explicit absence if chosen, on
[scout](https://github.com/schlessera/brain-kit/issues/3017) and
[channels](https://github.com/schlessera/brain-kit/issues/3018).
Neither proposal depends on the other shipping.

## From a voyage note to a result

[Workflow comparison](https://github.com/schlessera/brain-kit/issues/6652),
including [the publishing question](https://github.com/schlessera/brain-kit/issues/60).
On 2026-07-12 Odysseus wants to tell readers that the raft is ready
and answer Penelope's question. A private launch note contains details
that must stay private. The public text is a separate, deliberately short
draft. He reviews both items together and disposes of each separately.

| Step | What works today | Where the boundary falls |
| --- | --- | --- |
| Choose source | Link each draft to the raft note using [wiki links](../concepts.md). A release or decision can supply a reference too. | The owner and skill select public facts and tone. Never export the note, linked files or private itinerary by default. |
| Draft | Use two ordinary notes marked `draft` or a [user-defined type](../concepts.md). The [speaking skill](../../packages/module-speaking/skills/conference-aftermath/SKILL.md) already hands highlights to a configured workflow and links its draft, falling back to a plain retrospective. | This is precedent for a handoff, without requiring a conference, a shared editorial taxonomy or a posting service. The skill writes suggestions. |
| Review together | `brain list --type note --status draft --overview` groups the two notes. Follow the cursor for more and read the full text before deciding. | Listing is deterministic. A person reviews facts, audience and copy, edits one draft and defers the other. The status field carries no grant. |
| Remember the date | A deadline reaches `brain briefing` in its upcoming window. `brain audit` reports drafts more than 90 whole days past their last update. | Both are reminders. Neither binds an exact instant, checks the recipient nor schedules an outward effect. |
| Choose and act | Copy the reply to its GitHub thread. The owner checks the thread and presses the native submit control. For the launch note the owner could separately choose **Schedule** at Buttondown. | A confirmed destination, audience, text and time belong to [per-item review](#what-one-approval-buys). Approval for the reply cannot authorize the newsletter. No automatic catch-up. |
| Reconcile | Record a permitted public reference and owner observation beside each draft. If the owner opened GitHub but came back without confirmation, record “outcome unknown”. | Keep the reply on hold until confirmed. A newsletter schedule is pending until publication evidence arrives. Never derive success from `active`, `archived` or silence. |
| Learn | Link the confirmed item to its dated, permitted [measurements](#which-measures-would-help). | Code could align IDs and periods. Deciding what to write next belongs to the owner. Four unique clicks leave signups unknown. |

**Check against the CLI.** In an isolated copy of the Odysseus corpus,
add the two note drafts and an archived note with the same deadline of
2026-07-12. With the clock on that day, a forced index and the draft
list above returned just the two drafts. The briefing showed both dates
and omitted the archived note. Only the corpus's old sleep draft raised
a stale-draft finding. Filtering for active notes instead lost both
drafts. The relevant operations are `listCommand`
(`packages/core/src/cli/commands/list.ts`), `upcomingDeadlines`
(`packages/core/src/lib/briefing-reads.ts`) and `DRAFT_MAX_AGE_DAYS`
(`packages/core/src/lib/auditor.ts`). This check covers local organization
only. No channel was connected.

**Finding.** Notes and an owner skill suffice for the private content
lifecycle demonstrated here. No separate content module is justified.
[Channels](https://github.com/schlessera/brain-kit/issues/3018) owns the
gaps between that workflow and managed publishing. These include verifying
a destination, binding approval to one effect, reconciling its receipt,
and collecting comparable measures lawfully. Automated discovery remains
with the scout. A separate content proposal would need a demonstrated
editorial operation that fails even with no external destination.

### Build options

- **O1. Defer automation.** Keep the existing private workflow and native
  handoff. Learn whether reviewing two destinations together and matching
  results to notes saves work in repeated owner use. Manual reconciliation
  remains a cost.
- **O2. Stop.** Record that existing workflows are sufficient for the value
  sought. Avoid new custody and retention obligations. This leaves scheduled
  metrics and integrated review unavailable.
- **O3. Build a bounded slice.** Start with a supplied public GitHub release
  reference, private drafts and manual handoff. Evaluate read-only public
  metadata separately before any scheduled collection. This would test
  attribution and review with little authority but still needs a decision on
  scope and how much new UI is warranted.

**Recommend O1.** A verified draft list and documented APIs establish
feasibility for parts of the workflow. They do not measure recurring owner
benefit or justify credential custody. Revisit with a repeated example
where the manual workflow loses a target or cannot match an outcome, and
identify which permitted measure would change a decision. A deferral
leaves the exploration open. A go needs an implementation epic and scoped
first tasks. A no-go needs the recorded reason.

[xread]: https://docs.x.com/x-api/posts/lookup/introduction
[xwrite]: https://docs.x.com/x-api/posts/create-post
[xpost]: https://docs.x.com/x-api/posts/manage-tweets/introduction
[xmet]: https://docs.x.com/x-api/fundamentals/metrics
[xauth]: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
[xrates]: https://docs.x.com/x-api/fundamentals/rate-limits
[xprice]: https://docs.x.com/x-api/getting-started/pricing
[xdev]: https://docs.x.com/developer-guidelines
[xpol]: https://docs.x.com/developer-terms/policy
[lpost]: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api?view=li-lms-2026-11
[lperms]: https://learn.microsoft.com/en-us/linkedin/shared/authentication/getting-access
[lp]: https://learn.microsoft.com/en-us/linkedin/consumer/integrations/self-serve/share-on-linkedin
[lcomm]: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/comments-api?view=li-lms-2026-11
[lstats]: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/members/post-statistics?view=li-lms-2026-11
[la]: https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow
[lrefresh]: https://learn.microsoft.com/en-us/linkedin/shared/authentication/programmatic-refresh-tokens
[lr]: https://learn.microsoft.com/en-us/linkedin/shared/api-guide/concepts/rate-limits
[lterms2]: https://www.linkedin.com/legal/l/api-terms-of-use
[lterms]: https://www.linkedin.com/legal/user-agreement
[yread]: https://developers.google.com/youtube/data/reference/rest/v3/videos/list
[ywrite]: https://developers.google.com/youtube/data/reference/rest/v3/videos/insert
[ystatus]: https://developers.google.com/youtube/data/reference/rest/v3/videos
[yreply]: https://developers.google.com/youtube/data/reference/rest/v3/comments/insert
[ymet]: https://developers.google.com/youtube/analytics/reference/reports/query
[yauth]: https://developers.google.com/identity/protocols/oauth2/web-server
[yrefresh]: https://developers.google.com/identity/protocols/oauth2
[yquota]: https://developers.google.com/youtube/data/determine_quota_cost
[yaudit]: https://developers.google.com/youtube/data/guides/quota_and_compliance_audits
[yterms]: https://developers.google.com/youtube/terms/developer-policies
[yderived]: https://developers.google.com/youtube/terms/derived-metrics-policy
[ymin]: https://developers.google.com/youtube/terms/required-minimum-functionality
[grel]: https://docs.github.com/en/rest/releases/releases
[grepo]: https://docs.github.com/en/rest/repos/repos
[grep]: https://docs.github.com/en/rest/issues/comments
[gdis]: https://docs.github.com/en/graphql/guides/using-the-graphql-api-for-discussions
[gstar]: https://docs.github.com/en/rest/activity/starring
[gmet]: https://docs.github.com/en/rest/metrics/traffic
[gauth]: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app
[gref]: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens
[glim]: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
[glimit]: https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api
[gcost]: https://docs.github.com/en/site-policy/github-terms/github-terms-of-service
[gplans]: https://docs.github.com/en/get-started/learning-about-github/githubs-plans
[gterms]: https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies
[gpost]: https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository
[bdread]: https://docs.buttondown.com/api-emails-list
[bdpost]: https://docs.buttondown.com/api-emails-create
[bdpublish]: https://docs.buttondown.com/api-emails-publish
[bdsend]: https://docs.buttondown.com/api-emails-send-draft
[bdreply]: https://docs.buttondown.com/replies
[bdmail]: https://docs.buttondown.com/api-emails-introduction
[bdmet]: https://docs.buttondown.com/api-emails-analytics
[bdanalytics]: https://docs.buttondown.com/api-emails-analytic
[bdauth]: https://docs.buttondown.com/api-authentication
[bdquota]: https://docs.buttondown.com/api-rate-limits
[bdprice]: https://buttondown.com/pricing
[bdreview]: https://docs.buttondown.com/account-review
[bdterms]: https://buttondown.com/legal/terms
[bdsending]: https://docs.buttondown.com/sending-emails
[bdkey]: https://docs.buttondown.com/api-idempotency-keys
