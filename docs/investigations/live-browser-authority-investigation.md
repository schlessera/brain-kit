# What an agent-driven browser may do without asking — 2026-12-30

Timeboxed investigation for [#3123](https://github.com/schlessera/brain-kit/issues/3123),
part of [#3120](https://github.com/schlessera/brain-kit/issues/3120).
Inspected main: `8611cd4b3f3140633533a8772c457ae73d2378bc`.

## Answer

The maintainer's network, profile and input policies can be enforced. The host's
existing network proxy is the part that makes the network rules hold.

Two policies can be enforced only in part. Holding writes catches many
consequential actions but not all of them. Withholding typed secrets fails when
a page transforms the secret. The
[decision record](../decisions/live-browser-authority.md) lists what an
implementation must do.

All tests used Chrome 153.0.8010.12 with its sandbox on, offline, with fictional
pages. The code is in `experiments/live-browser/`.

## Network channels

A page tried to reach a denied host through 24 channels and WebRTC.

| Control | Reached the denied host | Connected, then refused |
| --- | --- | --- |
| None | 23 channels and WebRTC | |
| Interception on the page | popup, popup's image, WebSocket, shared worker, service worker | navigation, meta refresh, form post, iframe, download |
| Interception on every target | WebSocket | the same five, and popup |
| Host network proxy | none | none; 30 refusals recorded |

- `preconnect` never connected, even with no control. That channel is untested.
- All three browser controls ran with
  `--webrtc-ip-handling-policy=disable_non_proxied_udp`. Without it, WebRTC
  reached the denied port over UDP, past the proxy. The switch
  `--force-webrtc-ip-handling-policy` did nothing in this version.
- For HTTPS, the proxy sees the host and port, not the method or path.
- The proxy belongs to one turn. Once it stopped, an open page could load
  nothing.

## Consequential actions

Every request except GET and HEAD was held in every target.

| Action | Held | After approval | After refusal |
| --- | --- | --- | --- |
| Form post, script POST or DELETE, beacon, worker POST | yes | delivered once | not delivered |
| POST two seconds after the click | yes | delivered | not delivered |
| Service worker POST | yes, twice | delivered | not delivered |
| POST with no click, such as page statistics | yes | delivered | not delivered |
| Link or GET form with an effect | **no** | | |
| WebSocket message | **no** | | |
| Consent button that only sets a cookie | **no** | | |
| Download | **no**: the request reached the server; saving was refused | | |

- One service worker POST pauses twice. The host must join the two pauses, or a
  person is asked twice for one action.
- Page statistics are held too. Asking about each would train people to press
  Allow.

### Inventory

| Action | How the browser can see it | Gap |
| --- | --- | --- |
| Submit, buy, send, delete | held request | GET effects and WebSocket messages |
| Accept terms or cookies | usually nothing, or a held request | local-only consent |
| Download | request, then a refused save | the server has already seen the request |
| Upload | file chooser event | only tested for a person, not for the agent |
| Enter a login secret | not needed: only a person types it | see below |
| Payment on the page | held request; the words around it are a hint only | a page can hide its meaning |

A held request blocks the running action until someone answers, as an approval
card blocks a turn. The product should reuse its permission cards and its
outward plan (`prepareOutwardPlan`,
`packages/host-runtime/src/server/outward-policy.ts`), with the request's host,
method and size. OpenAI's safety checks become the same kind of card. Claude
gives no structured signal; see
[the computer-use report](browser-computer-use-investigation.md#safety-signals).

## Profile and browser

| Check | Result |
| --- | --- |
| Cookies and storage in another session | none visible |
| Normal disposal | profile folder removed |
| Browser killed | no process left; the folder stays; a new session sees nothing in it |
| File the owner kept | still there |
| Memory for each separate browser | about 165 MB, against about 30 MB for a context in a shared one |
| Page opens `file:` or `chrome:` | refused by Chromium |
| Navigation command opens `file:` or `chrome:` | **opened** |
| Location request | refused |

## Typed secrets

After a person types during takeover, the host compares the page with that text
before the agent may look.

| Page after hand-back | Agent's view |
| --- | --- |
| Password or code still in its field, or one digit in each box | withheld |
| Code repeated by the page, with or without a space | withheld |
| Code in the address | withheld |
| Typed into another site's frame | withheld |
| Password submitted, page clean | allowed |
| Code repeated as base64 | **allowed: not recognised** |

The same gap covers text drawn as a picture or changed in any other way. The
server the person logs in to controls the page, so this check cannot be
complete. The person's explicit hand-back is the main protection.

## Access setting and input lock

Tests cover Always, Never and Ask: a missing, failed or late answer is not a
yes, and a yes covers one owner and one chat until the setting changes. The
input lock's results are in
[the live view report](live-browser-view-investigation.md#input-lock).

## Questions for the maintainer

**Q1. Which unclear actions need approval?**

- **Option A (recommended): ask when an agent action causes it.** Hold writes
  that follow an agent click or key press. Refuse background writes quietly.
  Refuse WebSocket pages for the agent at first. The agent must ask before it
  presses anything labelled as consent, purchase, send or delete. GET effects
  remain a known gap. Some pages will break.
- **Option B: ask before every click and key press.** Complete for direct
  actions, and very slow to use.
- **Option C: ask for every held write.** Simple, but page statistics cause many
  needless questions, and it has the same gaps as A.

**Q2. What may an open page load between turns?**

- **Option A (recommended): nothing, except while a person has control.** Takeover
  gets its own proxy with the same rules. Pages freeze between turns.
- **Option B: a proxy for the whole browser session.** Pages keep working. The
  page can then send data when no turn is running, and usage needs a new owner.

## Limits

One Chromium version on one computer. The denied host was local. No real site,
login or payment page was used. The tests show how these controls behave; they
are not a complete security review.
