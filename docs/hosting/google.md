# Google tools

A hosted turn reads and changes the owner's Gmail through six host tools:
`brain_google_gmail_search`, `brain_google_gmail_read`,
`brain_google_gmail_modify`, `brain_google_gmail_draft`,
`brain_google_gmail_send` and `brain_google_gmail_trash`. The host holds the
credential and calls Google's Workspace MCP servers itself. Workers never get a
Google credential, the token file or its key, so nothing a turn runs in its
shell can act as you on Google. Start a new chat to use Calendar after an
upgrade. Existing chats keep their original tools. With `calendar` in `google.services`,
`brain_google_calendar_read` can list calendars and events, search the primary
calendar, read one event and check availability. With `brain google connect --write`,
`brain_google_calendar_event` can create, edit or cancel an event, and
`brain_google_calendar_respond` can answer an invitation on primary.
Use non-recurring events without attachments or conferencing. Guests may
see an event even when you choose no email, the default. Check the guests
and notification choice separately.
The host cannot verify who else can see your calendar. Review every
change on its own card. The host checks the entire event after approval,
but a change from another client could still race the final request.
If the outcome is uncertain, check Calendar before trying again. An
eligible journal entry can propose a [separate change](../decisions/calendar-write-approval.md)
to remove the new event or restore edited fields for seven days. Changes
with guests, public visibility, cancellations and replies have no such
option. A second change cannot recall a notification.
A Calendar read needs the same owner and model
recipient confirmation as a mail read. Google may ask for approval on each
page and for each calendar used to derive busy intervals.

The Calendar endpoint is `https://calendarmcp.googleapis.com/mcp/v1`.
Settings checks it independently of Gmail. The host requires
`calendar.calendarlist.readonly` for the calendar list, `calendar.events.readonly`
for lists, searches, event detail and busy intervals, and
`calendar.events.freebusy` for suggested slots, or a grant Google accepts
for the same read. A missing scope blocks that read before any request.

Structured results use chat-specific handles. Only content views expose
third-party text to the model. The host keeps the underlying identifiers
and bounded event titles and start times in the UI database for the chat's
approval cards. Reading an event again refreshes its title and start for
later cards in that chat. Deleting a chat clears its handles. Disconnect clears them
even for chats you keep. Partial coverage cannot establish free time.
If Google requests a read during a compensating change, the host uses only
a separate session grant for reading event details in this chat. Without
one, open the event through the chat, choose to allow the read for this
session and review the proposed change again. A new chat receives the
current Calendar instructions. Older chats keep their original tools and
instructions.
See [Calendar tools](../integration-contract/mcp.md#host-calendar-tools-additive-0460-4222).

The tools serve the brain's owner only: an owner login in `password` mode, or
the host's single user in `tailscale` and `none` modes. A delegated agent, a
system principal and an upstream user of `proxy` mode are not the Google owner,
and the tools refuse them (`googlePrincipalKind`,
`packages/ui-server/src/google/authority.ts`).

**Proxy mode has no Google owner.** Under `AUTH_MODE=proxy` each upstream user
is its own account, whatever name your proxy gives it, so nobody holds the
owner's Google role, and the host has no owner identity to bind a Google
connection to. There no request and no WebSocket message lets an upstream
user act as the Google owner or reach Google: the Google tools refuse every
turn, Settings shows no Google section, and the Google routes, disconnect
included, answer 403. A route can answer 400 or 404 first when a request's
ids or chat are wrong; none succeeds
([the contract](../integration-contract/http.md#no-google-owner-under-proxy-auth)).
This release gives proxy mode no Google owner: to connect Google, run the host
in `password`, `tailscale` or `none` mode.

The rules behind this page are in [the decision record](../decisions/google-workspace.md).
The exact behaviour is in the integration contract:
[the tools](../integration-contract/mcp.md#host-gmail-tools-additive-0460-4207),
[disconnect](../integration-contract/http.md#google-disconnect) and
[the `brain google` commands](../integration-contract/cli.md#google-commands-additive-0460-4208).

You need:

- one Google account whose enabled services the brain may use (one account per host);
- a Google Cloud project you control;
- a shell on the host, as the user the server runs as, with the `brain` CLI
  your content repo pins;
- the brain's governance policy, `context/policies/governance.md`.

Setting up takes the shell. After that, the owner runs Google from the app's
**Settings › Accounts › Google** (on a phone, under External services): the
connected account and its scopes, the endpoint check, the policy controls,
the remembered approvals, the training confirmations and disconnect. The
section shows only to the Google owner (`GoogleSection`,
`packages/ui-react/src/components/settings/google-section.tsx`).

## Google Cloud: project, services and OAuth client

1. **A project.** Use a Google Cloud project you own. Google's personal-mode
   onboarding turns on the services in step 2 itself; otherwise do step 2 by
   hand.
2. **The services.** The project enables Google's Gmail and Calendar MCP
   services and the product APIs behind them:

   ```sh
   gcloud services enable gmailmcp.googleapis.com calendarmcp.googleapis.com \
     gmail.googleapis.com calendar-json.googleapis.com --project=PROJECT_ID
   ```

   Enable the services for the endpoints you use.
3. **A Desktop OAuth client, flagged for an agent.** Create an OAuth client of
   type **Desktop app** and tick **Use this client for an AI-powered agent**.
   Without the flag, Google refuses the client's requests with a generic
   `invalid token` error
   ([configuration guide](https://developers.google.com/workspace/guides/configure-mcp-servers)),
   which looks like a bad token rather than a missing flag. A client created
   in personal mode works only for your own Google account and, by that guide,
   needs no app verification or separate consent-screen setup. Download the
   client's JSON file.
4. **The consent screen and how long a grant lasts.** A consent screen in
   **Testing** status issues refresh tokens that expire seven days after
   consent ([Google Cloud help](https://support.google.com/cloud/answer/15549945)).
   Whether that rule applies to a personal-mode client has not been checked,
   and neither has how long a personal-mode refresh token lives: read Google's
   rule and assume it can apply. If your client has its own consent screen,
   move it to **In production**. Gmail's scopes are restricted scopes, so what
   Google asks of a production app that uses them is Google's to say. A Google
   Workspace owner can make the client **Internal** instead, which only
   accounts of that Workspace organisation can use.

When a refresh token expires, Google refuses its refresh the way it refuses
revoked access, and brain-kit cannot tell the two apart: the account is
restricted until you connect again ([Revocation](#revocation-and-an-expired-grant)).

## The host: the credential home and its key

1. **Create the Google home.** It holds the token file. It must exist before
   the server starts, as a directory with mode 0700 owned by the user the
   server runs as, below directories only that user or root can change, and
   outside the brain, the database directory, the temp areas (`/tmp`,
   `/var/tmp`, `/dev/shm`, `TMPDIR`), the server user's `HOME` and the system
   paths workers see:

   ```sh
   sudo install -d -m 0700 -o SERVER_USER -g SERVER_USER /var/lib/brain-google
   ```

2. **Generate the key** the token file is encrypted with (at least 32
   characters), and keep it in your secret store:

   ```sh
   openssl rand -base64 32
   ```

3. **Set both** in the server's environment:
   `BRAIN_UI_GOOGLE_HOME=/var/lib/brain-google` and
   `BRAIN_UI_GOOGLE_TOKEN_KEY` set to the key. The Google ledger, which keeps
   remembered approvals and sent-message digests, lives beside the UI database
   unless you set `BRAIN_GOOGLE_LEDGER` to another absolute path outside every
   brain. Restart the server (recreate its container). Without
   `BRAIN_UI_GOOGLE_HOME` a new chat does not list the Gmail and Calendar
   tools at all, and a chat keeps the tools it started with: a chat from
   before the restart never gains them, so start a new chat.

In a container, the home must be on a persistent volume mounted where the
server sees it, or a recreated container loses the token.
[Containers](#containers) works through one such setup.

The server checks the home on first use and on every use after that, never at
boot. A home that fails a check, a missing key or one shorter than 32
characters makes the Google tools answer `unavailable` with the reason, and the
server boots and serves chats as usual. A home created, replaced or moved after
the server started is refused until a restart. The
[server's environment reference](../../packages/ui-server/README.md#environment)
lists every placement rule.

What keeps the credential on the host:

- **The token file** (`token.enc`) holds the refresh token, the OAuth client and
  the connected account's identity, encrypted with AES-256-GCM under a key
  scrypt derives from `BRAIN_UI_GOOGLE_TOKEN_KEY` (`sealGoogleToken`,
  `packages/common/src/google/token/envelope.ts`). It is mode 0600 and written
  atomically. The access token stays in the server's memory and lasts about an
  hour.
- **Host-only settings.** `BRAIN_UI_GOOGLE_HOME`, `BRAIN_UI_GOOGLE_TOKEN_KEY`
  and `BRAIN_GOOGLE_LEDGER` never reach a subprocess, and every
  `BRAIN_UI_GOOGLE_*` and `BRAIN_GOOGLE_*` name is stripped from every
  subprocess audience (`HOST_ONLY_SECRET_ENV`,
  `packages/ui-sdk/src/server/subprocess-env.ts`). No operator setting can pass
  one to an agent, a cron job or the brain CLI the server runs.
- **Worker views.** A worker's filesystem view masks the home, or is built
  behind a directory on the home's path that the separate worker identity
  cannot search, on a filesystem whose kernel enforces that: such a view has
  no mask over the home and needs none while that directory keeps the
  identity out. Who may search a directory comes from its access ACL where it
  has one (its owning group's entry, or the identity's own), not from its
  mode bits alone. The home's check refuses while a view built behind a
  directory that no longer keeps the identity out still runs
  (`home_barrier_lapsed`; `checkGoogleHome`,
  `packages/ui-server/src/google/home.ts`;
  [maintenance workers](agent-workers.md#maintenance-workers-the-server-never-runs-the-brains-code-1648)). A worker that
  reaches Google's hosts directly holds no token, so it reaches them
  unauthenticated, and only if a Network card allows the connection.

Encryption protects a copied file, not a running host: anyone who can read the
token file and the key can act within the granted scopes. Keep the key out of
the home and out of any backup of the home.

### Containers

A worked example. The server runs in a container as uid 1000, with one
persistent volume mounted at `/srv/brain`: the brain is `/srv/brain/brain`,
the UI database `DB_PATH=/srv/brain/data/ui.db`, and the container sets the
server user's `HOME` to `/srv/brain/data/home`. On the host, the volume's
directory is `VOLUME` below.

1. **Choose the home.** The standalone default, `~/.local/share/brain/google`,
   is inside `HOME`, and `HOME` here is inside the database directory, so the
   server refuses it (`home_overlaps_database`). Pick a directory of its own on
   the same volume, beside the brain, the database directory and `HOME` and
   inside none of them: `/srv/brain/google`. `/srv/brain` itself must be owned
   by root or uid 1000 and writable by no one else.
2. **Create it before the server starts**, from the host, owned by the uid and
   gid the server runs as in the container (`id` inside the container prints
   them):

   ```sh
   sudo install -d -m 0700 -o 1000 -g 1000 VOLUME/google
   ```

   Connect never creates the home, and a home created after the server
   started is refused until a restart.
3. **Set** `BRAIN_UI_GOOGLE_HOME=/srv/brain/google` and
   `BRAIN_UI_GOOGLE_TOKEN_KEY` in the container's environment, and recreate
   the container.
4. **Bring in the client JSON** that connect reads: owned by uid 1000, mode
   0600, somewhere workers never see, outside the brain and `HOME`. The
   volume's root works:

   ```sh
   sudo install -m 0600 -o 1000 -g 1000 client.json VOLUME/client.json
   ```

5. **Connect** from a shell inside the container, as uid 1000, with
   `--credentials /srv/brain/client.json` ([Connect](#connect)). Connect keeps
   the client inside the home, in the token file, so remove
   `/srv/brain/client.json` once it has finished: a later reconnect needs no
   `--credentials`.

## The policy

Google is off until the brain's governance policy turns it on. Add a top-level
`google` block to the YAML frontmatter of `context/policies/governance.md`,
beside the keys already there:

```yaml
schema_version: 1
google:
  enabled: true
  account: odysseus@example.com # the account you connect
  services: [gmail]
  modes:
    read: allow # deny | allow
    reversible: ask # deny | ask | allow
    irreversible: ask # deny | ask
  calendar:
    invite: [self, "penelope@example.com"] # who an invitation may name
  gmail:
    send_to: [self, "*@ithaca.example"] # who a send may reach
    max_recipients: 10
    hidden_labels: [] # label ids no tool may see or touch
  standalone:
    reversible: deny # what `brain google` may change without a card
```

For Calendar alone set `services: [calendar]`. To keep mail as well, use
`services: [gmail, calendar]`. Reconnect to grant the newly enabled scopes
and check `brain google status --json`. A Calendar-only policy asks for no
Gmail access, even with `--write`. Without configured services connect
defaults to Gmail, and reads stay disabled until a service is enabled.

From the owner’s shell, `brain google calendar calendars --json` lists CLI
handles for the [standalone reads](../cli.md#google). These expire after one
hour and are independent of chat handles. Explicit `brain briefing --json`
can include today’s primary calendar. Google can request approval on the
controlling terminal. Missing approval leaves the briefing local. Keep using
plain `brain briefing` for local text in automation.

An empty `calendar.invite` list allows no invitations. Use bare addresses,
`self` for the connected account or `*@ithaca.example` for one domain. When
editing or deleting events, include everyone already on the event in the
policy, including anyone being removed. On your primary calendar, Google
adds you to invitations automatically. Allow your own address with `self`
alongside your guests before inviting anyone. An RSVP answers an invitation
you received. Check the old and new response and comment before approving.

With no `send_to` entry, nothing can be sent. `hidden_labels` keeps the threads
carrying those labels out of every result and every write; any other mail a
turn reads reaches the model provider. The
[policy reference](../supported-inputs.md#governance-policy) lists every key,
mode, override and limit.

Write the block by hand the first time: Settings cannot turn Google on or name
the account. Until the policy turns Google on, **Settings › Accounts ›
Google** says Google is off in your policy and holds its policy controls. On
a hosted brain the policy file is protected, so the first block arrives
through the brain's repository and the sync's policy review:

1. Commit the block to `context/policies/governance.md` in the brain's
   repository, and push it to the remote the host syncs with.
2. In the app, run **Sync the brain**. The pull brings in a change to the
   policy, so the sync publishes nothing and stops on an **Incoming policy
   change** with its exact diff.
3. Read the diff and choose **Approve and write**. The host writes the policy
   as it arrived, and the next turn reads it.
4. Sync again: this time the sync completes.

After that, **Settings › Accounts › Google** changes the three
class modes, the per-operation overrides, `calendar.invite`, `gmail.send_to`
and `gmail.hidden_labels`.
Each change opens the policy-change review with the exact diff, and only
**Approve and write** writes the file (`createGooglePolicyEdits`,
`packages/ui-server/src/google/settings.ts`). The other keys stay hand-edited,
and a policy file that does not validate makes the controls read-only until you
repair it.

## Connect

`brain google connect` runs the OAuth flow from a shell where the server runs
(inside its container, when it has one). Run it as the user the server runs
as, with the server's two Google settings, so that the token lands in the
server's home under the server's key:

```sh
export BRAIN_UI_GOOGLE_HOME=/var/lib/brain-google
read -rs BRAIN_UI_GOOGLE_TOKEN_KEY && export BRAIN_UI_GOOGLE_TOKEN_KEY
brain google connect odysseus@example.com --credentials ./client.json --remote --write
```

Give the address, as above, until the policy names the account: without one,
connect takes the policy's `google.account`, and refuses `no_account` while
the policy names none, as it does when you connect before writing the policy.

It prints an authorization URL. Open it in a browser on any machine, sign in as
the account and consent. The browser then fails to load an
`http://127.0.0.1:…` address: copy that whole address from the address bar and
finish within ten minutes, with the same command plus `--auth-url`:

```sh
read -r url
brain google connect odysseus@example.com --credentials ./client.json --remote --write --auth-url "$url"
rm ./client.json
```

The token file keeps the client, so a later reconnect needs no
`--credentials`. Leave out `--write` for a read-only connection; every Gmail
write then refuses `write_scope_missing` until you connect again with it. A
running server picks up a new connection on its next call, with no restart. The
address must be the policy's `account`; one home holds one account.

**Connecting from two releases at once.** Since #5612 one connect publishes
into a home at a time, under the home's connect lock, and the connection marker
it publishes names the token it stored, so Google stays closed while the home
holds any other token. A connect from an earlier release takes no lock and
publishes a marker that names no token, which still opens Google, so a home
connected before keeps working. That leaves one residual: such a connect,
racing a newer one in the same home, can publish its marker over the token the
newer connect stored, and Google then opens with that token while the earlier
release's connect reports its own grant as connected. Only connects from two
releases running into one home at the same time reach it. To be sure which grant the home holds, connect again from
the newer release.

**The scopes.** Connect asks for exactly these, and stores nothing when Google
grants fewer or more (`googleConnectScopes`,
`packages/core/src/lib/google/oauth.ts`):

| Scope | Asked | What brain-kit uses it for |
| --- | --- | --- |
| `https://www.googleapis.com/auth/gmail.readonly` | Gmail or default | Searching and reading mail, drafts and labels. |
| `https://www.googleapis.com/auth/calendar.calendarlist.readonly` | Calendar | Calendar list and primary time zone. |
| `https://www.googleapis.com/auth/calendar.events.readonly` | Calendar | Event reads and busy intervals. |
| `https://www.googleapis.com/auth/calendar.events.freebusy` | Calendar | Suggested slots for attendees. |
| `openid`, `email` | always | Naming the connected account, so the host can tell a reconnect to another account. |
| `https://www.googleapis.com/auth/calendar.events` | Calendar with `--write` | Hosted event changes. Check `scopes.calendarWrite` in `brain google status --json`. |
| `https://www.googleapis.com/auth/gmail.modify` | Gmail or default with `--write` | Every Gmail write: labels, drafts, send and trash. It allows no permanent delete. |

Connect never asks for `gmail.settings.basic`, so the grant never reaches
filters, forwarding or delegates.

**What the host token can and cannot do.** The host calls ten tools of Google's
Gmail MCP server and five reads and four writes on the Calendar server, each with a strict input schema (`readCatalog`,
`packages/common/src/google/mcp/tools.ts`): the reads `search_threads`,
`get_thread`, `get_message`, `get_draft` and `list_labels`, and the writes
`update_message_labels`, `create_draft`, `update_draft`, `send_message` and
`trash_message`. Calendar uses `list_calendars`, `list_events`, `search_events`,
`get_event`, `suggest_time`, `create_event`, `update_event`, `delete_event` and
`respond_to_event`. The policy, Google's own approval requests and brain-kit's
cards decide each call. The token itself is not limited to those tools: Google
honours it for whatever the granted scopes allow. Whoever gets the token file
and its key off the host can use the scopes directly, outside the policy and
the cards, which is why the home and the key are host-only.

**Check it.** **Settings › Accounts › Google** shows the connected account,
every scope the grant holds against what the policy needs, and whether the
grant allows Gmail writes, from the server's own check, without contacting
Google. On a host with no `BRAIN_UI_GOOGLE_HOME` it lists the set-up steps
instead. When the section's read finds a service the policy turned on since
the owner last read it, or the account newly available after a connect, the
server starts the endpoint check by itself, once; **Check again** runs it on
demand. `brain google status --json` reports the home, the token, the account,
the granted scopes and the write scope from the shell, also without contacting
Google. For the server's home it says `hostCheck: "not_checked"`: only the
server checks its worker masks, so the server's own status is the one to trust.
A client other than the app reads it from `GET /api/status`, which carries
`google: { state, reason, revocation, disconnect }` for the owner
([availability](../integration-contract/http.md#google-availability)); `state`
is `available` once the server can use the account.

## What a turn can do

- **Reads.** Google can ask for approval before a search and before a read of a
  thread or a message, and usually does. The owner answers on a card that shows
  every choice Google offers; the thread reads a search makes for itself are
  answered under that search. An **Always** choice is saved on your Google account,
  not by brain-kit, and stops Google asking for that tool, mail or owner;
  whether it stops later prompts has not been checked. brain-kit adds **Allow
  for this session**: it answers that operation's requests in that chat for at
  most 24 hours and 100 requests, never past the host process, and ends on a
  policy change, on disconnect and when the owner ends it. A read in the
  `structured` view returns only values the host validates (ids, label names,
  timestamps, counts). Any other read marks the session as having read
  untrusted Google content: from then on every Google write asks, unless you
  allow it on its card for the rest of the session.
- **Reversible writes**: changing labels (archive, read, star, user labels)
  and creating, replying to or updating a draft brain-kit created. Each asks on
  a card unless the policy's `allow` or a remembered approval admits it in a
  session that has read no untrusted content, or the owner allowed it on an
  earlier card for the rest of a session that has. A label change or a draft
  update can be undone from the chat's journal for seven days. A new draft
  cannot: Google's server has no tool that deletes a draft, so delete it in
  Gmail. An update of a draft brain-kit did not create asks every time.
  Remembered approvals are listed and revoked in **Settings › Accounts ›
  Google**, which keeps them revocable while Google is restricted.
- **Trash** shows its card by default, with no standing choice on it. Without
  an entry in `operations` it follows `modes.irreversible`, never
  `modes.reversible`. When brain-kit can put every message back as it was,
  **Undo** in the chat's journal takes the messages out of Trash and restores
  their labels for seven days. It cannot restore a message from Spam or one with
  a label Gmail's tools cannot add, or a trash by thread when Gmail does not
  name the thread of each message.
  Only `operations: { gmail.trash: allow }` skips the card, in voice too, and
  only for mail brain-kit can put back, within the policy's limits, in a session
  that has read no untrusted content; any other trash still asks, or is denied
  under `modes.irreversible: deny`.
- **Send** shows its card every time unless the policy denies it, with no
  standing choice, and runs only with the card unedited. A send goes from the
  connected account with Gmail's signature off, and the card shows exactly the
  recipients, subject and text it sends. The ledger keeps a digest of every
  approved send and refuses the same input a second time.
- **Denying a trash or a send.** An entry in `operations` takes precedence over
  `modes.irreversible: deny`, so check both. Of these modes, only a `deny`
  that nothing overrides guarantees that the call sends Google no request; the
  others control only the write. An empty `gmail.send_to` also refuses every
  send with no request. Under `modes.irreversible: deny`:

  | Entry for `gmail.trash` or `gmail.draft.send` | The call | Requests to Google |
  | --- | --- | --- |
  | none | denied | none |
  | `deny` | denied, as it is under `irreversible: ask` | none |
  | `ask` | shows its card, and runs only if you allow it | may read the messages or the draft before the card |
  | `allow` (`gmail.trash` only) | runs as described under **Trash**; one brain-kit could not undo is denied | may read the messages first, even for one it then denies |

- **Voice never grants.** A call that needs a card refuses in a voice
  conversation; one the policy or an earlier on-screen choice already admits
  runs.
- **Notes.** A note takes facts, a summary in your words, short quotes and a
  source line naming the mail, which may end with Gmail's web link to the
  message when the read carried one; a link that holds an address is never
  carried or written. A source line whose display name, subject or link holds
  an address is refused, and its link must be Gmail's own web link
  (`isGmailWebLink`, `packages/common/src/google/projection.ts`), or the write
  is refused. A module's tools are the ones the brain's own module listing
  names; when that listing cannot be read, the host logs one WARN until a read
  succeeds and checks only the names earlier listings gave and the name shape
  Claude gives a module tool. That failure stays in the host log: it does not
  reach `/api/status`. A write that would copy 40 or more words in a row from a
  Gmail body or Calendar result in the chat asks first, on a card that says the full text will be
  committed and pushed and that disconnect cannot remove it
  (`createGoogleNoteGuard`, `packages/ui-server/src/google/note-guard.ts`).
  The check covers every write that would put text into the brain, on both
  backends, a module's own tools included. Where the host cannot check,
  because the chat has read more Google text than its record holds or the record is
  missing or damaged, every write of 40 or more words asks.

  The rule reaches only writes that may land in the brain
  ([the contract](../integration-contract/mcp.md#the-note-rule-additive-5126)):

  - A read-only shell command is not checked: `grep`, `rg`, `cat`, `head`,
    `tail`, `ls`, `wc` or `find`, joined only by pipes, `;`, `&&` or `||`, with
    no option that runs a program or writes a file. A `tail` that follows its
    file (`tail -f journal/voyage.md`, `-F`, `--follow`) never ends, so it is
    checked, as is every command the host cannot read as read-only
    (`readOnlyShell`, `packages/ui-server/src/google/note-rule.ts`).
  - Claude's file writes into a launched worker's own `/tmp`, its private
    scratch, are not checked. A write there is still checked at the brain, at
    the fixed places the launcher mounts there, and at every place that
    worker's launch mounts something of the host's, such as a Bun or Claude
    runtime installed below `/tmp` (`nativeWriteOutsideBrain`,
    `packages/ui-backend-claude/src/note-rule-reach.ts`). Every other file
    write a launched worker makes is checked, and while no worker runs, or when
    the host cannot read what its launch mounted, so is every name in `/tmp`.
  - A file the answer links in turn temp meets the rule before it is copied
    into the brain (`.brain/scratch/turns/<turnId>/`). The rule is shown the
    file whole, up to 1 MiB (`PROMOTION_NOTE_GATE_MAX_BYTES`,
    `note-rule-reach.ts`), never a part of it: a larger file is copied only in
    a chat that holds no Gmail content, and only as it was when the rule was
    asked. A file the rule refuses stays in turn temp, recorded as a
    `promotion_refused` event with reason `google_note_rule`.

  What the rule does not close:

  - A link the worker makes in its own `/tmp` that leads into the brain: a
    write named through it lands in the brain unchecked.
  - A later shell `cp` or `mv` of a scratch file into the brain: the shell
    check reads only the command's words, not the file it copies.
  - Shell state an earlier command leaves behind: the read-only check reads one
    command's words, and cannot see a function or alias named like a read-only
    command, or a variable such a command reads.
  - The check-to-write race in a directory the host names as shared with the
    worker: the host checks where a name lands before the write, and a link
    made there in between can still lead the write into the brain. The Claude
    backend names no shared directory for the workers it launches.
- **Who receives the results**: the turn's model provider, after a warning the
  owner confirms ([below](#who-receives-google-data)).

The standalone `brain google` never sends or trashes, and a hosted turn's shell
has no credential to do either.

## The standalone boundary

`brain google` also runs on your own machine, outside any server. It keeps its
own home: `BRAIN_GOOGLE_HOME`, by default `$XDG_DATA_HOME/brain/google` (or
`~/.local/share/brain/google`), encrypted with `BRAIN_GOOGLE_TOKEN_KEY`.
`brain doctor` fails when that home lies inside a brain.

**That boundary is advisory.** A local coding agent running as you can read the
token file and its key, and with both it can act within the granted scopes;
nothing brain-kit does can stop it. The policy binds only calls made through
`brain google`. `brain google status` says so, and so does this page: on a
machine where an agent runs as you, connect without `--write` and keep
`standalone.reversible: deny`.

Standalone has no session, so no card: Google's read approvals appear on the
controlling terminal, and without one the CLI declines. Under
`standalone.reversible: allow`, label changes and new drafts run where their
mode is also `allow`, with their undo records in `BRAIN_GOOGLE_LEDGER`.
`brain google` refuses the server's home for these writes (`host_home`), so no
undo record lands where neither disconnect reaches it.

Standalone cannot see a running host's send locks: they live in the host's UI
database, which `brain google` never opens. A standalone draft write or undo
beside a host's open send card is not held off by it.

## When Google changes its MCP server

Google can change its tools at any time. When a host client starts, and again
at least once a day while it runs, it reads Google's live tool list and checks
each of the ten tools above against the input the host sends. The list is held
in memory only. A tool that is missing, or whose schema no longer accepts the
host's arguments, makes the operations it serves answer
`transport_incompatible` (`catalog_mismatch`); every other operation keeps
working.

After Google announces a change:

1. From the host's shell, with the settings from [Connect](#connect), compare
   Google's live tool list with the ten tools:

   ```sh
   brain google status --catalog --json
   ```

   `data.catalog.gmail` lists, by name only, the tools Google no longer lists
   (`missing`), the ones it lists with an input that no longer accepts what
   the host sends (`incompatible`), and the ones it lists that brain-kit does
   not call (`unlisted`). Each operation that needs a missing or incompatible
   tool answers `transport_incompatible` (`catalog_mismatch`). The check lists
   the tools once, the way a call's discovery does, never reads mail or calls
   a tool, and sends nothing while the credential is unavailable; a list it
   cannot read says why in `reason`
   ([the answer](../integration-contract/cli.md#google-status-catalog-additive-5604)).
2. If anything is missing or incompatible, upgrade to a brain-kit release whose
   notes cover the change, and restart the server (recreate its container), so
   the host reads the live list at once instead of within the day.
3. In **Settings › Accounts › Google**, **Check again** lists each endpoint's
   tools once through a fresh client and says whether each endpoint answered,
   did not answer or refused, with the host's reason code
   (`createGoogleEndpointCheck`, `packages/ui-server/src/google/settings.ts`).
   For an endpoint that answered, it also names the tools brain-kit calls that
   the list no longer offers ("Doesn't offer 2 tools Brain uses: …"). The
   operations that need them answer `transport_incompatible` until you upgrade
   as in step 2. It does not check a listed tool's input against what the
   host sends; `brain google status --catalog` does.
4. Watch tool results for `transport_incompatible`.

## Revocation and an expired grant

When Google refuses to refresh the stored grant (access revoked at Google, or a
refresh token that expired), the account is restricted: no Google call runs
with that grant, and everything the host holds for it stays. The restriction is
kept beside the token file (`revocation.json`), so it survives a restart.
**Settings › Accounts › Google** shows the account as restricted, with the
cause and the date, and offers only **Purge and disconnect…** beside the
remembered approvals; `brain google status` and the owner's `/api/status`
report it as `revoked` with its cause. Connecting again clears it;
[disconnecting](#disconnect) purges the account's data.

## Backups

- **The Google home.** A backup of it is one more copy of a live grant, and
  disconnect cannot reach it. You can leave the home out of backups: after a
  restore, `brain google connect` makes a new grant. If you back it up, back the
  key up separately and never restore a home over a disconnect. A token file
  opens only with the key it was sealed with (`token_key_mismatch` otherwise).
- **The Google ledger** (`BRAIN_GOOGLE_LEDGER`) keeps remembered approvals and
  the digests of sent messages. Restoring an older copy brings back approvals
  you revoked since and forgets digests recorded since, so a send you already
  made could be approved and sent again. Back it up with the UI database and
  restore them together; afterwards, review the remembered approvals in
  **Settings › Accounts › Google**.
- **The UI database and the agents' session history** hold the chats, every
  Google result in them and the host's Google stores. A backup made before a
  disconnect keeps them until it leaves your backup retention.

## One host per database

Run one host on one UI database. During a deploy an old and a new host may
overlap on the same database. The new host's start then leaves the old host's
Google state alone:

- Each host makes a random id when it starts and keeps a lease on it in the UI
  database, renewed every 30 seconds and lasting five minutes past its last
  renewal (`GOOGLE_HOST_LEASE_TTL_MS`,
  `packages/ui-server/src/google/host-lease.ts`). A clean shutdown ends it at
  once.
- A host start settles the Gmail writes and undos a stopped host left as
  unknown, and deletes that host's send locks, session allowances, read grants
  and the reads it was still asking you about. It takes only the rows of a host
  whose lease has run out, or that has none, and a running host's own checks
  drop another host's allowances and grants on the same terms. A host still
  running keeps its writes in flight, its undos, its send cards, what you
  allowed for the session and the reads it is asking you about. A read you
  allowed for the session on two running hosts is two grants, one on each:
  neither host's replaces the other's, and ending one in a chat's list ends
  that host's grant only.
- A policy change any host sees ends the read grants every host issued
  before it, a running host's included, and an answer such a grant already
  chose is not sent when the change is seen before its request to Google
  leaves. Each host compares the policy with the one it saw last itself. A
  host's first look compares it with the one each other host saw last instead,
  so a host that starts on another policy than a running host's ends the read
  grants issued under that one.
- A policy change any host sees as a turn starts ends the write allowances
  every host granted under another policy. Each chat turn's safety record names its
  host, and a host compares its turn's policy with the one it saw last itself.
  A host's first turn after it starts compares it with the one each other host
  saw last instead, so a host that starts on another policy than a running
  host's ends the allowances granted under that one. The host keeps the policy
  it saw last apart from the chats it saw it in, so deleting those chats does
  not make its next turn look like its first. A turn that names no host (an
  older release's, during its deploy) still compares with every allowance, as
  before.
- The host log names each void by a policy change: its cause, the brain and
  how many read grants or allowances it ended, as a warning beside the one a
  credential change writes. An allowance's also keeps its structured
  `Google session allowances voided` line.
- A credential change (a disconnect, a revocation, a token for another
  account) ends every host's read grants, a running host's included: the
  hosts share the credential.
- A send card's lock holds its draft against every host's send cards, draft
  saves and draft undos from the card until its send settles (Google answers,
  the request times out, or it is refused),
  not only until the card is answered. It ends sooner only when it expires or
  the lease of the host that took it runs out, and a send whose own lock ended
  that way is refused before it leaves, even when another card has taken the
  draft since. A save checks the lock as it starts and again immediately
  before its request to Google, and an undo of a draft update as its request
  leaves and as it answers Google's confirmation, so a lock another host's
  card took meanwhile refuses them too (`draft_locked`); the undo stays
  offered. A lock that cannot be read refuses them (`state_unavailable`). A
  save's or undo's last check also reserves the draft, in the same step,
  until its request settles: a send card any host opens on that draft
  meanwhile is refused (`draft_locked`), so none opens between the check and
  the request. A reservation that cannot be written refuses the save or undo
  (`state_unavailable`), which can be tried again. A reservation its call
  never ended holds nothing once ten minutes pass
  (`GOOGLE_DRAFT_MUTATION_TTL_MS`,
  `packages/ui-server/src/google/state-writes.ts`) or the lease of the host
  that took it runs out.
- A host that stops without a clean shutdown (a crash, a killed container)
  holds its lease for up to five minutes more. The first host start after that
  settles what it left; until then its interrupted writes are listed as still
  running (`write_in_progress`) and offer no undo. A running host does not
  settle them by itself.
- A row whose record a host start cannot read is settled unknown with its
  record kept as stored. The row keeps why and when, and the chat's undo
  listing returns them (`setAside`,
  [the HTTP contract](../integration-contract/http.md#gmail-undo-additive-4217)),
  and the chat's list of changes that may have happened says both.

**Upgrading to the release with the lease** is a one-time exception: rows
written before it name no host with a lease (a read still asking you names no
host at all), so the first host start after the upgrade settles and drops them
as before, those of the old host still running during
the deploy included. A write that old host has in flight then ends unknown, and
its send cards, session allowances, read grants and the reads it was asking
you about are asked for again.

The release that records policy changes for read grants has its own
one-time residual: during its deploy, the old host does not read that
record, so a policy change only the new host sees, undone before the old host
checks again, leaves the old host's read grants serving until it stops. The
same release first checks a draft's send lock again immediately before a
save's request to Google. The old host still checks it only as a save starts,
so during that deploy a draft save the old host started before another host's
send card took the draft can still go through.

The release that keeps a read grant per host and holds a send card's lock until
its send settles has a one-time residual of its own: during its deploy, the old
host cannot store a read you allow for the session, so it declines that read
(`grant_storage_failed`) and asks again; allowing it once still works. The old
host also still releases its send cards' locks when they are answered, so a
save on the new host between such an answer and the old host's send can still
go through.

The release that names each chat turn's host in its safety record has a one-time
residual too: during its deploy, the old host's turns name no host, so each
still compares its policy with every allowance, and one that reads the policy
differently from the new host ends the new host's allowances, which are asked
for again. The old host's undo of a draft update does not check the draft's
send lock, and the old host's send treats any card's lock on its draft as its
own, so another card that took the draft does not stop it; the draft's sent
digest still lets only one send go.

The release that reserves a draft for its save or undo has a one-time residual
as well: during its deploy, the old host neither reserves a draft nor checks a
reservation, so a send card the old host opens between a new host's last
check and its request, or one any host opens while the old host's save or
undo is on its way, is not held off.

Two hosts serving one database side by side, beyond a deploy's overlap, stay
unsupported.

## Where Google data is kept

The host keeps Google data in the stores below, all on its own disk; encrypt
the volume as [the hosting guide](README.md#encryption-honestly) describes. A
model that read your mail can also write it wherever a turn can write: a note,
a scratch file, another tool's input. The chat's own records are not the only
place mail can end up.

| Store | What it holds | How long | On disconnect |
| --- | --- | --- | --- |
| Chats (the UI database and the agent backend's session history) | Every Google result the model received, in full, and whatever the model wrote from it | No expiry: until the chat is deleted | Deleted, unless you keep the chat; a kept chat still holds its Google data |
| Chat marks | Which chats hold Google data, for which account; no content. A handoff copies its source's marks to the new chat | The chat's life | Deleted with the chat; a kept chat keeps its mark |
| Activity | No Google tool input or output, only a byte count and a marker; in a chat that holds Google data, no subagent transcript and no runtime failure text; the turn's lifecycle and the last auth failure `/api/status` reports keep none either. Other tools' input and output are kept, and a model can write mail into them | Google tool spans at most 30 days (`GOOGLE_SPAN_RETENTION_MS`, `packages/ui-server/src/activity/google-spans.ts`); everything else by your Activity retention | Nothing to purge: no Google tool record holds mail; other tools' records stay |
| Governance log | Audit lines of each Google call, with no mail content; receipts of Gmail and Calendar write decisions, including separate Calendar changes. Gmail receipts can include message and draft ids and a send's digest | Kept with the governance log; deleting a chat keeps them | The audit lines go, and so do the write receipts, except a kept chat's |
| Answered Google dialogs and named mail | Google’s dialog for reads answered without a card and for approved Calendar writes, including the preview and labels. Previews may contain guests and event details. Also the subject, sender and date of up to 1,000 mails per chat, so a later card can name them | The chat's life | Deleted, except a kept chat's |
| The note rule's record | Hashes of the Gmail ids each result or write answer returned and of each run of 40 words in Gmail bodies and Calendar content results. It holds no text. At most 1,000 ids and 1,000 bodies per chat (`GOOGLE_NOTE_RECORD_LIMITS`, `packages/ui-server/src/google/note-prints.ts`). A handoff copies its source's record to the new chat | The chat's life | Deleted, except a kept chat's |
| Session read grants and write allowances | What you allowed for the rest of a session | At most 24 hours and 100 uses, never past the host process | Deleted |
| Calendar handles | Calendar and event identifiers, bounded titles and start times used on approval cards | Until eviction or chat deletion | Deleted even for chats you keep |
| Calendar change records | Account, calendar and event identifiers, handles and fingerprints. For compensation, a create stores proposed fields and an edit stores previous and proposed titles, descriptions, locations, times and visibility. Receipt-only changes retain no guest lists or RSVP comments in these records. | Seven days, pruned hourly. A settled compensation clears the event text. An uncertain entry keeps identifiers and fingerprints after the text expires until chat deletion or disconnect. A running change stays until it settles. | Deleted for the account even for chats you keep |
| Gmail undo records | How to undo each reversible write; a draft update's record holds the draft's previous text | Seven days, pruned every hour; a record whose outcome is unknown stays until disconnect, and one whose write or undo is still running until it settles | The account's deleted, a kept chat's included |
| Send locks | The draft a send card is waiting on | From the card until its send settles or is refused | The account's deleted |
| Draft reservations | Which draft a save or undo is changing, by Gmail's draft id; no account and no content | From its last lock check until its request settles; ten minutes at most | Nothing to purge: each ends with its call |
| Remembered approvals (Google ledger) | The operation and target you allowed for good | Until you revoke it | The account's deleted |
| Sent digests (Google ledger) | A SHA-256 digest of each approved send, so it is never sent twice | No expiry | The account's deleted |
| Training confirmations | Which model provider (on its warning card) or voice provider (in Settings) you confirmed, for which account, and when | Until you withdraw it | The account's deleted |
| The Google home | The encrypted token file; the connection marker; the revocation record; a pending connect attempt (ten minutes); after a disconnect, its record (`disconnect.json`), which names the disconnected account's address, whether its purge finished and, when `brain google disconnect` purged a ledger, that ledger's path | Until disconnect; the disconnect's record until the next completed connect | Removed, even when revocation at Google fails; the disconnect's record stays |
| Server memory | The access token, the decrypted token record, the label list (five minutes), search cursors (30 minutes), Google's tool list (a day at most) | The server process | Forgotten |
| Notes in the brain | Your own notes: facts, a summary, short quotes, a source line; a whole mail only when you approved its card | Your git history | Left alone: disconnect cannot reach them |

Session-keyed stores (the marks, answered Google dialogs, named mail, the note rule's
record, read grants, allowances, Calendar handles and change records, Gmail undo records and send locks) are also deleted
when their chat is deleted (`PROJECTION_TABLES`,
`packages/ui-server/src/ws/chat-store-cleanup.ts`).

## Who receives Google data

Google returns results to the host. Besides your own screen, the host passes
them only to these recipients:

| Recipient | How brain-kit names it | When it receives Google data |
| --- | --- | --- |
| The turn's model provider | The `backend` (for example `claude` or `pi`), the exact `origin` its requests go to and the `billing` class of the credential they carry (`subscription` or `api`) | Each Google result of either view, and the chat's history, holding earlier results, on every later turn |
| OpenAI GPT-Live | voice provider `gpt-live` | A voice conversation in a chat that holds Google results |
| Google Gemini Live | voice provider `gemini-live` | The same |

A recipient receives Google data only under your confirmation that it does not
train on your data, for that recipient and that Google account
(`createGoogleTrainingGate`, `packages/ui-server/src/google/training.ts`).
Google's terms forbid training on it, and the ban covers every recipient.
brain-kit cannot see a provider's own training setting: it records your
statement and checks it before every call.

- **A model provider.** The first time a Google result would reach a provider
  with no confirmation for that combination, an interactive turn shows a
  warning card naming the provider and the account. **Proceed** records the
  confirmation, dated, and later calls of the same combination run without a
  warning; another backend, origin, billing class or account warns again. A
  Gmail write passes the same check before its first request, its pre-reads
  included. The model a turn lends to pi's web search is the turn's own
  provider and passes the same check. A turn no owner can see is refused, and
  nothing reaches Google. A model provider is confirmed only on that card.
- **A voice provider.** Voice never shows the warning, so a voice provider is
  confirmed only in **Settings › Accounts › Google**, which lists the voice
  providers this host offers. **Confirm…** asks whether to send your Gmail
  results to that provider and records the same confirmation a warning card
  records. It binds to the account your policy names and to no other, and
  records only while the server's credential is available and connected to
  that account. It records nothing, and says why, for a model provider, for an
  account that is not the policy's (or a policy that names none, or a
  connected account that differs), and while the account is restricted,
  disconnected or otherwise unavailable
  ([the rules](../integration-contract/http.md#google-training-confirmations-additive-5127)).
  Until you confirm a voice provider, it receives no Google text: in a chat
  that holds Google results, its history keeps your own messages and leaves
  out the assistant's messages and task results that may hold one, and each
  task result it would get is a fixed notice that the result was withheld;
  the chat itself keeps them.
- **Before every turn** of a chat that already holds Google results, the same
  check runs for the turn's provider, so a provider you withdraw stops
  receiving that chat's history. A chat marked with an account the host did not
  record (one that held Google results before the marks existed, or a handoff
  whose link was never recorded) cannot be confirmed, so no model provider
  receives its history and no voice provider its Google text.
- **No other model.** A handoff does not summarize a chat that holds Google
  results, and the extraction judge is sent nothing from one
  ([the rules](../integration-contract/mcp.md#host-gmail-tools-additive-0460-4207)).

**Settings › Accounts › Google** lists every confirmation with its date, and
**Withdraw** applies to the next call. Disconnect deletes the account's
confirmations, so a reconnect warns again. While Google is restricted the list
is not shown; the purge deletes the account's confirmations with the rest.

## Disconnect

Disconnect revokes brain-kit's grant at Google and removes what the host holds
for the account. On a host, the owner runs it from **Settings › Accounts ›
Google** with **Disconnect…** (**Purge and disconnect…** while the account is
restricted):

1. **Review.** It lists every chat that holds Google data, oldest first, each
   with a **Keep** switch that is off: a chat is deleted unless you keep it. It
   says what Brain removes and what it cannot reach.
2. **Confirm.** **Continue** restates what happens with the exact counts, and
   only that step's **Disconnect** runs it. If a chat received Google data
   since the review, nothing changes and Settings reads the preview again for
   you to review the new list.
3. **The answer.** Complete; partial, naming what did not finish, where
   **Preview again** and a new confirmation continue it; or revocation failed,
   where everything on the host finished but the grant may still stand at
   Google, with the page where you remove brain-kit's access yourself.

Settings sends exactly the chats it listed and the ones you kept to the
server's disconnect action (`GET` and `POST /api/google/disconnect`), which is
a stable route.

**Without the app.** A client other than the app (a script, or a host that does
not serve the app) sends the same two requests as the owner: in `password` mode
with the `brain_ui_session` cookie of a browser session signed in as the owner,
and in the other modes the way your browser reaches the server.

```sh
HOST=https://brain.ithaca.example
read -rs COOKIE
curl -sS -b "brain_ui_session=$COOKIE" "$HOST/api/google/disconnect" > preview.json
jq '{credential, chats, unfinished, purges, unreachable}' preview.json
```

`chats` lists every chat that holds Google data. To delete them all, confirm
with every listed id reviewed and none kept; to keep one, name it in `keep`:

```sh
jq '{reviewed: [.chats[].sessionId], keep: []}' preview.json > confirm.json
# or: jq --arg id SESSION_ID '{reviewed: [.chats[].sessionId], keep: [$id]}' preview.json > confirm.json
curl -sS -b "brain_ui_session=$COOKIE" -H 'content-type: application/json' \
  --data @confirm.json "$HOST/api/google/disconnect"
```

A chat that received Google data after your preview makes the confirmation
refuse with 409 and change nothing: preview again. The answer's `status` is
`complete`; `revocation_failed`, where everything on the host finished but the
grant may still stand at Google, and `revocation.manualStep` names the page
where you remove brain-kit's access yourself; or `partial`, where a step did
not finish: preview and confirm again, and it continues. `unrecordedWrites`
counts cancelled Gmail and Calendar writes, including compensating changes,
that may have reached Google and still ran when the purge began. Their
outcomes are unknown and no audit entries are kept
([the answer](../integration-contract/http.md#google-disconnect)).

On a standalone machine, `brain google disconnect` asks on the terminal (or
takes `--yes`), revokes the grant, deletes the home's Google files and, with
`BRAIN_GOOGLE_LEDGER` set, the account's undo records in that ledger. It refuses
the server's home (`host_home`), because the server holds chats and stores the
CLI cannot reach.

### What disconnect deletes

In this order (`createGoogleDisconnect`,
`packages/ui-server/src/google/disconnect.ts`):

1. **It closes Google on the host.** Every new Gmail or Calendar call refuses
   `disconnected` and sends Google nothing. Every running call is cancelled,
   its waiting card withdrawn and its result withheld. A Google write whose
   request may already have reached Google answers that its outcome is
   unknown, and the answer's `unrecordedWrites` counts it when it was still
   running as the purge began. An undo you started and a running endpoint
   check stop the same way. The disconnect is kept in the Google home
   (`disconnect.json`), so Google stays closed across restarts until a
   connect completes. It names the account's address, read before the token
   is removed, so a disconnect you confirm again purges that account, whatever
   the home holds by then.
2. **It revokes the grant at Google**, unless Google already refused it.
3. **It removes the token file** and the home's other Google files, even when
   the revocation failed or the key is missing, and forgets what the server
   holds in memory for the account.
4. **It empties the host's Google stores** (`GOOGLE_HOST_STORES`,
   `packages/ui-server/src/google/disconnect-store.ts`): every read grant and
   every Google audit line; the answered Google dialogs, named mail and note-rule record
   of every chat you do not keep; the account's training confirmations; and the
   account's undo records with their snapshots, session allowances, send locks,
   remembered approvals and sent digests, a kept chat's included; and the Gmail
   and Calendar write receipts in the governance log for every chat you do
   not keep. Once every store is
   empty, it records in `disconnect.json` that its purge finished. Until then
   `brain google connect` refuses (`disconnect_unfinished`) and stores
   nothing, so nothing the purge left becomes live again: confirm the
   disconnect again, then connect.
5. **It deletes every chat that holds Google data** and that you reviewed and
   did not keep, through the
   [chat-deletion lifecycle](../http-api.md#explicit-chat-deletion-additive-3230).

### What disconnect cannot reach

- **Chats you keep.** A kept chat is never rewritten: it still holds its Google
  data, its answered Google dialogs, named mail and note-rule record, and the answer
  lists it with `holdsGoogleData: true`. You choose this per chat.
- **Notes and their git history.** Notes hold your own content and stay. A
  whole mail body you approved on its card is committed and pushed, and stays
  in git history.
- **Copies a provider holds**: what a model provider or a voice provider
  received.
- **Backups and exports**, including backups of the UI database, the Google
  home and the ledger.
- **Records a chat deletion keeps**: Activity's records of other tools, whose
  input a model may have written from mail, a kept chat's Gmail and Calendar
  write receipts in the governance log, and turn journals.
- **Copies on your devices**: a browser may hold a deleted chat's text until it
  reconnects.
- **Google's side**: an **Always** approval choice saved on your Google account,
  and the grant itself when revocation failed. Remove brain-kit's access from
  your Google account's connections page.
- **Output you saved** from `brain google`.

The server's preview and answer list these places in `unreachable`, each as
a stable value: `provider_copies`, `backups`, `exports`, `note_history`,
`activity_records`, `gmail_write_receipts`, `turn_journals`, `offline_devices`
and `google_always_choices`. A kept chat is in the answer's `chats.kept`, and
a grant left at Google in its `revocation`
([the answer](../integration-contract/http.md#google-disconnect)).

## The Limited Use statement

Google's terms ask a host that connects Gmail to publish a privacy policy and
this statement, in the app or on a website that belongs to it:

> The use of information received from Google Workspace scopes will adhere to
> the Google User Data Policy, including the Limited Use requirements.

The hosting template adds a page you fill in with your host's details, built
from this page's stores, recipients and disconnect
([brain-hosting-template#47](https://github.com/schlessera/brain-hosting-template/issues/47)).
