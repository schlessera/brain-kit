/**
 * An account's Gmail labels (#4653; design brief of 2026-12-04 §2, ruling
 * Q2): markup, and where focus goes when "Show all" expands the list. The
 * stories under `stories/google/GmailLabelList.stories.tsx` assert the same
 * in Chromium, with geometry, targets and both themes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import {
  accountLabels,
  L,
  longAccountLabels,
  manyUserAccountLabels,
  systemAccountLabels,
  uncountedAccountLabels,
  unreadStarredLabels,
  withheldAccountLabels,
} from "../fixtures/gmail.js";
import {
  GmailLabelList,
  LABELS_LINE,
  LABELS_META,
  type GmailAccountLabel,
} from "../src/google/GmailLabelList.js";

function draw(element: ReactElement): Document {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document as unknown as Document;
}

const items = (doc: Document | HTMLElement) =>
  [...doc.querySelectorAll("li")].map((li) => li.getAttribute("aria-label") ?? "");
const group = (doc: Document, which: "system" | "user") =>
  [...doc.querySelectorAll(`[data-gmail-label-group='${which}'] li`)].map(
    (li) => li.querySelector(".bk-gm-lname")!.textContent,
  );
const row = (doc: Document, id: string) =>
  doc.querySelector<HTMLElement>(`[data-gmail-account-label='${id}']`)!;
const counts = (doc: Document, id: string) =>
  [...row(doc, id).querySelectorAll("[data-gmail-label-counts] > span")].map((s) => s.textContent);

describe("groups and order", () => {
  test("UNREAD and STARRED are two labels here, not flags", () => {
    const doc = draw(<GmailLabelList labels={unreadStarredLabels} />);
    const names = items(doc);
    expect(names, "GMAIL_LABEL_LIST_UNREAD_STARRED_TWO_ITEMS").toHaveLength(2);
    expect(names[0], "GMAIL_LABEL_LIST_STARRED_ITEM").toStartWith("Starred: ");
    expect(names[1], "GMAIL_LABEL_LIST_UNREAD_ITEM").toStartWith("Unread: ");
    expect(doc.querySelector("[data-gmail-label-group='user']")).toBeNull();
  });

  test("system labels are words in Gmail's order, whatever order the payload gave", () => {
    const doc = draw(<GmailLabelList labels={accountLabels} />);
    expect(group(doc, "system"), "GMAIL_LABEL_LIST_SYSTEM_ORDER").toEqual([
      "Inbox",
      "Starred",
      "Important",
      "Sent",
      "Draft",
      "Spam",
      "Trash",
      "Unread",
      "Primary",
      "Updates",
      "Yellow star",
    ]);
  });

  test("the owner's labels sort alphabetically, not in the payload's order (Q2)", () => {
    const doc = draw(<GmailLabelList labels={accountLabels} />);
    expect(group(doc, "user"), "GMAIL_LABEL_LIST_USER_ALPHABETICAL").toEqual([
      "Calypso",
      "Estate · herds and orchards",
      "Family",
      "Ithaca",
      "Ithaca/House",
      "Raft",
      "Suitors — deal with after the festival of Apollo, not before",
      "Voyage",
    ]);
  });

  test("superstars are words; a system label the kit has no word for is listed by its id, not dropped", () => {
    const labels: GmailAccountLabel[] = [
      { ...systemAccountLabels[0]!, id: "SNOOZED_FOR_LATER", name: "SNOOZED_FOR_LATER" },
      { ...systemAccountLabels[0]!, id: "RED_BANG", name: "RED_BANG" },
      { ...systemAccountLabels[0]!, id: "GREEN_CHECK", name: "GREEN_CHECK" },
      { ...systemAccountLabels[0]!, id: "YELLOW_STAR", name: "YELLOW_STAR" },
      { ...systemAccountLabels[0]!, id: "INBOX", name: "INBOX" },
    ];
    const doc = draw(<GmailLabelList labels={labels} />);
    expect(group(doc, "system"), "GMAIL_LABEL_LIST_SUPERSTARS").toEqual([
      "Inbox",
      "Yellow star",
      "Red bang",
      "Green check",
      "SNOOZED_FOR_LATER",
    ]);
    expect(row(doc, "SNOOZED_FOR_LATER").hasAttribute("data-id-only")).toBe(true);
    expect(doc.querySelector("h3")!.textContent, "GMAIL_LABEL_LIST_COUNT_ALL").toBe("Labels · 5");
  });

  test("a withheld name shows the id, in mono, after the named labels; an escaped name stays escaped", () => {
    const doc = draw(<GmailLabelList labels={[...withheldAccountLabels, L.escaped].map(asUser)} />);
    expect(group(doc, "user"), "GMAIL_LABEL_LIST_WITHHELD_LAST").toEqual([
      "Family",
      "Suitors \\u{202E}gol",
      "Voyage",
      "Label_8812",
    ]);
    expect(
      row(doc, "Label_8812").hasAttribute("data-id-only"),
      "GMAIL_LABEL_LIST_WITHHELD_MONO",
    ).toBe(true);
    expect(row(doc, "Label_8812").getAttribute("aria-label")).toStartWith("Label_8812: ");
    // Names are the owner's, escaped by the host: isolated, never untrusted text.
    expect(row(doc, "Label_1").querySelector("bdi")!.textContent).toBe("Family");
    expect(doc.querySelectorAll("[data-untrusted-field], [data-untrusted-text]")).toHaveLength(0);
  });

  test("long and nested names are drawn whole, wrapping anywhere", () => {
    const doc = draw(<GmailLabelList labels={longAccountLabels} />);
    const longest = row(doc, L.longest.id).querySelector<HTMLElement>(".bk-gm-lname")!;
    expect(longest.textContent, "GMAIL_LABEL_LIST_LONGEST_WHOLE").toBe(L.longest.name);
    expect(longest.getAttribute("style")).toContain("overflow-wrap:anywhere");
    expect(group(doc, "user")[0]).toBe(
      "Ithaca/House/Storerooms/Wine, grain and the oil Eurycleia keeps back",
    );
  });
});

/** Any label as one of the owner's, with counts. */
function asUser(label: GmailAccountLabel | { id: string; name: string | null }): GmailAccountLabel {
  return "type" in label
    ? label
    : {
        ...label,
        type: "user",
        messagesTotal: 8,
        messagesUnread: 1,
        threadsTotal: 6,
        threadsUnread: 1,
      };
}

describe("counts", () => {
  test("threads first, then messages; each on its own line when an unread figure is drawn", () => {
    const doc = draw(<GmailLabelList labels={accountLabels} />);
    expect(counts(doc, "INBOX"), "GMAIL_LABEL_LIST_INBOX_COUNTS").toEqual([
      "12 unread · 340 threads",
      "18 unread · 512 messages",
    ]);
    expect(row(doc, "INBOX").getAttribute("aria-label"), "GMAIL_LABEL_LIST_INBOX_SPOKEN").toBe(
      "Inbox: 12 of 340 threads unread, 18 of 512 messages unread",
    );
  });

  test("a zero unread count is not drawn, but a screen reader hears it", () => {
    const doc = draw(<GmailLabelList labels={accountLabels} />);
    expect(counts(doc, "STARRED"), "GMAIL_LABEL_LIST_ZERO_UNREAD_HIDDEN").toEqual([
      "27 threads · 31 messages",
    ]);
    expect(
      row(doc, "STARRED").getAttribute("aria-label"),
      "GMAIL_LABEL_LIST_ZERO_UNREAD_SPOKEN",
    ).toBe("Starred: 0 of 27 threads unread, 0 of 31 messages unread");
    expect(row(doc, "STARRED").querySelector(".bk-sr-only")!.textContent).toBe(
      ": 0 of 27 threads unread, 0 of 31 messages unread",
    );
  });

  test("a count the payload did not give is a dash, heard as count not given, and never a 0", () => {
    const doc = draw(<GmailLabelList labels={uncountedAccountLabels} />);
    for (const id of ["INBOX", "UNREAD", "Label_1", "Label_3"]) {
      expect(counts(doc, id), `GMAIL_LABEL_LIST_NULL_DASH ${id}`).toEqual([
        "— unread · — threads",
        "— unread · — messages",
      ]);
      const name = row(doc, id).getAttribute("aria-label")!;
      expect(name, `GMAIL_LABEL_LIST_NULL_SPOKEN ${id}`).toContain("count not given");
      expect(row(doc, id).textContent, `GMAIL_LABEL_LIST_NULL_NEVER_ZERO ${id}`).not.toMatch(/\d/);
    }
    expect(row(doc, "INBOX").getAttribute("aria-label")).toBe(
      "Inbox: threads: count not given, messages: count not given",
    );
  });

  test("a missing unread beside a known total is a dash, never left out as if it were zero", () => {
    const doc = draw(
      <GmailLabelList
        labels={[
          {
            id: "INBOX",
            name: "INBOX",
            type: "system",
            messagesTotal: 512,
            messagesUnread: null,
            threadsTotal: null,
            threadsUnread: 12,
          },
        ]}
      />,
    );
    expect(counts(doc, "INBOX"), "GMAIL_LABEL_LIST_NULL_UNREAD_DRAWN").toEqual([
      "12 unread · — threads",
      "— unread · 512 messages",
    ]);
    expect(row(doc, "INBOX").getAttribute("aria-label")).toBe(
      "Inbox: 12 threads unread, total count not given, 512 messages, unread count not given",
    );
  });
});

describe("header and empty", () => {
  test("Labels · N, what the view holds, and that sidebar-hidden labels are in it", () => {
    const doc = draw(<GmailLabelList labels={accountLabels} />);
    expect(doc.querySelector("h3")!.textContent, "GMAIL_LABEL_LIST_HEADER").toBe("Labels · 19");
    expect(doc.querySelector("[data-gmail-view-line]")!.textContent).toBe(
      "Structured view · label names and counts. Brain didn't read any messages.",
    );
    expect(LABELS_LINE).toBe(
      "Structured view · label names and counts. Brain didn't read any messages.",
    );
    expect(doc.querySelector("[data-gmail-labels-meta]")!.textContent).toBe(
      "Includes labels hidden in Gmail's sidebar.",
    );
    expect(LABELS_META).toBe("Includes labels hidden in Gmail's sidebar.");
    expect(doc.querySelector("section")!.getAttribute("aria-label")).toBe("Gmail labels");
    const headings = [...doc.querySelectorAll("h4")].map((h) => h.textContent);
    expect(headings).toEqual(["System labels", "Your labels"]);
    for (const list of doc.querySelectorAll("ul"))
      expect(doc.getElementById(list.getAttribute("aria-labelledby")!)?.tagName).toBe("H4");
    expect(doc.querySelectorAll("button, [role='button']"), "rows are not controls").toHaveLength(
      0,
    );
  });

  test("an empty inventory says Gmail returned none", () => {
    const doc = draw(<GmailLabelList labels={[]} />);
    expect(
      doc.querySelector("[data-gmail-labels-empty]")!.textContent,
      "GMAIL_LABEL_LIST_EMPTY",
    ).toBe("— Gmail returned no labels for this account.");
    expect(doc.querySelector("h3")!.textContent).toBe("Labels · 0");
    expect(doc.querySelectorAll("li")).toHaveLength(0);
  });
});

/* ── Show all: mounted, for focus ─────────────────────────────────────────── */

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

describe("Show all N labels", () => {
  test("every system label and the first 12 of the owner's, then Show all, which expands and focuses the 13th", () => {
    mount(<GmailLabelList labels={[...systemAccountLabels, ...manyUserAccountLabels]} />);
    const userRows = () => [...host.querySelectorAll("[data-gmail-label-group='user'] li")];
    expect(host.querySelectorAll("[data-gmail-label-group='system'] li")).toHaveLength(11);
    expect(userRows(), "GMAIL_LABEL_LIST_FIRST_TWELVE").toHaveLength(12);
    const more = host.querySelector<HTMLElement>("[data-bk-button]")!;
    expect(more.textContent, "GMAIL_LABEL_LIST_SHOW_ALL_LABEL").toBe("Show all 48 labels");
    act(() => {
      more.focus();
      more.click();
    });
    expect(userRows(), "GMAIL_LABEL_LIST_EXPANDED").toHaveLength(48);
    const active = win.document.activeElement as unknown as HTMLElement;
    expect(active, "GMAIL_LABEL_LIST_FOCUS_13TH").toBe(userRows()[12] as HTMLElement);
    expect(active.getAttribute("data-gmail-account-label")).toBe("Label_112");
    expect(active.querySelector(".bk-gm-lname")!.textContent).toBe("Voyage/Elpenor");
    expect(active.tabIndex).toBe(-1);
    expect(host.querySelector("[data-bk-button]"), "GMAIL_LABEL_LIST_BUTTON_GONE").toBeNull();
  });

  test("twelve or fewer of the owner's labels: no Show all", () => {
    mount(<GmailLabelList labels={manyUserAccountLabels.slice(0, 12)} />);
    expect(host.querySelector("[data-bk-button]")).toBeNull();
    expect(host.querySelectorAll("li")).toHaveLength(12);
  });
});
