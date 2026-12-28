# Reload stability in a built consumer

This is a local diagnostic for [#1714](https://github.com/schlessera/brain-kit/issues/1714).
From the checkout root, use a new output directory for each run.

```sh
bun install --frozen-lockfile
bun run build
scripts/probes/reload-stability/run.sh /tmp/reload-baseline
bun scripts/probes/reload-stability/report.ts /tmp/reload-baseline
```

The runner prepares the capture font cache, then uses the pinned Playwright
image and the route-free browser entry point with networking disabled. It
serves a minified browser build of the package exports and compiled CSS on
loopback. A disposable Odysseus notebook and a scripted backend supply the
content. No provider turns occur. Keep JSON and PNG diagnostics local, separate
from the settled screenshot tests. Rebuild after product edits.

## Frozen cases and measures

Three repetitions at 320×740, 768×1024, 1280×800 and 1600×1000, DPR 1,
en-US, light OS preference, July 12 2026. Each pair starts in a new browser
context with prefixed preferences, then reloads the same document URL with
HTTP caches intact. The runner checks navigation type and transferred JS
bytes. The report checks successful TTF transfers on the first load and
zero transferred bytes on reload. Failures are uncached HTTP 503 responses.
Delays add 600 ms to each matched request reaching the server. Parallel
connections can queue. File content is fetched again on reload.

| View                                             | Stored scheme       | Resource condition                                   |
| ------------------------------------------------ | ------------------- | ---------------------------------------------------- |
| Empty chat                                       | dark                | normal, denied localStorage getter                   |
| Restored raft chat                               | light               | normal, host sets theme before CSS, failed fonts     |
| Restored raft chat                               | dark                | delayed fonts                                        |
| Raft Markdown file                               | system, dark, light | normal, delayed content, failed content respectively |
| Graph with stale metadata and two isolated notes | dark, light         | normal, delayed app CSS respectively                 |
| Empty chat                                       | system              | failed app CSS                                       |

Observe from navigation to 1,800 ms of real time. An init script samples
each animation frame and retains changes. For each visible selector it
records x, y, width, height and, for text, the nearest nonzero ancestor
scroll offset. Text ranges give line counts and widths. The first and
settled PNG captures use the compositor without a font wait. Capture times
are request times. The early sample waits for main or an error, and for
the delayed-font case it targets the restored answer. CDP reports rendered
faces separately from requested CSS weights. Resource paths exclude query
strings. Each JSON retains individual shifts and affected nodes, including
recent input. CLS uses the largest window with gaps under a second and
span under five seconds, excluding recent input. This measures startup
only. A shifted node is evidence of movement, not proof of its cause.

FCP comes from Paint Timing. Content is the first frame with the welcome
heading, answer paragraph, note paragraph or Graph result heading. Hit is
the first center hit on the enabled composer, file control (Close Files or
the first reading toolbar button) or Graph mode. Focus is exercised after
the window, before recovery. A hit does not demonstrate a completed action.
The server fixture reports real worker restrictions, including missing
bubblewrap and, in rootless Docker, an elevated server inside the container.
No claim here covers an installed service worker or a generated host.

## Baseline before repairs

Measured at `2a24ec9437bbcc7ee8960427a54043e71a816ee5` with Bun 1.4.4,
Chromium 153.0.8010.12, Playwright image digest
`eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27`,
client tree `4abb9df69dc882e19ada391cd2759c91905c598d10cf418ab3095aa662139c7b`,
font lock `3ec58a552059527131bda0277703425243a63aa311d58b67201a7b2c9fe136ad`.
The report emits nearest-rank median, p95 and maximum per case and cache.
Below are the totals across all 288 documents. Timings are milliseconds
and include only observed events. A blank page can score zero CLS.

| Cache | CLS (144)          | FCP (132)       | Content (120)         | Hit                         | Settled focus |
| ----- | ------------------ | --------------- | --------------------- | --------------------------- | ------------- |
| Cold  | .090 / .342 / .539 | 168 / 732 / 912 | 253 / 812.3 / 992.4   | 186.9 / 763.9 / 957.5 (129) | 123/144       |
| Warm  | .096 / .432 / .459 | 80 / 132 / 284  | 125.2 / 665.3 / 695.4 | 77.9 / 329.7 / 424.5 (126)  | 123/144       |

- All 24 denied starts had a blank body, no FCP and a SecurityError (#6638).
  Missing CSS broke layout and left only 6/24 focus successes. In the first
  320px case the field started at y=1022.78 on a 740px screen
  ([template #73](https://github.com/schlessera/brain-hosting-template/issues/73)).
  All 12 CSS and 12 font pairs recovered on fault-free reload. All 12 failed
  file pairs showed an error and recovered the note through Try again.
- The other 240 documents all focused successfully. Shell and primary
  navigation ranges were zero. Main moved from y=1 to 46 as Storage appeared
  in every case (#6640). All 120 styled light or system starts without early
  initialization showed charcoal (12,14,18) before paper (236,231,220).
  None of the 24 early controls switched color (#6639).
- Six of 12 delayed cold chats rewrapped, versus zero warm. At 320px on
  repetition 1 the early capture began at 289 ms. The CSS requested 400
  at 14px. WenQuanYi Zen Hei and its mono companion gave way to Plus Jakarta
  Sans Regular and SemiBold and JetBrains Mono SemiBold. Font responses
  finished at 726–1327 ms. The answer went from three lines to four, height
  71.39 to 95.19, text width 283.28 to 269, ancestor scroll 0 to 138 (#6642).
  Failed fonts kept readable fallback text. Peak CLS was .539 on cold
  repetition 3, with composer-area sources at 239 and 717 ms and main at
  770 ms. Warm CLS peaked at .459 in the 320px early-theme control.
- Reading position also changed during history restoration, entry motion and
  optional host notices (#6644). The largest answer y range was 153.5px.
  The composer gained 16px of width as the mic changed (#6646). Desktop
  Graph mode moved 78.5px including the main offset and stale strip (#6645).
  The desktop delayed-file title and toolbar moved down 17px on all 12
  starts (#6641). The title box also yielded up to 248px to incoming actions.
  Track that width separately from text displacement and the deliberate
  phone and tablet drawer entrance (up to 560px horizontally).

## Proposed bounds for comparisons

From first appearance through 1,800 ms, allow at most 1 CSS px of range in
each stable rectangle coordinate and size, reading scroll and input position.
Use the shell, navigation, main, title, first toolbar or mode control,
reading paragraph and textarea. This absorbs subpixel rounding while still
catching the smallest measured 1.27px mic step. Require zero changes in line
count for unchanged text, zero wrong-scheme frames and zero avoidable shift
score. Report intentional transitions and newly available actions separately.
Exceptions need review with measured limits.

Require FCP, meaningful content or an honest error, and an enabled hit by
1,000 ms, plus 600 ms for a deliberately delayed response. Normal content
peaked below 500 ms and even the delayed CSS case reached content by 992.4 ms.
The extra margin accommodates slower machines while leaving observation
time after the deadline. Require real focus and recovery separately. These
are comparison proposals for this fixture, not service guarantees.

Pass a case substring for one pair per match. A final `verify` requests
regression assertions. The following negative control injects a 64px main
margin after 900 ms. It produced a main attribution from x=0 to 64 and
failed `main x moved` (64 versus 0). Restoring the case passed both loads.

```sh
scripts/probes/reload-stability/run.sh /tmp/reload-negative 320-empty-dark-normal mutate
scripts/probes/reload-stability/run.sh /tmp/reload-control 320-empty-dark-normal verify
```
