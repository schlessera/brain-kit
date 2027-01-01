/**
 * A Gmail thread page and a body slice as markup (#6040). A thread read
 * returns one page of its thread, and a long body comes in slices (#6012):
 * the kit says how many of the thread's messages the page shows, draws each
 * message of the page that was too large to read as its own line, and names
 * the part of a body a slice holds. Layout, both themes and both widths are
 * the stories' play functions (`stories/google/GmailThread.stories.tsx`,
 * `stories/google/GmailMessage.stories.tsx`).
 */
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  herdsLastSlice,
  herdsLaterSlice,
  herdsMessage,
  hiddenCharsThread,
  loomFirstPage,
  loomMessages,
  PENELOPE,
  spartaRefusedPage,
  structuredMessages,
} from "../fixtures/gmail.js";
import { GmailMessage } from "../src/google/GmailMessage.js";
import { GmailThread } from "../src/google/GmailThread.js";
import { drawnText } from "./_drawn-text.js";

function draw(element: ReactElement): Document {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document as unknown as Document;
}

const text = (doc: Document) => doc.body.textContent ?? "";
/** The content view's count beside the labels. */
const countLine = (doc: Document) =>
  doc.querySelector("[data-gmail-thread-count]")?.textContent ?? null;
/** Each refused message's line, in order. */
const refusedLines = (doc: Document) =>
  [...doc.querySelectorAll("[data-gmail-refused]")].map((line) => drawnText(line));
const readLine = (doc: Document) => doc.querySelector("[data-brain-read]")?.textContent ?? null;

describe("a thread page that holds part of its thread (#6040 D1)", () => {
  test("the content view counts the page's messages out of the thread's", () => {
    const doc = draw(<GmailThread view="content" {...loomFirstPage} />);
    expect(countLine(doc), "GMAIL_THREAD_COUNT_OF_LISTED").toBe("3 of 5 messages");
    expect(refusedLines(doc), "nothing was refused").toEqual([]);
    expect(
      doc.querySelectorAll("[data-gmail-thread-message]"),
      "only the page's messages are rows",
    ).toHaveLength(3);
  });

  test("the structured view's heading counts the same way", () => {
    const doc = draw(
      <GmailThread view="structured" messages={structuredMessages.slice(0, 3)} listed={5} />,
    );
    expect(doc.querySelector("h3")?.textContent, "GMAIL_THREAD_STRUCTURED_COUNT_OF_LISTED").toBe(
      "Thread · 3 of 5 messages",
    );
  });

  test("a page that holds the whole thread, or a result that lists none, draws nothing new", () => {
    for (const listed of [loomMessages.length, undefined, null, 2]) {
      const doc = draw(<GmailThread view="content" messages={loomMessages} listed={listed} />);
      expect(countLine(doc), `GMAIL_THREAD_WHOLE_COUNT (listed ${listed})`).toBe("5 messages");
      expect(refusedLines(doc), `GMAIL_THREAD_WHOLE_NO_LINE (listed ${listed})`).toEqual([]);
      const structured = draw(
        <GmailThread view="structured" messages={structuredMessages} listed={listed} />,
      );
      expect(structured.querySelector("h3")?.textContent).toBe("Thread · 5 messages");
    }
  });
});

describe("a message of the page too large to read (#6040 D1)", () => {
  test("content: its own line, naming its sender as the listing gives it, inside an untrusted field; never a row", () => {
    const doc = draw(<GmailThread view="content" {...spartaRefusedPage} />);
    expect(refusedLines(doc), "GMAIL_THREAD_REFUSED_LINE").toEqual([
      "— A message from Odysseus was too large to read.",
    ]);
    const field = doc.querySelector("[data-gmail-refused] [data-untrusted-field]");
    expect(field && drawnText(field), "GMAIL_THREAD_REFUSED_SENDER_UNTRUSTED").toBe("Odysseus");
    expect(countLine(doc), "the refused message is not one the page shows").toBe("1 of 2 messages");
    expect(doc.querySelectorAll("[data-gmail-thread-message]"), "one openable row").toHaveLength(1);
    expect(doc.querySelector("[data-gmail-refused] button"), "the line opens nothing").toBeNull();
    expect(text(doc), "no word of the refused message's own").not.toContain("swineherd");
  });

  test("a message that only lacked room in this read says so, not that it is too large", () => {
    const doc = draw(
      <GmailThread
        view="content"
        {...spartaRefusedPage}
        refused={spartaRefusedPage.refused.map((message) => ({
          ...message,
          cause: "no_room" as const,
        }))}
      />,
    );
    expect(refusedLines(doc), "GMAIL_THREAD_NO_ROOM_LINE").toEqual([
      "— A message from Odysseus did not fit in this read.",
    ]);
    const structured = draw(
      <GmailThread
        view="structured"
        messages={[]}
        refused={[{ messageId: "19a1c0de0f2b4a99", cause: "no_room" }]}
      />,
    );
    expect(refusedLines(structured), "GMAIL_THREAD_NO_ROOM_UNNAMED").toEqual([
      "— A message did not fit in this read.",
    ]);
  });

  test("each refused message is its own line, in order; a sender's hidden characters show as markers", () => {
    const doc = draw(
      <GmailThread
        view="content"
        messages={loomMessages.slice(0, 1)}
        listed={4}
        refused={[
          { messageId: "19a1a01f10000002", from: hiddenCharsThread.untrusted.from },
          { messageId: "19a1a01f10000003", from: null },
          { messageId: "19a1a01f10000004" },
        ]}
      />,
    );
    expect(refusedLines(doc), "GMAIL_THREAD_REFUSED_EACH_LINE").toEqual([
      "— A message from Ithaca‹U+200B› Steward was too large to read.",
      "— A message was too large to read.",
      "— A message was too large to read.",
    ]);
    expect(countLine(doc)).toBe("1 of 4 messages");
  });

  test("structured: the line names no sender, even when one is handed in (G1)", () => {
    const doc = draw(
      <GmailThread
        view="structured"
        messages={structuredMessages.slice(0, 1)}
        listed={2}
        refused={[{ messageId: "19a1a01f10000002", from: PENELOPE }]}
      />,
    );
    expect(refusedLines(doc), "GMAIL_THREAD_REFUSED_LINE_STRUCTURED").toEqual([
      "— A message was too large to read.",
    ]);
    expect(doc.querySelector("h3")?.textContent).toBe("Thread · 1 of 2 messages");
    expect(doc.querySelectorAll("[data-untrusted-field], [data-untrusted-text]")).toHaveLength(0);
    expect(text(doc)).not.toContain("Penelope");
  });

  test("a page whose only message was too large draws its line, never that Gmail returned none", () => {
    const doc = draw(
      <GmailThread
        view="content"
        messages={[]}
        listed={1}
        refused={[{ messageId: "19a1a01f10000001", from: PENELOPE }]}
      />,
    );
    expect(text(doc), "GMAIL_THREAD_ONLY_REFUSED_NOT_EMPTY").not.toContain(
      "Gmail returned no messages",
    );
    expect(refusedLines(doc)).toEqual(["— A message from Penelope was too large to read."]);
    expect(countLine(doc)).toBe("0 of 1 message");
  });
});

describe("a body slice that does not start at the body's start (#6040 D2)", () => {
  test("a later slice the body goes on after names the characters Brain read", () => {
    const doc = draw(<GmailMessage view="content" message={herdsLaterSlice} />);
    expect(readLine(doc), "GMAIL_BODY_SLICE_LINE").toBe(
      "Brain read characters 22,001 to 46,000 of 49,152.",
    );
  });

  test("the last slice reaches the body's end and still says where it started", () => {
    const doc = draw(<GmailMessage view="content" message={herdsLastSlice} />);
    expect(readLine(doc), "GMAIL_BODY_LAST_SLICE_LINE").toBe(
      "Brain read characters 44,001 to 49,152 of 49,152.",
    );
    expect(doc.querySelector("[data-gmail-detail]"), "nothing goes on after it").toBeNull();
    expect(text(doc), "it is not the whole message").not.toContain("no text body");
  });

  test("the rest offered after a later slice counts from where the slice ends", () => {
    const doc = draw(
      <GmailMessage
        view="content"
        message={{ ...herdsLaterSlice, detail: { state: "idle", onLoad: () => {} } }}
      />,
    );
    expect(
      doc.querySelector("[data-gmail-detail='idle'] [data-bk-button]")?.textContent,
      "GMAIL_BODY_SLICE_REST_COUNT",
    ).toBe("Show the rest · 3,152 characters");
  });

  test("a slice from the start reads as a cut body always has", () => {
    for (const bodyOffset of [undefined, 0]) {
      const doc = draw(
        <GmailMessage
          view="content"
          message={{ ...herdsMessage, untrusted: { ...herdsMessage.untrusted, bodyOffset } }}
        />,
      );
      expect(readLine(doc), `GMAIL_BODY_FIRST_SLICE_LINE (${bodyOffset})`).toBe(
        "Brain read the first 32,768 of 49,152 characters.",
      );
    }
  });
});
