# A browser the agent drives has its own network, approval and secret boundaries

On 2026-11-02 the maintainer chose the policies for an agent-driven browser in
[#3123](https://github.com/schlessera/brain-kit/issues/3123) and
[#3125](https://github.com/schlessera/brain-kit/issues/3125). This record keeps
those choices in one place, with the enforcement that
[offline measurements](../investigations/live-browser-authority-investigation.md)
showed they need. Nothing is implemented yet.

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
- **Consequential actions.** Each needs its own approval.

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
4. **Hold requests in every target, including workers.** This catches writes
   sent with POST and DELETE. It does not catch every consequential action, so
   it cannot be the only approval check.
5. **Check for typed secrets before the agent's first look, and withhold the
   view when unsure.** This is a second line of defence. It cannot recognise a
   secret that the page has transformed.
6. **Delete the profile on disposal, and clear leftovers at startup.** A killed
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
- **Persistent profiles and a credential broker.** The maintainer declined both.

## Still open

These need a maintainer ruling before #3125 is built. The report gives the
options.

- Which unclear actions need approval, such as GET links with effects,
  WebSocket messages and consent buttons.
- What an open page may load between turns, when no turn's proxy exists.

This record settles neither one. Until they are settled, the affected operation
is refused.
