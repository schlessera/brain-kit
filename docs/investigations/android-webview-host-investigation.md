# An Android WebView as a second browser host — 2026-12-30

Timeboxed investigation for [#3124](https://github.com/schlessera/brain-kit/issues/3124),
part of [#3120](https://github.com/schlessera/brain-kit/issues/3120).
Inspected main: `8611cd4b3f3140633533a8772c457ae73d2378bc`.

## Recommendation

**Defer it, and add no browser-host seam now.** Current source suggests that an
app can control its own WebView without ADB. No device or emulator was
available, so this is unproven. Two limits matter even if it works:

1. The phone's traffic does not pass through the host's network proxy, which
   [the browser authority record](../decisions/live-browser-authority.md)
   requires.
2. Android can stop or freeze the app when it leaves the screen, so an agent
   could not rely on it.

This is a recommendation, not a decision record. The server browser should be
built first in any case.

## What the source says

Read on 2026-12-30: Chromium main at
[`6f8ba8e2`](https://chromium.googlesource.com/chromium/src/+/6f8ba8e2ac6d04e11292e7544f7b1818e3bfd3f4/),
and Android platform policy main. A shipped WebView can differ.

| Question | Source | Reading |
| --- | --- | --- |
| Where is the endpoint? | `aw_devtools_server.cc` | An abstract Unix socket, `webview_devtools_remote_<process id>`. It opens when debugging is enabled in the app, not when ADB is. |
| May the app connect to itself? | `devtools_auth.cc` | Yes, if its user and group numbers match and the user has a name. The rule also admits `root` and `shell`. |
| Does Android's policy allow it? | `domain.te` | A process may connect to a Unix stream socket of its own domain. |
| Can another app connect? | `devtools_auth.cc` | No, unless it shares the user number. |
| Is a release build different? | [WebView reference](https://developer.android.com/reference/android/webkit/WebView#setWebContentsDebuggingEnabled(boolean)) | Debugging is off unless the app turns it on. The reference calls it a security liability for production builds. |
| Does the connection need an origin? | `devtools_http_handler.cc` | A foreign `Origin` header is refused. A native client can leave it out. |
| Will the screencast work? | `page_handler.cc` | The code has an Android branch. WebView draws through the app's own view, so frames may stop when that view is hidden. Untested. |

**Exposure.** Anyone with a debugging shell on the phone, or root, can read and
control every WebView in the app while debugging is on. That includes a page
where a person types a password. #3123's rules do not cover this case.

## Background limits

- A hidden activity's process can become *cached*. Android may then stop it at
  any time ([process lifecycle](https://developer.android.com/guide/components/activities/process-lifecycle)).
- On Android 14 and later, a cached app is frozen after ten seconds and its TCP
  connections are closed
  ([cached apps freezer](https://source.android.com/docs/core/perf/cached-apps-freezer)).
- A foreground service keeps the process alive. From Android 14 it needs a
  declared type and permission. No listed type describes a browser relay;
  `specialUse` is the likely one, and the store reviews it
  ([service types](https://developer.android.com/develop/background-work/services/fgs/service-types)).
- A running process does not prove that a hidden WebView still draws. That
  needs a device.

## Relay prototype, on a computer only

`relay.ts` and `relay-check.ts` in `experiments/live-browser/` test the relay's
shape against desktop Chromium. **This says nothing about WebView.**

The page's side dials the server, so nothing listens on the phone. It passes
only a fixed list of 13 commands.

| Check | Result on desktop Chromium |
| --- | --- |
| Wrong token | no session |
| Navigate and evaluate | works |
| Open a `file:` address, read all cookies, create a target | refused by the page's side |
| #3122's executor: click, type, click, screenshot | passes unchanged |
| Touch scrolling, composed text, screencast with acknowledgement | works; three swipes scrolled 1,188 px |
| Server connection lost | capture stops; the unanswered command is reported as unknown |
| Reconnect | new session, same page |

The executor, frames and input need nothing outside that list. A WebView would
have to support each one:

`Page.enable`, `Page.navigate`, `Page.getLayoutMetrics`,
`Page.captureScreenshot`, `Page.startScreencast`, `Page.stopScreencast`,
`Page.screencastFrameAck`, `Runtime.evaluate`, `Input.dispatchMouseEvent`,
`Input.dispatchTouchEvent`, `Input.dispatchKeyEvent`, `Input.insertText` and
`Input.imeSetComposition`.

## What remains

Everything about a real WebView. It needs a spare phone with Android 15 or
later, an Android build machine, and a disposable app that holds no personal
data.

1. Build a release-mode app with one WebView that shows a bundled fictional
   page. Call `WebView.setWebContentsDebuggingEnabled(true)` in the app.
2. Turn off developer options and unplug the phone.
3. From the app, open a `LocalSocket` in the abstract namespace to
   `webview_devtools_remote_` followed by `Process.myPid()`. Request `/json`,
   then open the page's `webSocketDebuggerUrl` over the same kind of socket,
   without an `Origin` header. Record the answer or the exact error.
4. Repeat with debugging off, and from a second app with another user number.
   Both must fail.
5. Connect the page to the relay. Run each command in the list above. Record
   which ones are missing.
6. During a screencast, press Home, lock the screen for a minute, and switch
   networks. Repeat with a foreground service. Record when frames, scripts and
   the connection stop and whether they return.
7. Record the phone model, Android version, WebView package and version, build
   type and commands. Leave out serial numbers and addresses. An emulator run
   is useful, but record it separately.

Reconsider the seam only if steps 3 to 6 succeed and the phone's traffic can be
held to the same network rules.
