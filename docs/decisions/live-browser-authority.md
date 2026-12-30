# A browser the agent drives has its own network, approval and secret boundaries

On 2026-11-02 the maintainer chose the policies for an agent-driven browser in
[#3123](https://github.com/schlessera/brain-kit/issues/3123) and
[#3125](https://github.com/schlessera/brain-kit/issues/3125). On 2026-12-30 the
maintainer
[settled the last two](https://github.com/schlessera/brain-kit/issues/3123#issuecomment-8207930594):
which actions need approval, and networking between turns. This record keeps all
of them in one place, with the enforcement that
[offline measurements](../investigations/live-browser-authority-investigation.md)
showed they need. Nothing is implemented yet, and the prototype does not show
that every rule below can be met.

## Chosen policies

- **Profile.** One temporary profile for one owner's chat session. Logins never
  carry over to another chat or survive disposal or a crash.
- **Starting it.** The browser starts on the first permitted use. The setting is
  Always, Never or Ask per session, and Ask is the default. Only a clear yes
  from the signed-in owner counts. This permits browsing, not every action.
- **Control.** The server gives input to the agent or to a person, never both.
  Disconnecting, waiting or closing the view never returns it to the agent. The
  person hands it back, and the agent takes a fresh look before it acts. An
  effect that may have happened is reported as unknown and is not repeated.
- **Login secrets.** Only a person types them, during takeover. They stay out of
  model input, provider history, logs and diagnostics.
- **Network.** Existing network rules apply. There is no extra domain list per
  task. If a rule cannot hold, the operation is refused.
- **Consequential actions.** Each needs its own approval:
  - Ask before a write that an agent action causes.
  - Refuse a background write without asking.
  - At first, refuse agent operation on a page that uses WebSockets.
  - Ask before a visible consent, purchase, send or delete action, even if no
    write is detected.
- **Between turns.** Pages have no network, except while a person has control.
  Takeover gets its own proxy with the same destination and governance rules.
  When it ends, the network closes again until a permitted turn. Network access
  during takeover is not approval for writes that the page makes by itself.

The ruling notes that some sites may break and that a GET request can still have
side effects. It does not permit live browsing or a paid experiment.

## What enforcement must do

These are engineering consequences of the policies and the measurements. They
are not further maintainer rulings.

1. **Send all browser traffic through the host's network proxy.** Of the
   controls tested, only `startEgressProxy`
   (`packages/host-runtime/src/server/egress-proxy.ts`) stopped every tested
   channel. Interception inside the browser is not a network boundary.
2. **Block direct UDP outside the browser too.** WebRTC ignored the proxy until
   a Chromium switch stopped it, and a similarly named switch did nothing. A
   renamed switch must not open the network.
3. **Let the navigation command open only `http` and `https`.** Web pages could
   not open `file:` or `chrome:` addresses, but the command could.
4. **Hold writes in every target, and refuse one whose cause is not proven.**
   The rulings require approval for a write the agent causes. They do not require
   it for a person's own write during takeover. A write the page makes by itself
   is a third kind. It is refused under either controller, without a question. No tested signal tells them apart: not timing, and not Chromium's
   user gesture flag. Until one is proven, refuse every write, including a login
   sent as a form. Asking about an unproven write would break the ruling.
5. **Stop WebSockets before they connect.** Noticing one is too late: a click
   can open it and send at once. Add a `connect-src` policy without `ws:` and
   `wss:` to every response the browser loads, and refuse agent operation when a
   page tries anyway. If the policy cannot be added, refuse the page.
6. **Read the label before a click or an activating key.** Ask when it names a
   consequential action, and when the control's label cannot be read. This is a
   hint that a page can defeat, so it never replaces the write check.
7. **Give Chromium one fixed proxy address and switch what is behind it.** It
   leads to the turn's proxy, the takeover's proxy or nothing. Each switch cuts
   every open connection. Close it when the person in control disconnects.
8. **Tie every action, held write and approval to one turn or takeover.** One
   that finishes after a change gives nothing to the next. A request that pauses
   again after a change is refused. A write already released cannot be recalled,
   so its outcome is reported as unknown and it is not repeated.
9. **Check for typed secrets before the agent's first look, and withhold the
   view when the check finds one or cannot run.** This is a second line of
   defence. It cannot recognise a secret that the page has transformed, so no
   text may promise that a secret can never reach the model.
10. **Delete the profile on disposal, and clear leftovers at startup.** A killed
    browser leaves its folder behind. Cleanup removes only folders it owns and
    never a file the owner kept.

## Alternatives that fall short

- **Interception alone.** On every target it still let a WebSocket through, and
  it opened connections to blocked hosts before refusing the request.
- **One browser with a context per chat.** It would use about 30 MB instead of
  about 165 MB for each session, but one crash or escape would reach every
  chat. A separate browser is recommended; the maintainer has not ruled on it.
- **Trusting the model to declare a consequential action.** Page text can steer
  the model. Its declaration may add an approval but can never remove one.
- **Treating a write near an action as its effect.** A page's timer near a click
  then produced questions in the agent's turn, and silent writes in a takeover.
- **Asking before every click and key.** Declined. It is complete for direct
  actions, but too slow to use.
- **Asking for every write, including background traffic.** Declined. Page
  statistics would cause needless questions.
- **A network for the whole browser session.** Declined. A page could send data
  when no turn is running.
- **Persistent profiles and a credential broker.** The maintainer declined both.
