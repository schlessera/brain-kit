/**
 * A Gmail draft as markup (#4653; design brief of 2026-12-04 §1, ruling Q1):
 * the owner's own unsent message, never drawn as one received. Focus,
 * geometry and targets are the draft stories' play functions.
 */
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  cutDraft,
  DRAFT_ID,
  L,
  longDraft,
  loomDraft,
  quotedDraft,
  spartaMessages,
  structuredDraft,
  unaddressedDraft,
} from "../fixtures/gmail.js";
import {
  CONTENT_LINE_DRAFT,
  DRAFT_WITHOUT_MESSAGE,
  GmailMessage,
  STRUCTURED_LINE_DRAFT,
  type GmailContentMessage,
} from "../src/google/GmailMessage.js";
import { readMailbox, splitMailboxes } from "../src/google/mail-text.js";
import { CONTENT_LINE, STRUCTURED_LINE_ONE } from "../src/google/shared.js";

function draw(element: ReactElement): Document {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document as unknown as Document;
}

const text = (doc: Document) => doc.body.textContent ?? "";

/** Where each needle is drawn: outside every untrusted field and text block, or inside one. */
function containment(doc: Document, needles: string[]): { unguarded: string[]; guarded: string[] } {
  const unguarded: string[] = [];
  const guarded = new Set<string>();
  const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = node.nodeValue ?? "";
    for (const needle of needles) {
      if (!value.includes(needle)) continue;
      if (
        (node.parentElement as Element | null)?.closest(
          "[data-untrusted-field], [data-untrusted-text]",
        )
      )
        guarded.add(needle);
      else unguarded.push(needle);
    }
  }
  return { unguarded, guarded: needles.filter((needle) => guarded.has(needle)) };
}

/**
 * Every string under a content message's `untrusted`, as the card would show
 * it: each mailbox by its name and its address, each line of the body, each
 * attachment's file name and type. Walks the object's own keys, so a field
 * added to the payload is walked too.
 */
function untrustedNeedles(message: GmailContentMessage): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(message.untrusted)) {
    if (typeof value === "string") {
      if (["from", "to", "cc", "bcc"].includes(key)) {
        out[key] = splitMailboxes(value).flatMap((mailbox) => {
          const reading = readMailbox(mailbox);
          return [reading.name, reading.address].filter((part): part is string => !!part);
        });
      } else {
        out[key] = value.split("\n").filter((line) => line.trim().length > 3);
      }
    } else if (Array.isArray(value)) {
      out[key] = (value as readonly object[]).flatMap((item) =>
        Object.values(item).filter((part): part is string => typeof part === "string"),
      );
    }
  }
  return out;
}

const draftOf = (message: GmailContentMessage) => (
  <GmailMessage view="content" draft={{ draftId: DRAFT_ID }} message={message} />
);

describe("a draft in the content view", () => {
  test("one Draft chip leads the labels, Gmail's DRAFT label is not drawn, and the other labels stay", () => {
    const doc = draw(draftOf(loomDraft));
    expect(
      doc.querySelectorAll("[data-gmail-label='DRAFT']"),
      "GMAIL_DRAFT_NO_DRAFT_LABEL_CHIP",
    ).toHaveLength(0);
    const chips = [...doc.querySelectorAll(".bk-gm-label")].map((n) => n.textContent);
    expect(
      chips.filter((t) => t === "Draft"),
      "GMAIL_DRAFT_ONE_DRAFT_CHIP",
    ).toHaveLength(1);
    expect(chips, "GMAIL_DRAFT_CHIP_LEADS_OTHER_LABELS_STAY").toEqual(["Draft", "Ithaca/House"]);
  });

  test("its head line names the recipients and when it was saved; no sender, no address line", () => {
    const doc = draw(draftOf(loomDraft));
    const head = doc.querySelector(".bk-gm-head")!;
    expect(
      head.querySelector("[data-gmail-draft-recipients]")!.textContent,
      "GMAIL_DRAFT_HEAD_RECIPIENTS",
    ).toBe("To Telemachus · cc Eumaeus");
    expect(head.querySelector("[data-gmail-saved]")!.textContent, "GMAIL_DRAFT_SAVED_DATE").toBe(
      "saved Sat 11 Jul 18:02",
    );
    expect(text(doc), "GMAIL_DRAFT_NO_SENDER").not.toContain("Odysseus");
    expect(text(doc), "GMAIL_DRAFT_NO_SENDER_ADDRESS").not.toContain("odysseus@example.com");
    expect(
      doc.querySelector("[data-gmail-recipients]"),
      "GMAIL_DRAFT_NO_SECOND_RECIPIENTS_LINE",
    ).toBeNull();
  });

  test("no unread dot and no Unread, even when the payload says unread", () => {
    const doc = draw(draftOf({ ...loomDraft, unread: true }));
    expect(text(doc), "GMAIL_DRAFT_NO_UNREAD_TEXT").not.toMatch(/unread/i);
    expect(doc.querySelector("[data-unread]"), "GMAIL_DRAFT_NO_UNREAD_DOT").toBeNull();
  });

  test("its view line says draft text, never written by others (Q1)", () => {
    const doc = draw(draftOf(loomDraft));
    expect(
      doc.querySelector("[data-gmail-view-line]")!.textContent,
      "GMAIL_DRAFT_CONTENT_LINE",
    ).toBe("Content view · draft text · not checked");
    expect(CONTENT_LINE_DRAFT).toBe("Content view · draft text · not checked");
    expect(text(doc), "GMAIL_DRAFT_NOT_WRITTEN_BY_OTHERS").not.toContain(CONTENT_LINE);
  });

  test("its accessible name says draft and who it is to; with no recipients, that none are yet", () => {
    const doc = draw(draftOf(loomDraft));
    expect(
      doc.querySelector("article")!.getAttribute("aria-label"),
      "GMAIL_DRAFT_ACCESSIBLE_NAME",
    ).toBe("Gmail draft to Telemachus");
    const none = draw(draftOf(unaddressedDraft));
    expect(
      none.querySelector("article")!.getAttribute("aria-label"),
      "GMAIL_DRAFT_ACCESSIBLE_NAME_UNADDRESSED",
    ).toBe("Gmail draft");
    expect(
      none.querySelector(".bk-gm-head")!.textContent,
      "GMAIL_DRAFT_NO_RECIPIENTS_YET",
    ).toContain("— no recipients yet");
  });

  test("every untrusted string is drawn inside an untrusted field or text block, walking every field", () => {
    for (const message of [loomDraft, longDraft, quotedDraft]) {
      const doc = draw(draftOf(message));
      const needles = untrustedNeedles(message);
      const all = Object.values(needles).flat();
      expect(containment(doc, all).unguarded, "GMAIL_DRAFT_UNTRUSTED_NONE_UNGUARDED").toEqual([]);
      // What the card shows before anything is opened: the subject, every recipient by name, the
      // body's first line and each file name, all of it guarded. The From is the owner's account and
      // never drawn; a quoted tail stays folded until asked for.
      const shown = [
        ...needles.subject!,
        ...[...needles.to!, ...(needles.cc ?? [])].filter((part) => !part.includes("@")),
        needles.body![0]!,
        ...message.untrusted.attachments.map((a) => a.filename!),
      ];
      expect(containment(doc, shown).guarded, "GMAIL_DRAFT_UNTRUSTED_ALL_GUARDED").toEqual(shown);
      for (const sender of needles.from!)
        expect(text(doc), "GMAIL_DRAFT_FROM_NOT_DRAWN").not.toContain(sender);
    }
  });

  test("the body, its quoted history, the read line and the rest on demand are a message's", () => {
    const quoted = draw(draftOf(quotedDraft));
    expect(
      quoted.querySelector("[data-gmail-quoted-toggle]"),
      "GMAIL_DRAFT_QUOTED_FOLDS",
    ).not.toBeNull();
    const cut = draw(draftOf({ ...cutDraft, detail: { state: "idle", onLoad: () => {} } }));
    expect(cut.querySelector("[data-brain-read]")!.textContent, "GMAIL_DRAFT_READ_LINE").toBe(
      "Brain read the first 32,768 of 49,152 characters.",
    );
    expect(
      cut.querySelector("[data-gmail-detail='idle'] [data-bk-button]")!.textContent,
      "GMAIL_DRAFT_REST_ON_DEMAND",
    ).toBe("Show the rest · 16,384 characters");
    const attached = draw(draftOf(loomDraft));
    expect(
      attached.querySelector("[data-gmail-attachments]")!.textContent,
      "GMAIL_DRAFT_ATTACHMENT",
    ).toBe("loom-notes.txt · 2 KB · not loaded");
  });
});

describe("a draft in the structured view", () => {
  test("says 1 draft and that Brain didn't read it; one Draft chip, no DRAFT label, no unread", () => {
    const doc = draw(
      <GmailMessage
        view="structured"
        draft={{ draftId: DRAFT_ID }}
        message={{ ...structuredDraft, unread: true }}
      />,
    );
    expect(doc.querySelector("h3")!.textContent, "GMAIL_DRAFT_STRUCTURED_TITLE").toBe("1 draft");
    expect(
      doc.querySelector("[data-gmail-view-line]")!.textContent,
      "GMAIL_DRAFT_STRUCTURED_LINE",
    ).toBe("Structured view · dates, labels and counts only. Brain didn't read this draft.");
    expect(STRUCTURED_LINE_DRAFT).toBe(
      "Structured view · dates, labels and counts only. Brain didn't read this draft.",
    );
    expect(doc.querySelector("section")!.getAttribute("aria-label")).toBe("Gmail draft");
    expect(doc.querySelectorAll("[data-gmail-label='DRAFT']")).toHaveLength(0);
    expect(
      [...doc.querySelectorAll("[data-gmail-row] .bk-gm-label")].map((n) => n.textContent),
      "GMAIL_DRAFT_STRUCTURED_CHIPS",
    ).toEqual(["Draft", "Ithaca/House"]);
    expect(doc.querySelector("[data-unread]"), "GMAIL_DRAFT_STRUCTURED_NO_UNREAD_DOT").toBeNull();
    expect(text(doc), "GMAIL_DRAFT_STRUCTURED_NO_UNREAD").not.toMatch(/unread/i);
    expect(doc.querySelector("[data-gmail-row]")!.textContent).toContain("Sat 11 Jul 18:02");
    expect(doc.querySelectorAll("[data-untrusted-field], [data-untrusted-text]")).toHaveLength(0);
  });
});

describe("a draft Gmail returned without its message", () => {
  test.each(["content", "structured"] as const)(
    "in the %s view: what happened, the draft id, no view line and no buttons",
    (view) => {
      const doc = draw(
        view === "content" ? (
          <GmailMessage view="content" draft={{ draftId: DRAFT_ID }} message={null} />
        ) : (
          <GmailMessage view="structured" draft={{ draftId: DRAFT_ID }} message={null} />
        ),
      );
      expect(
        doc.querySelector("[data-gmail-draft-empty]")!.textContent,
        "GMAIL_DRAFT_NULL_COPY",
      ).toBe("Gmail returned this draft without its message.");
      expect(DRAFT_WITHOUT_MESSAGE).toBe("Gmail returned this draft without its message.");
      expect(doc.querySelector("[data-gmail-draft-id]")!.textContent, "GMAIL_DRAFT_NULL_ID").toBe(
        DRAFT_ID,
      );
      expect(
        doc.querySelectorAll("button, [role='button'], a[href]"),
        "GMAIL_DRAFT_NULL_NO_BUTTONS",
      ).toHaveLength(0);
      expect(
        doc.querySelector("[data-gmail-view-line]"),
        "GMAIL_DRAFT_NULL_NO_VIEW_LINE",
      ).toBeNull();
      expect(
        doc.querySelector("section")!.getAttribute("aria-label"),
        "GMAIL_DRAFT_NULL_ACCESSIBLE_NAME",
      ).toBe("Gmail draft, no message");
      expect(doc.querySelector("h3")!.textContent).toBe("1 draft");
    },
  );
});

describe("a received message is unchanged", () => {
  test("its sender, its view line and its labels, with no Draft chip", () => {
    const doc = draw(<GmailMessage view="content" message={spartaMessages[0]!} />);
    expect(doc.querySelector("article")!.getAttribute("aria-label")).toBe("Email from Telemachus");
    expect(doc.querySelector("[data-gmail-view-line]")!.textContent).toBe(CONTENT_LINE);
    expect(doc.querySelector("[data-gmail-draft-chip]"), "GMAIL_RECEIVED_NO_DRAFT_CHIP").toBeNull();
    const structured = draw(
      <GmailMessage
        view="structured"
        message={{ ...structuredDraft, labels: [L.inbox, L.draft] }}
      />,
    );
    expect(text(structured)).toContain(STRUCTURED_LINE_ONE);
    // Without `draft`, a DRAFT label is the plain chip it always was.
    expect(structured.querySelectorAll("[data-gmail-label='DRAFT']")).toHaveLength(1);
    expect(structured.querySelector("[data-gmail-draft-chip]")).toBeNull();
  });
});
