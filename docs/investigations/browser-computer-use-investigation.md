# One browser executor for two computer-use tools — 2026-12-30

Timeboxed investigation for [#3122](https://github.com/schlessera/brain-kit/issues/3122),
part of [#3120](https://github.com/schlessera/brain-kit/issues/3120).
Inspected main: `8611cd4b3f3140633533a8772c457ae73d2378bc`.

## Answer

- **One executor can serve both.** Claude's `computer_toolset_20260801` and
  OpenAI's `computer` map onto the same small set of actions, with screenshot
  sizing and coordinate mapping in one place.
- **Neither installed main-chat backend supports native control today.** Pi
  drops the model's computer call without an error. The Claude Agent SDK offers
  no way to request the toolset.
- **A delegated loop needs its own provider call.** The installed vendor SDKs
  have the types for it. No such loop has been run against a provider.
- **Cost, speed and success per task are unmeasured.** They need paid runs,
  which nobody has authorized. A script played the model in every run below.

## Executor evidence

Chrome 153.0.8010.12, Bun 1.4.2, offline, fictional pages. The code is in
`experiments/live-browser/`.

| Check | Result |
| --- | --- |
| Five tasks, two vocabularies, two page sizes, eight repeats | 160 of 160 passed; no form was submitted |
| Claude's 17 tools | all run; a drag that starts on selected text becomes a native text drag |
| Claude batch with a failing call | later calls are answered as not executed |
| OpenAI `actions` with a failing action | stops; the failure needs its own message, because `computer_call_output` has no error field |
| Approval refused | nothing is sent to the page |
| Takeover in the middle of a click | the click is reported as unknown and not repeated |
| OpenAI safety checks | nothing runs until each one is acknowledged |

The tasks were search and read, a multi-page form without submitting,
pagination, a cookie banner, and a small-text table. The last one proves that
the zoomed image was returned, not that a model can read it.

**A screenshot can race a page change.** After Enter or a link click, Chromium
sometimes refuses the capture with `Not attached to an active page` or
`Target closed`. The executor now looks again for up to three seconds. It asks
the input lock before each try, so it cannot capture the page after a takeover.

Differences the adapters must handle:

- OpenAI has no zoom, and its `wait` has no duration. The vendor's samples wait
  two seconds.
- OpenAI's `back` and `forward` mouse buttons are refused.
- Claude can ask for a longer wait or key hold than the executor allows. The
  executor caps both at ten seconds and refuses more.

## Support matrix

| Path | Installed version | Native computer use | Evidence |
| --- | --- | --- | --- |
| Main chat, Claude | Agent SDK 0.3.293 | Refuse | No toolset option in its types, and the toolset names do not occur in its binary. Not run. |
| Main chat, Pi with OpenAI | `pi-ai` 1.8.0 | Refuse | Run against a local stand-in for the API. The request can carry the tool. A returned `computer_call` disappears: empty content, stop reason `stop`, no error, safety checks lost. |
| Delegated, Claude API | `@anthropic-ai/sdk` 0.129.0 | Types present; unproven | Adapter tested with scripted calls only |
| Delegated, OpenAI Responses | `openai` 7.59.0 | Types present; unproven | Adapter tested with scripted calls only |
| Tools that return images over MCP | any | Not native | They work as ordinary tools, which is a different claim |

The Pi result matters for safety. If brain-kit sent the tool today, a turn would
end normally while the model's request and its safety checks vanished.

### Refusals for the delegated profile

The rulings on #3122 require an explicit profile and no silent substitution.
The implementation should refuse before it opens a browser or calls a provider
when the profile is missing, names an unknown provider or model, names a pair
outside the proven matrix, lacks credential or recipient authority, or exceeds
the current budget. Today the proven matrix is empty, so every profile would be
refused. No default model is recommended.

## Safety signals

- **OpenAI** returns `pending_safety_checks`. Each one maps to a card that a
  person must answer. The run stops until then. The documentation shows no
  sample for acknowledging a check and resuming.
- **Claude** steers the model when a screenshot looks like prompt injection. The
  documentation describes no structured signal, so there is nothing to show on
  a card. brain-kit's own approval must not depend on one.
- OpenAI's guide says that a model's request to act is not user permission.
  That matches the separate approval in
  [the browser authority record](../decisions/live-browser-authority.md).

## Screenshot size

Vendor documentation read on 2026-12-30:

| | Claude | OpenAI |
| --- | --- | --- |
| Limit | 2,576 px edge and 4,784 tokens | 65,535 px edge and 30,000 patches |
| Unit | 28 px squares | 32 px squares |
| 1280 by 800 screenshot | 1,334 tokens | 1,000 patches |
| Fixed definitions | about 4,500 tokens, 410 fewer without zoom | none listed |

The unit counts are arithmetic from those rules, not measured usage. The
history is append-only, so each later step sends every earlier screenshot again,
at the cached rate when the cache holds. A task's cost therefore depends on its
number of steps, which only a real run shows.

`gpt-6.1-terra` lists $1 per million input tokens, $0.05 cached and $5 output,
with input doubled above 272,000 tokens. Its image multiplier is not published,
so no price per screenshot is given here.

## Open product question

`@anthropic-ai/sdk` 0.129.0 also has a browser toolset, `BrowserToolset20260801`.
It works on page elements and tabs instead of pixels. The issues mention only
the computer toolset. Options:

- **Computer toolset only (recommended for now).** One executor serves both
  vendors, and it matches what the rulings describe.
- **Browser toolset for Claude.** It may need fewer screenshots. It needs a
  second executor and its own safety study.

## What remains

A bounded, authorized run of the same five tasks on public pages, for each
delegated candidate. Record success, steps, wall time, tokens and list price.
It needs the maintainer to choose the models, supply credentials and set a
spending cap. The installed `pi-ai` and Agent SDK need to be checked again when
their versions change.

No decision record is written, because no combination is proven yet.
