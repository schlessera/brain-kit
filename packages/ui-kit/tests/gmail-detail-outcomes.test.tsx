/**
 * The rest of a cut Gmail body, by what the detail route actually answered
 * (#4653; design brief of 2026-12-04 §3, rulings Q3–Q5): a changed body, and
 * a failure classified by who answered, in the shared detail section. The
 * stories under `stories/google/GmailMessage.stories.tsx` assert the same in
 * Chromium, at both widths and in both themes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import { herdsMessage, herdsRest } from "../fixtures/gmail.js";
import { GitHubDetailSection } from "../src/github/GitHubDetailSection.js";
import {
  GmailMessage,
  type GmailBodyDetail,
  type GmailDetailFailure,
  type GmailDetailState,
} from "../src/google/GmailMessage.js";

function draw(element: ReactElement): Document {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document as unknown as Document;
}

const READ_LINE = "Brain read the first 32,768 of 49,152 characters.";
const COULD_NOT = "Couldn't load the rest of this message.";

const message = (detail: GmailBodyDetail) => (
  <GmailMessage
    view="content"
    message={{ ...herdsMessage, detail: { onLoad: () => {}, onRetry: () => {}, ...detail } }}
  />
);

/** What the section draws, in order (its live region apart), and what that region says. */
function section(doc: Document, state: GmailDetailState) {
  const el = doc.querySelector(`[data-gmail-detail='${state}']`)!;
  const drawn = [...el.children].filter((child) => child.getAttribute("role") !== "status");
  return {
    el,
    notice: drawn
      .filter((child) => !child.hasAttribute("data-bk-button"))
      .map((child) => child.textContent)
      .join(""),
    buttons: [...el.querySelectorAll("[data-bk-button]")].map((b) => b.textContent),
    announced: el.querySelector("[role='status']")!.textContent,
  };
}

// The 2026-12-04 table, row by row: state and outcome, the notice, whether Try again shows, and
// what the live region says (the notice itself, for every row this issue adds).
const ROWS: [
  label: string,
  state: GmailDetailState,
  failure: GmailDetailFailure | undefined,
  notice: string,
  retry: boolean,
][] = [
  [
    "changed",
    "changed",
    undefined,
    "The rest can't be shown: this message in Gmail no longer starts with what Brain read. What Brain read is still shown above.",
    false,
  ],
  [
    "error · by gmail · 503",
    "error",
    { by: "gmail", status: 503 },
    `${COULD_NOT} Gmail answered 503.`,
    true,
  ],
  [
    "error · by gmail · forbidden",
    "error",
    { by: "gmail", status: "forbidden", reason: "insufficient_scope" },
    `${COULD_NOT} Gmail refused access to it.`,
    false,
  ],
  [
    "error · by host · 502",
    "error",
    { by: "host", status: 502, reason: "host_http_502" },
    `${COULD_NOT} Brain's server answered 502.`,
    true,
  ],
  [
    "error · by host · invalid_input",
    "error",
    { by: "host", status: "invalid_input", reason: "malformed_id" },
    `${COULD_NOT} Brain's server refused the request.`,
    false,
  ],
  [
    "error · by host · forbidden",
    "error",
    { by: "host", status: "forbidden", reason: "not_owner" },
    `${COULD_NOT} Brain's server didn't allow it for this login.`,
    false,
  ],
  [
    "error · by none",
    "error",
    { by: "none", reason: "host_no_answer" },
    `${COULD_NOT} No answer from Brain's server.`,
    true,
  ],
  [
    "unavailable · not_connected",
    "unavailable",
    { by: "host", reason: "not_connected" },
    "The rest can't load: no Google account is connected to this brain now. What Brain read is still shown above.",
    false,
  ],
  [
    "unavailable · restricted",
    "unavailable",
    { by: "host", reason: "restricted" },
    "The rest can't load: Google access for this brain was revoked. What Brain read is still shown above.",
    false,
  ],
  [
    "unavailable · revoked",
    "unavailable",
    { by: "host", reason: "revoked" },
    "The rest can't load: Google access for this brain was revoked. What Brain read is still shown above.",
    false,
  ],
];

describe("each row of the owner copy table", () => {
  test.each(ROWS)("%s", (_label, state, failure, notice, retry) => {
    const doc = draw(message({ state, ...(failure ? { failure } : {}), onRetry: () => {} }));
    const s = section(doc, state);
    // Q3: the host's reason token is never printed, and no failure says Gmail didn't answer.
    const shown = doc.body.textContent ?? "";
    expect(shown, "GMAIL_DETAIL_NO_HOST_REASON_LINE").not.toContain("Host reason");
    if (state === "error" && failure?.reason)
      expect(shown, "GMAIL_DETAIL_NO_REASON_TOKEN").not.toContain(failure.reason);
    expect(shown, "GMAIL_DETAIL_NEVER_DIDNT_ANSWER").not.toContain("Gmail didn't answer");
    expect(s.notice, "GMAIL_DETAIL_OUTCOME_NOTICE").toBe(notice);
    expect(s.announced, "GMAIL_DETAIL_OUTCOME_ANNOUNCED").toBe(notice);
    expect(s.buttons, "GMAIL_DETAIL_OUTCOME_TRY_AGAIN").toEqual(retry ? ["Try again"] : []);
    expect(
      doc.querySelector("[data-brain-read]")!.textContent,
      "GMAIL_DETAIL_BRAIN_READ_SAME",
    ).toBe(READ_LINE);
    // A failure is red; a body that changed, or a source that can't be reached, is not.
    expect(s.el.innerHTML.includes("chip-border-red"), "GMAIL_DETAIL_TONE").toBe(state === "error");
  });

  test("changed never says Gmail isn't available, and offers nothing to press", () => {
    const s = section(
      draw(message({ state: "changed", onRetry: () => {}, onLoad: () => {} })),
      "changed",
    );
    expect(s.notice, "GMAIL_DETAIL_CHANGED_NOT_UNAVAILABLE").not.toContain("isn't available");
    expect(s.notice, "GMAIL_DETAIL_CHANGED_COPY").toContain(
      "no longer starts with what Brain read",
    );
    expect(s.buttons, "GMAIL_DETAIL_CHANGED_NO_ACTION").toEqual([]);
  });

  test.each([null, "policy_off", undefined])(
    "unavailable with reason %p keeps the generic copy",
    (reason) => {
      const doc = draw(
        message({
          state: "unavailable",
          ...(reason === undefined ? {} : { failure: { by: "host" as const, reason } }),
        }),
      );
      const s = section(doc, "unavailable");
      expect(s.notice, "GMAIL_DETAIL_UNAVAILABLE_GENERIC").toBe(
        "The rest of this message can't load: Gmail isn't available to this brain right now. What the tool returned is still shown above.",
      );
      expect(s.announced).toBe(
        "The rest of this message can't load: Gmail isn't available to this brain right now.",
      );
    },
  );

  test("an error with no classified failure draws what it always did", () => {
    const answered = section(draw(message({ state: "error", errorStatus: 502 })), "error");
    expect(answered.notice).toBe(`${COULD_NOT} Gmail answered 502.`);
    expect(answered.buttons).toEqual(["Try again"]);
    const silent = section(draw(message({ state: "error" })), "error");
    expect(silent.notice).toBe(`${COULD_NOT} Gmail didn't answer.`);
    expect(silent.announced).toBe(COULD_NOT);
  });

  test("a classified failure wins over errorStatus", () => {
    const s = section(
      draw(message({ state: "error", errorStatus: 503, failure: { by: "host", status: 502 } })),
      "error",
    );
    expect(s.notice, "GMAIL_DETAIL_FAILURE_WINS").toBe(`${COULD_NOT} Brain's server answered 502.`);
  });
});

// #6057: a slice that starts past the body's start never began with what Brain read, so its `changed` says the message
// no longer has it in the same place; a body read from its start keeps its own words.
describe("changed, for a slice that starts past the body's start", () => {
  const slice = (offset: number) => (
    <GmailMessage
      view="content"
      message={{
        ...herdsMessage,
        untrusted: {
          ...herdsMessage.untrusted,
          body: herdsMessage.untrusted.body!.slice(0, 600),
          bodyOffset: offset,
        },
        detail: { state: "changed" },
      }}
    />
  );
  test("says the message no longer has what Brain read in the same place, and offers nothing to press", () => {
    const s = section(draw(slice(22_000)), "changed");
    const words =
      "The rest can't be shown: this message in Gmail no longer has what Brain read in the same place. What Brain read is still shown above.";
    expect(s.notice, "GMAIL_DETAIL_SLICE_CHANGED_COPY").toBe(words);
    expect(s.announced, "GMAIL_DETAIL_SLICE_CHANGED_ANNOUNCED").toBe(words);
    expect(s.buttons, "GMAIL_DETAIL_SLICE_CHANGED_NO_ACTION").toEqual([]);
  });
  test("a body read from its start still says it no longer starts with what Brain read", () => {
    expect(section(draw(slice(0)), "changed").notice, "GMAIL_DETAIL_START_CHANGED_COPY").toBe(
      "The rest can't be shown: this message in Gmail no longer starts with what Brain read. What Brain read is still shown above.",
    );
  });
});

describe("GitHub's detail section is unchanged", () => {
  test("its error still says GitHub answered, or didn't, and keeps Try again", () => {
    const doc = draw(
      <GitHubDetailSection state="error" noun="commits" object="pull request" idleLabel="Show" />,
    );
    const el = doc.querySelector("[data-github-detail='error']")!;
    expect(el.textContent, "GITHUB_DETAIL_ERROR_UNCHANGED").toBe(
      "Couldn't load commits.Couldn't load commits. GitHub didn't answer.Try again",
    );
    const status = draw(
      <GitHubDetailSection
        state="error"
        noun="commits"
        object="pull request"
        idleLabel="Show"
        errorStatus={502}
      />,
    );
    expect(status.querySelector("[data-github-detail='error']")!.textContent).toBe(
      "Couldn't load commits. GitHub answered 502.Couldn't load commits. GitHub answered 502.Try again",
    );
  });
});

/* ── Focus, mounted ──────────────────────────────────────────────────────── */

const saved = new Map<string, PropertyDescriptor | undefined>();
let win: Window;
let root: Root | undefined;
let host: HTMLElement;

beforeAll(() => {
  win = new Window();
  for (const [key, value] of Object.entries({
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  win.document.body.innerHTML = "";
});
afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function mount(element: ReactElement) {
  host = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.appendChild(host as never);
  root = createRoot(host);
  act(() => root!.render(element));
}

const active = () => win.document.activeElement as unknown as HTMLElement | null;
const body = () => host.querySelector<HTMLElement>("[data-gmail-message-body]")!;
const press = (el: HTMLElement) =>
  act(() => {
    el.focus();
    el.click();
  });

describe("focus after a control removes itself", () => {
  test("Show the rest, answered with changed: focus is on the message body, and the change is announced", () => {
    const asked: string[] = [];
    const render = (detail: GmailBodyDetail) =>
      message({ ...detail, onLoad: () => asked.push("load") });
    mount(render({ state: "idle" }));
    const load = host.querySelector<HTMLElement>("[data-gmail-detail='idle'] [data-bk-button]")!;
    expect(load.textContent).toBe("Show the rest · 16,384 characters");
    press(load);
    expect(asked).toEqual(["load"]);
    act(() => root!.render(render({ state: "loading" })));
    act(() => root!.render(render({ state: "changed" })));
    expect(active(), "GMAIL_DETAIL_CHANGED_FOCUS_BODY").toBe(body());
    expect(
      host.querySelector("[data-gmail-detail='changed'] [role='status']")!.textContent,
    ).toContain("no longer starts with what Brain read");
    expect(host.querySelector("[data-brain-read]")!.textContent).toBe(READ_LINE);
  });

  test("idle, then Brain's server answered 502, then Try again loads the rest: focus stays on the body", () => {
    const retried: number[] = [];
    const render = (state: GmailDetailState) =>
      message({
        state,
        rest: state === "loaded" ? herdsRest : null,
        failure: { by: "host", status: 502 },
        onLoad: () => {},
        onRetry: () => retried.push(1),
      });
    mount(render("idle"));
    press(host.querySelector<HTMLElement>("[data-gmail-detail='idle'] [data-bk-button]")!);
    act(() => root!.render(render("error")));
    expect(active(), "GMAIL_DETAIL_ERROR_FOCUS_BODY").toBe(body());
    expect(host.querySelector("[data-gmail-detail='error']")!.textContent).toContain(
      "Brain's server answered 502.",
    );
    const retry = host.querySelector<HTMLElement>("[data-gmail-detail='error'] [data-bk-button]")!;
    expect(retry.textContent).toBe("Try again");
    press(retry);
    expect(retried, "GMAIL_DETAIL_HOST_502_RETRY_CALLS").toEqual([1]);
    act(() => root!.render(render("loading")));
    act(() => root!.render(render("loaded")));
    expect(
      host.querySelector("[data-gmail-rest]"),
      "GMAIL_DETAIL_HOST_502_THEN_LOADS",
    ).not.toBeNull();
    expect(active(), "GMAIL_DETAIL_RETRY_FOCUS_BODY").toBe(body());
  });
});
