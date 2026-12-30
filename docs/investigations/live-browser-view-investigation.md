# Live browser view and takeover — 2026-12-30

Timeboxed investigation for [#3121](https://github.com/schlessera/brain-kit/issues/3121),
part of [#3120](https://github.com/schlessera/brain-kit/issues/3120).
Inspected main: `8611cd4b3f3140633533a8772c457ae73d2378bc`.

## Answer

On a computer, yes. A server-side Chromium can stream a page and accept human
input over one WebSocket, and a server-held lock keeps the agent out while a
person has control.

**On a phone, unknown.** No phone was available. Every number below comes from
a second desktop Chromium that emulates a 412 by 800 phone screen, over links
shaped in software. That does not qualify the live view or the screenshot
fallback for release. [What remains](#what-remains) gives the exact steps.

## Setup

- Chrome 153.0.8010.12, Bun 1.4.2, `puppeteer-core`, a 16-core computer under
  other load (load average 8 to 25). CPU figures are percent of one core.
- Offline container, Chromium sandbox on, DevTools over a private pipe.
- Each figure is one four-second sample. Two values are two separate runs.
- Frame age is the time from Chromium's capture to the viewer's drawing.
- The code and commands are in `experiments/live-browser/`.

## Frames while the whole page scrolls

1280 by 800, JPEG quality 70, about 93 kB a frame. This is a worst case.

| Link | View | Frames/s | Age p50, ms | kB/s |
| --- | --- | --- | --- | --- |
| Loopback | newest frame, 2 in flight | 60 / 59 | 29 / 56 | about 5,500 |
| 60 ms, 12/5 Mbit/s | newest frame, 1 in flight | 8 / 8 | 124 / 122 | 744 |
| | newest frame, 2 in flight | 15.5 / 15.5 | 140 / 130 | 1,446 |
| | newest frame, 4 in flight | 16.5 / 16.5 | 266 / 257 | 1,534 |
| | viewer asks for each frame | 15.5 / 15.5 | 196 / 179 | 1,447 |
| | 640 wide, quality 50, 2 in flight | 22.5 / 24.5 | 105 / 85 | 653 |
| 200 ms, 1.5/0.5 Mbit/s | newest frame, 1 in flight | 1.5 / 1.5 | 635 / 631 | 140 |
| | newest frame, 2 in flight | 2.2 / 2.2 | 946 / 942 | 211 |
| | newest frame, 4 in flight | 2.2 / 2 | 1,929 / 1,960 | 200 |
| | viewer asks for each frame | 2.2 / 2.2 | 1,410 / 1,389 | 210 |
| | 640 wide, quality 50, 2 in flight | 5.7 / 6 | 324 / 277 | 156 |
| | stills, at most 4 a second | 1.2 / 1.2 | 665 / 634 | 117 |

- **Pacing.** Release Chromium's next frame at once, keep only the newest and
  allow two undrawn frames. A larger window adds delay without adding frames.
- **Slow links need smaller frames.** On the slow link, halving the width and
  lowering the quality cut the age by about two thirds.
- **Thumbnail.** 320 wide, quality 50, 2 frames/s costs 8 kB a frame and about
  16 kB/s. Chromium still used 48 to 74% of a core while the page moved.
- **Delaying acknowledgements is worse.** Releasing Chromium only twice a
  second made thumbnails about 430 ms old, and both runs missed the page's
  final state.
- **Idle pages are free.** No frames, about 1% of a core.
- **Mobile page, 412 by 800.** 58 to 60 frames/s, 25 kB a frame, 45 to 68% of
  a core on loopback.
- **Server cost.** While scrolling: 129 to 159% of a core for Chromium and 13
  to 16% for the relay. Memory was 220 to 243 MB PSS in 12 processes.

## Input

| Link | Tap to drawn change, live, p50 / max ms | Same, stills at 4 frames/s |
| --- | --- | --- |
| Loopback | 39 / 52, 29 / 41 | 123 / 181, 123 / 174 |
| 60 ms, 12/5 Mbit/s | 189 / 207, 141 / 157 | 393 / 465, 339 / 406 |
| 200 ms, 1.5/0.5 Mbit/s | 666 / 698, 642 / 647 | 1,123 / 1,291, 1,102 / 1,228 |

These worked in the emulated viewer: accented text, Backspace, arrows, Enter,
Japanese composition, touch scrolling without stray clicks, a file chooser, a
popup and the return from it, a confirm dialog, and a date typed as keys.

**These did not:** an open `<select>` list and the date picker never appear in
the frame. The arrow keys and Enter still select an option. The product view
needs its own option list and date control.

Composition events came from the viewer page. No real soft keyboard was used.

## Input lock

| Case | Result |
| --- | --- |
| Agent loop during takeover | 0 agent inputs reached the page |
| Agent click that never confirms | settles after about 510 ms as `unknown`, not repeated |
| Viewer disconnects, then reconnects | a person still owns input; the old controller cannot hand back |
| Command from an earlier generation | refused |
| Agent acts straight after hand-back | refused until it takes a fresh look |
| Takeover while the agent holds a button | released outside the page: no click on the control |
| Wrong token, or another origin | socket closed, or refused |

A viewer that navigates to another page kept its socket for at least two
seconds. A closed socket is therefore a late sign that the person has gone.

## Suggested starting values

These are for a phone test, not product settings: 1280 by 800 page, quality 70,
newest frame, two in flight; 640 wide at quality 50 when frame age passes about
300 ms; 320 wide at 2 frames/s for the thumbnail; a 500 ms wait for a running
agent action at takeover.

No decision record is written. The transport and view size bind later work only
once a phone confirms them.

## Limits

The links have fixed delay and rate, with no loss, jitter or radio wake-up. The
scripted agent is not a model. One browser ran at a time. Phone decoding,
battery, heat, real touch and real keyboards are unmeasured.

## What remains

A person with a mid-range Android phone on mobile data follows
[the phone steps](../../experiments/live-browser/README.md#measuring-on-a-phone).
Live view and stills each need their own pass. Until one of them passes, #3125
and #3126 stay blocked on #3121.
