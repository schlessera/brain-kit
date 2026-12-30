# Live browser prototypes

Throwaway code that measures an agent-driven browser with human takeover
([#3120](https://github.com/schlessera/brain-kit/issues/3120)). It is not
product code and nothing imports it. Every page is fictional and offline.

Each script runs in a container with no network and Chromium's own sandbox on.
DevTools uses a private pipe, never a port.

```sh
export LIVE_BROWSER_IMAGE=<image with the pinned Chromium>
export LIVE_BROWSER_SECCOMP=<seccomp profile that allows user namespaces>
export LIVE_BROWSER_BUN=<Bun binary, if not the one on PATH>
experiments/live-browser/run.sh measure.ts 0
bun run test experiments/live-browser.test.ts
```

| Script                                                    | What it answers                                                                                                                                                                                        |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `measure.ts 0`, `1`, `2`, `pages`                         | Frame rate, age, bytes and CPU on loopback, two shaped links, and other page types ([#3121](https://github.com/schlessera/brain-kit/issues/3121)).                                                     |
| `tasks.ts`, `members.ts`, `passthrough.ts`                | One executor behind two native computer-use tools, and what Pi does with a native call ([#3122](https://github.com/schlessera/brain-kit/issues/3122)).                                                 |
| `channels.ts`, `actions.ts`, `boundary.ts`                | Network, approval, profile and typed-secret boundaries ([#3123](https://github.com/schlessera/brain-kit/issues/3123)).                                                                                 |
| `policy-check.ts` `actions`, `sockets`, `turns`, `causes` | The rulings on writes, WebSockets, labels and networking between turns (#3123). `causes` shows that timing cannot tell the page's writes from the click's. `sockets` also takes `blocked` or `header`. |
| `relay-check.ts`                                          | A page relay that dials out, on desktop Chromium only ([#3124](https://github.com/schlessera/brain-kit/issues/3124)).                                                                                  |
| `interactions.ts`                                         | Takeover, typing, IME, selects, files, popups, scrolling and the input lock (#3121).                                                                                                                   |

## Measuring on a phone

`serve.ts` holds one session open for a person. It listens on loopback only.
The person running it needs their own authenticated HTTPS front that forwards
to that port and keeps the `Host` header. Never publish the port itself, and
never add a DevTools port.

```sh
LIVE_BROWSER_CHROME=<chromium> bun experiments/live-browser/serve.ts mobile form
LIVE_BROWSER_CHROME=<chromium> bun experiments/live-browser/serve.ts desktop scroll
```

It prints `http://127.0.0.1:<port>/#<token>`. On the phone, open the front's
address with the same `/#<token>`. Wi-Fi off, then:

1. Scene `scroll`: press **Full view**, then **Measure 10 s**. Repeat with
   **Thumbnail** and **Stills**. The terminal prints one JSON line each time.
2. Scene `tap`: press **Take over**, then **Measure 10 s**.
3. Scene `form`: press **Take over** and **Keyboard**. Type a word with
   autocorrect, a word in a composing keyboard, and delete one. Scroll with a
   finger. Open the select, the date field, the file field and the popup.
4. Lock the phone for a minute, unlock it, and check that the agent did not
   get control back. Then press **Hand back**.

Record the phone's model and Android version, the browser's version, the
network type, the printed lines, and what failed. Leave out names, addresses
and network identifiers.
