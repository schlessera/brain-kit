# What an agent-driven browser may do without asking — 2026-12-30

Timeboxed investigation for [#3123](https://github.com/schlessera/brain-kit/issues/3123),
part of [#3120](https://github.com/schlessera/brain-kit/issues/3120).
Inspected main: `8611cd4b3f3140633533a8772c457ae73d2378bc`.

## Answer

The maintainer's network, profile and input policies can be enforced. The host's
existing network proxy is the part that makes the network rules hold.

The [2026-12-30 rulings](https://github.com/schlessera/brain-kit/issues/3123#issuecomment-8207930594)
on WebSockets and networking between turns also worked in prototypes.

**The ruling on writes is not met.** It asks about the agent's writes and refuses
the page's own. No tested signal tells the two apart, for the agent or for a
person in control. An implementation must refuse a write whose cause is not
proven. Today that means every write, including a login sent as a form.

Three more gaps remain. A GET request can have an effect that nobody approved. A
page can hide what a control does. Withholding typed secrets fails when a page
transforms the secret. The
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

## What can be held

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

## The rulings in practice

`policy.ts` tries to apply the rulings and `policy-check.ts` tests it in
Chromium, through the product's proxy. This is measured behaviour of a
prototype. It is not a product feature and gives no authority to build one that
passes these writes. Each action ran twice: approved, then declined.

### Writes

The first candidate used timing. A write counted as the agent's during its action
and for 500 ms after it. That length was a guess.

| Write | Result |
| --- | --- |
| Form, worker or service worker POST after a click | one question; sent only if approved |
| Two identical POSTs from one click | two questions |
| POST two seconds after the click | refused without a question, though the click caused it |
| Background POST with no action | refused without a question |
| Background POST every 100 ms, around one click | **four questions; three or four writes delivered when approved**; the two earlier writes refused quietly |

The last row breaks the ruling: background writes must be refused, not asked
about. The answer was given for a click, and the page's own writes used it.

A second test made the two causes visible. The page sent a POST every 100 ms, and
the button sent one of its own. The `causes` command runs it.

| In control | Cause decided by | Questions | From the click | From the page's timer |
| --- | --- | --- | --- | --- |
| Agent, approving | timing | 5 | delivered | **4 delivered** |
| Agent, approving | nothing, so refuse | 0 | refused | refused |
| Person | timing | 0 | delivered | **3 delivered, silently** |
| Person | nothing, so refuse | 0 | refused | refused |

- Chromium marks requests with `hasUserGesture`. It was true for the click's
  request and for every timer request after the click. It proves nothing here.
- An earlier version of the prototype passed every write while a person had
  control. It delivered a POST that only the page had made.
- Refusing is the only tested behaviour that meets the rule. Its cost is high: a
  person cannot send a login form during takeover. No other signal was tested.

### Changes of control

| Case | Result |
| --- | --- |
| Approval arrives after a takeover | refused |
| Action starts in one turn and ends in the next turn or a takeover | first version: later writes were asked about as if they belonged to it; now refused |
| Approved request pauses again after a change of control | refused |
| Late ending of an old action, during a new action | the new action is not affected |

Only unit tests cover these cases. A write that was already released cannot be
recalled. That case was not run in Chromium.

### Labels

The label came from Chromium's accessibility tree, just before the click or
Enter. A short English word list decided whether to ask.

| Control | Asked |
| --- | --- |
| Local-only "Accept all", "Delete record" link, "Buy now" in nested elements | yes |
| Icon named "Delete" for screen readers; Enter in a form with a "Send" button | yes |
| Icon with no name, canvas, or another site's frame | yes, because the label could not be read |
| "Continue" link that deletes with GET | **no: the effect happened** |
| "Kaufen" (German for buy) | **no: the effect happened** |
| "Next" on a button that does more | **no: the effect happened** |

More languages would shrink the second gap. Nothing closes the first and third:
the page decides what its words mean. A label that changes between the check and
the click has the same effect as a misleading one; that case was not run.

### WebSockets

| Control | Page, worker, blob worker or service worker opens one | A click opens one and sends |
| --- | --- | --- |
| Notice `Network.webSocketCreated` | seen; the message had arrived | seen; the message had arrived |
| `Network.setBlockedURLs` for `ws://*` and `wss://*` | **not blocked** | **not blocked** |
| Added `connect-src http: https: data: blob:` policy | blocked and reported | blocked and reported |

- An ordinary `fetch` still worked under the added policy.
- Chromium ignored the policy when it was added to a document's response and the
  response was continued. The document had to be answered in full
  (`Fetch.fulfillRequest`). A new Chromium version needs this test again.
- The policy covers only pages loaded while it was in force. The test used
  `ws:`, not `wss:`, and did not cover WebTransport.

### Turns and takeover

Chromium kept one proxy address. The host switched what was behind it.

| Phase | Allowed host | Denied host | Page's own POST |
| --- | --- | --- | --- |
| Agent's turn | loads | blocked | refused |
| Between turns | blocked, navigation too | blocked | blocked |
| Person in control | loads | blocked | refused |
| After hand-back, no turn | blocked | blocked | blocked |
| Next agent's turn | loads | blocked | refused |

- The page's POST was not near any action, so timing refused it in each phase
  that had a network. The `causes` test shows how a click changes that.
- A response still arriving when the turn ended failed at once.
- Page scripts keep running between turns. Only the network stops. So a
  script could save up data and send it with a GET in the next permitted turn.
  That was not run.
- The takeover's proxy recorded its own refusals, with the same rules.
- Chromium itself tried to reach Google's hosts, during turns and takeover. The
  test proxy refused them. An implementation should turn those calls off.

### Inventory

| Action | How the browser can see it | Gap |
| --- | --- | --- |
| Submit, buy, send, delete | held request | who caused it; GET effects and WebSocket messages |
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

This is the measured limit of secret withholding. The proposed control is to
withhold the view when the check finds the text or cannot run. The product must
not promise that a typed secret can never reach the model.

## Access setting and input lock

Tests cover Always, Never and Ask: a missing, failed or late answer is not a
yes, and a yes covers one owner and one chat until the setting changes. The
input lock's results are in
[the live view report](live-browser-view-investigation.md#input-lock).

## Limits

Prototypes, on one Chromium version and one computer. The denied host was local.
No real site, login or payment page was used. The tests show how these controls behave; they
are not a complete security review.
