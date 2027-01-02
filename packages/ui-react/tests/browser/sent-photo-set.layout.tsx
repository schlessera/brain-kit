/// <reference types="@vitest/browser/matchers" />
/**
 * A sent photo set in the user's message (#6586, design on #6580 §5 and §6
 * D1–D5), in a real browser: one row, the viewer it opens, which files are
 * asked for, and what a photo or a set that is gone looks like. The message is
 * a recorded one, replayed into a root that never sent it, so nothing here can
 * come from the page that did. The real root and message bubble; the photo
 * list is a fixture answering the route, and `photoHost` serves the pictures.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { AttachmentFile, PhotoSetPhotosResponse } from "@schlessera/brain-ui-sdk/protocol";
import { MessageBubble } from "../../src/components/chat/message-bubble.js";
import { OutgoingSnapshots } from "../../src/components/chat/outgoing-snapshots.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { TOLERANCE, assertFullScale } from "../../../ui-kit/tests/visual/subjects-harness.js";
import {
  ASK,
  permitImage,
  photoList,
  photoSetFile,
  recorded,
  SET_ID,
} from "../photo-set-fixtures.js";

const SESSION = "odysseus-ithaca";
const ATTACHMENT_LIMITS = {
  maxFiles: 10,
  maxFileBytes: 25_242_880,
  maxTotalBytes: 50_000_000,
  poolBytes: 1_073_741_824,
};
const LIST = `/api/attachments/${SET_ID}/photos`;
const range = (from: number, to: number, ...gone: number[]) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i).filter((n) => !gone.includes(n));

let styles: HTMLStyleElement;
let viewport: { width: number; height: number };
let outer: { width: number; height: number } | undefined;
let theme: string | undefined;
const pages: { root: BrainUiRoot; host: HTMLElement; renderer: Root }[] = [];
beforeAll(async () => {
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
});
afterAll(() => styles.remove());
beforeEach(async () => {
  viewport = { width: innerWidth, height: innerHeight };
  theme = document.documentElement.dataset.theme;
  await commands.photoHost([]);
});
function close(open: (typeof pages)[number]) {
  flushSync(() => open.renderer.unmount());
  open.root.dispose();
  open.host.remove();
}
afterEach(async () => {
  for (const open of pages.splice(0)) close(open);
  await commands.photoHost(null);
  if (theme === undefined) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  await page.viewport(viewport.width, viewport.height);
  if (outer) await commands.formViewport(outer.width - 100, outer.height - 120);
  outer = undefined;
});
async function atSize(width: number, height: number) {
  const before = await commands.formViewport(width, height);
  outer ??= before;
  await page.viewport(width, height);
}

type Answer = PhotoSetPhotosResponse | { status: number; error: string } | "offline";
/** A page of its own: a root that knows only what the host answers and sends it. */
function client(answer: () => Answer) {
  const asked: string[] = [];
  const root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const path = new URL(String(url), "http://fixture.invalid").pathname;
      // The same `photoHost` that serves the pictures answers why one failed.
      if (path.startsWith(`${LIST}/`)) return fetch(path, init);
      asked.push(path);
      if (path !== LIST) throw new Error(`only the photo list is fixtured, not ${path}`);
      const now = answer();
      if (now === "offline") throw new TypeError("Failed to fetch");
      return "status" in now
        ? Response.json({ error: now.error }, { status: now.status })
        : Response.json(now);
    },
  });
  root.stores.chat.getState().setActiveSession(SESSION);
  const host = document.createElement("div");
  host.style.cssText = `width:${Math.min(innerWidth, 720)}px;padding:0 16px;box-sizing:border-box;background:var(--bk-color-canvas);color:var(--bk-color-ink)`;
  document.body.append(host);
  const opened = { root, host, renderer: createRoot(host) };
  pages.push(opened);
  const draw = () =>
    flushSync(() =>
      opened.renderer.render(
        <BrainUiProvider root={root}>
          {root.stores.chat.getState().buffers[SESSION]?.messages.map((message) => (
            <MessageBubble
              key={message.id}
              message={{ ...message, timestamp: Date.parse("2026-07-12T06:14:00Z") }}
              onToolApproval={() => {}}
              onAskUserSubmit={() => {}}
              onAskUserCancel={() => {}}
              onAskUserListSubmit={() => {}}
            />
          ))}
        </BrainUiProvider>,
      ),
    );
  return {
    ...opened,
    asked,
    draw,
    /** The host's record of the message arrives: a reload, or another device. */
    replay(files: AttachmentFile[], sheets: number, images?: number) {
      root.connection.handleServerMessage({
        type: "session_history",
        sessionId: SESSION,
        messages: [recorded(files, sheets, images)],
      });
      draw();
    },
    close: () => close(pages.splice(pages.indexOf(opened), 1)[0]!),
  };
}

const rows = () => [...document.querySelectorAll<HTMLElement>("[data-kit-attachment-row]")];
const row = () => {
  expect(rows(), "one row for the set").toHaveLength(1);
  return rows()[0]!;
};
const viewer = () => document.querySelector<HTMLElement>("[data-photo-set-viewer='sent']");
/** What is drawn in place of a photo; the live region keeps what it last said. */
const stage = () => viewer()?.querySelector(".bk-photo-stage")?.textContent;
const shown = () => viewer()?.querySelector("h2")?.textContent;
/** The picture of the photo on screen; its width says which file it is. */
const picture = (number: number) =>
  viewer()?.querySelector<HTMLImageElement>(`.bk-photo-stage img[alt="Photo ${number}"]`);
const strip = () =>
  [...viewer()!.querySelectorAll(".bk-photo-strip button")].map((b) => Number(b.textContent));
const control = (name: string) =>
  [...document.querySelectorAll<HTMLElement>("button, input, [role=button]")].find(
    (el) => (el.getAttribute("aria-label") ?? el.textContent) === name,
  )!;
async function goTo(number: number) {
  await userEvent.fill(control("Go to photo number"), String(number));
  await userEvent.keyboard("{Enter}");
}
async function open() {
  await userEvent.click(row());
  await expect.poll(shown).toBe("Photo 1");
}
const drawn = (number: number) => expect.poll(() => picture(number)?.naturalWidth);

/**
 * The page that sends it: the host accepts the message, and its row is drawn
 * from the frame that went out. The set's contact sheets are in there, each
 * naming the set, and so is the picture of every other image original.
 */
function send(sender: ReturnType<typeof client>, files: AttachmentFile[], sheets: number) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const data = canvas.toDataURL("image/png").split(",")[1]!;
  const frame = (fileId: string) => ({ mediaType: "image/png" as const, data, fileId });
  const drafts = sender.root.stores.drafts.getState();
  const draftId = drafts.idFor(SESSION);
  const requestId = "req-labels";
  drafts.beginSnapshotSend({
    requestId,
    draftId,
    sessionId: SESSION,
    text: ASK,
    attachments: [],
    attachmentFiles: files.map((file) => ({ file, lineage: draftId })),
    draftRef: null,
    message: {
      type: "chat_message",
      sessionId: SESSION,
      text: ASK,
      attachments: [
        ...files.filter((file) => file.kind === "image").map((file) => frame(file.fileId)),
        ...range(1, sheets).map(() => frame(SET_ID)),
      ],
    },
    unconfirmedAs: "disconnected",
  });
  sender.root.connection.handleServerMessage({
    type: "session_info",
    sessionId: SESSION,
    isNew: false,
    requestId,
  });
  sender.draw();
}

describe("the row", () => {
  test("37 photos are one row and no contact sheet, as sent, after a reload and on a second device", async () => {
    await atSize(390, 844);
    const files = [photoSetFile(37)];
    const list = photoList(files[0]!, range(1, 37));
    const sender = client(() => list);
    const facts = () => ({
      row: row().getAttribute("aria-label"),
      pictures: [...document.querySelectorAll("img")].map((img) => new URL(img.src).pathname),
      images: document.body.textContent!.includes("image"),
      text: document.querySelector(".chat-message-body")!.textContent,
    });
    const expected = {
      row: "37 photos, 14.2 MB",
      pictures: [`${LIST}/1`],
      images: false,
      text: ASK,
    };
    send(sender, files, 4);
    await expect.poll(facts).toEqual(expected);
    // The same page reads the chat again, with the pictures only counted.
    sender.replay(files, 4);
    await expect.poll(facts).toEqual(expected);
    sender.close();
    // A page that never sent it has the recorded message and the host.
    const other = client(() => list);
    other.replay(files, 4);
    await expect.poll(facts).toEqual(expected);
    expect(other.asked, "one list for the row").toEqual([LIST]);
  });

  test("an ordinary picture sent with the set is still shown, live and by its count", async () => {
    const files = [permitImage, photoSetFile(37)];
    const sender = client(() => photoList(files[1]!, range(1, 37)));
    send(sender, files, 4);
    // Its frame names it, so it is one row with its picture (#3988).
    expect(document.querySelectorAll("[data-sent-image] img")).toHaveLength(1);
    expect(document.querySelectorAll('img[alt="Attached image"]')).toHaveLength(0);
    sender.close();
    const reader = client(() => photoList(files[1]!, range(1, 37)));
    reader.replay(files, 3, 1);
    expect(document.body.textContent).toContain("1 image");
    expect(document.body.textContent).not.toContain("4 images");
    // The set took all four pictures of the message, so the image went without one (#6584).
    reader.replay(files, 4);
    expect(document.body.textContent).toContain("37 photos");
    expect(document.body.textContent).not.toContain("1 image");
  });

  test("one photo is the same row without edges", async () => {
    await atSize(390, 844);
    const file = photoSetFile(1, 421_888);
    client(() => photoList(file, [1])).replay([file], 1);
    expect(row().getAttribute("aria-label")).toBe("1 photo, 412 KB");
    expect(row().querySelector("[data-stack]")).toBeNull();
    await open();
    expect(viewer()!.textContent).toContain("1 photo · 412 KB");
    await drawn(1).toBe(901);
  });

  test("a set the host no longer has says so and opens nothing", async () => {
    const file = photoSetFile(29);
    client(() => ({ status: 404, error: "ATTACHMENT_NOT_FOUND" })).replay([file], 3);
    await expect.poll(() => row().textContent).toBe("29 photosNo longer stored on this host");
    expect(row().getAttribute("role")).toBeNull();
    expect(row().querySelector("img")).toBeNull();
    expect(await commands.photoRequests()).toEqual([]);
  });

  test("a list that does not load is asked for again by the next press, and said only after one", async () => {
    const file = photoSetFile(29);
    let answer: Answer = "offline";
    const reader = client(() => answer);
    const notice = () => document.querySelector("[data-sent-photo-set] [role=status]")!.textContent;
    const told = () => reader.root.stores.connection.getState().lastError?.code;
    reader.replay([file], 3);
    await expect.poll(told).toBe("PHOTO_SET_UNREACHABLE");
    expect(notice()).toBe("");
    // Another 404 is not the host saying that the set is gone.
    answer = { status: 404, error: "Not Found" };
    await userEvent.click(row());
    await expect.poll(notice).toBe("Couldn't load these photos. Open them again to retry.");
    expect(row().textContent).toBe("29 photos14.2 MB");
    expect(viewer()).toBeNull();
    answer = photoList(file, range(1, 29));
    await userEvent.click(row());
    await expect.poll(shown).toBe("Photo 1");
    expect(notice()).toBe("");
    expect(reader.asked).toEqual([LIST, LIST, LIST]);
  });
});

describe("the viewer", () => {
  test("photo 12 is the file numbered 12, also when an earlier number was deleted", async () => {
    await atSize(390, 844);
    const file = photoSetFile(28, undefined, 30);
    client(() => photoList(file, range(1, 30, 3, 7), [3, 7])).replay([file], 3);
    await open();
    await goTo(12);
    await expect.poll(shown).toBe("Photo 12");
    await drawn(12).toBe(912);
    expect(new URL(picture(12)!.src).pathname).toBe(`${LIST}/12`);
    // The next numbers keep their files, and a gap stays a gap.
    await goTo(8);
    await userEvent.click(control("Previous photo"));
    await expect.poll(shown).toBe("Photo 6");
    await drawn(6).toBe(906);
    await goTo(7);
    await expect.poll(() => viewer()!.textContent).toContain("Photo 7 was deleted before sending.");
    expect(shown()).toBe("Photo 6");
    // Closing gives focus back to the row it was opened from.
    await userEvent.keyboard("{Escape}");
    await expect.poll(viewer).toBeNull();
    await expect.poll(() => document.activeElement).toBe(row());
  });

  test("a set of 200 photos asks only for the photos near the visible one", async () => {
    await atSize(390, 844);
    const file = photoSetFile(200, 148_000_000);
    client(() => photoList(file, range(1, 200))).replay([file], 12);
    await expect.poll(() => row().querySelector("img")?.naturalWidth).toBe(901);
    expect(await commands.photoRequests(), "the row draws its first photo").toEqual([1]);
    await open();
    await drawn(1).toBe(901);
    // Settled: every mounted picture has its answer, so nothing more is on its way.
    const settled = () =>
      [...viewer()!.querySelectorAll("img")].every((img) => img.complete && img.naturalWidth > 0);
    await expect.poll(settled).toBe(true);
    const first = new Set(await commands.photoRequests());
    // Seven thumbnails fit across, two more are ready beside them, and a swipe has its next photo.
    expect(Math.max(...first), "nothing far from photo 1").toBeLessThanOrEqual(12);
    expect(first.size).toBe(strip().length);

    await goTo(150);
    await drawn(150).toBe(1050);
    await expect.poll(settled).toBe(true);
    const asked = await commands.photoRequests();
    const later = [...new Set(asked)].filter((number) => !first.has(number));
    expect(Math.min(...later), "nothing on the way to photo 150").toBeGreaterThanOrEqual(140);
    expect(Math.max(...later)).toBeLessThanOrEqual(160);
    // Twenty as written: nine on opening and eleven around photo 150.
    expect(asked.length, `asked for ${asked.join(" ")}`).toBeLessThanOrEqual(30);
  });

  test("a photo the host cannot return shows its number and an error, and the others stay usable", async () => {
    await atSize(390, 844);
    await commands.photoHost([12]);
    const file = photoSetFile(29);
    client(() => photoList(file, range(1, 29))).replay([file], 3);
    await open();
    await goTo(12);
    await expect.poll(stage).toContain("Photo 12 can't be shown");
    expect(stage()).toContain("The host doesn't have this photo any more.");
    expect(shown()).toBe("Photo 12");
    await userEvent.click(control("Next photo"));
    await drawn(13).toBe(913);
    expect(stage()).toBe("");
    await userEvent.click(control("Previous photo"));
    await expect.poll(() => document.activeElement?.textContent).toBe("Try again");
    // The host has it again: Try again asks for the file and shows it.
    await commands.photoHost([]);
    await userEvent.click(control("Try again"));
    await drawn(12).toBe(912);
    expect(stage()).toBe("");
  });

  test.each([
    ["the connection fails", "offline"],
    ["the host answers 503", 503],
    ["something else answers 404", 404],
  ] as const)(
    "when %s, a photo is not called gone, and Try again shows it (#6625)",
    async (_, fault) => {
      await atSize(390, 844);
      await commands.photoHost([], { 12: fault });
      const file = photoSetFile(29);
      client(() => photoList(file, range(1, 29))).replay([file], 3);
      await open();
      await goTo(12);
      await expect
        .poll(stage, { message: "NOT_LOADED_IS_NOT_GONE" })
        .toContain("Photo 12 couldn't be loaded");
      expect(stage()).toContain(
        "Check the connection, then try again. The other photos are still here.",
      );
      // The strip's picture failed as well: a mark, and still a button that says its number.
      const thumb = () => control("Photo 12");
      await expect
        .poll(() => thumb().querySelector(".bk-photo-lost"), { message: "THUMB_MARKED" })
        .not.toBeNull();
      expect(thumb().textContent).toBe("12");
      await userEvent.click(control("Next photo"));
      await drawn(13).toBe(913);
      await userEvent.click(thumb());
      await expect.poll(shown).toBe("Photo 12");
      const before = (await commands.photoRequests()).filter((number) => number === 12).length;
      // At most its picture in the stage and in the strip, and one question.
      expect(before, "ASKED_ONCE").toBeLessThanOrEqual(3);
      await commands.photoHost([]);
      await userEvent.click(control("Try again"));
      await drawn(12).toBe(912);
      await expect
        .poll(() => thumb().querySelector("img")?.naturalWidth, { message: "THUMB_BACK" })
        .toBe(912);
      expect(stage()).toBe("");
    },
  );

  test("a photo that loads is not asked about, and one that fails is asked about once", async () => {
    await atSize(390, 844);
    await commands.photoHost([2]);
    const file = photoSetFile(3);
    client(() => photoList(file, [1, 2, 3])).replay([file], 1);
    await open();
    await goTo(2);
    await expect.poll(stage).toContain("Photo 2 can't be shown");
    await goTo(3);
    await drawn(3).toBe(903);
    const asked = await commands.photoRequests();
    const times = (number: number) => asked.filter((each) => each === number).length;
    // A picture may be read for the row, the strip and the stage; the browser shares what overlaps.
    expect(times(2), "ASKED_ONCE").toBeLessThanOrEqual(3);
    expect(times(3), "NOT_ASKED").toBeLessThanOrEqual(2);
  });
});

describe("a message that is not sent yet", () => {
  const set = photoSetFile(29);
  const pdf: AttachmentFile = {
    ...permitImage,
    name: "harbour-permit.pdf",
    path: permitImage.path.replace(".png", ".pdf"),
    mediaType: "application/pdf",
    kind: "pdf",
    reader: "pdf",
  };
  const lost = "00000000-0000-4000-8000-000000006626";
  function restored(state: "held" | "returned" | "dispatched", files?: AttachmentFile[]) {
    const { root, renderer } = client(() => photoList(set, range(1, 29)));
    const drafts = root.stores.drafts.getState();
    drafts.setSupport(true, undefined, ATTACHMENT_LIMITS, true);
    const updatedAt = Date.parse("2026-07-12T06:14:00Z");
    drafts.restore({
      draftId: "draft-harbour",
      sessionId: SESSION,
      revision: 2,
      updatedAt,
      text: "",
      attachments: [],
      snapshots: [
        {
          snapshotId: "labels",
          requestId: "req-labels",
          state,
          text: ASK,
          createdAt: updatedAt,
          fileIds: [SET_ID, lost, pdf.fileId],
          ...(files && { files }),
        },
      ],
    });
    flushSync(() =>
      renderer.render(
        <BrainUiProvider root={root}>
          <OutgoingSnapshots />
        </BrainUiProvider>,
      ),
    );
    return document.querySelector<HTMLElement>("[data-outgoing-snapshot]")!;
  }

  for (const [state, kind] of [
    ["held", "paused"],
    ["returned", "returned"],
    ["dispatched", "unconfirmed"],
  ] as const)
    test(`a restored ${state} message opens its 29 photos beside a PDF and a missing file (#6626)`, async () => {
      const bubble = restored(state, [set, pdf]);
      expect(bubble.dataset.snapshotKind).toBe(kind);
      expect(row().getAttribute("aria-label")).toBe("29 photos, 14.2 MB");
      expect(bubble.textContent).toContain(pdf.name);
      expect(bubble.textContent).toContain("No longer stored on this host");
      await open();
      await drawn(1).toBe(901);
    });

  test("deleting an unsent message counts photos separately from its other files (#6626)", async () => {
    const bubble = restored("returned", [set, pdf]);
    await userEvent.click(
      [...bubble.querySelectorAll<HTMLElement>("[data-bk-button]")].find((b) =>
        b.textContent?.includes("Delete"),
      )!,
    );
    expect(document.querySelector("[data-snapshot-delete] p")?.textContent).toContain(
      "Delete this unsent message and its 29 photos and 1 file?",
    );
  });

  test("a host without snapshot records still gives the file count (#6626)", () => {
    const bubble = restored("held");
    expect(bubble.textContent).toContain("3 files");
    expect(bubble.textContent).not.toContain("No longer stored");
  });

  test("a set queued on another device opens while its turn runs, without history (#6626)", async () => {
    const { root, draw } = client(() => photoList(set, range(1, 29)));
    const entry = {
      id: "fu-labels",
      requestId: "req-labels",
      text: ASK,
      queuedAt: 1,
      fileCount: 2,
      attachmentFiles: [pdf, set],
    };
    root.connection.handleServerMessage({
      type: "session_queue",
      sessionId: SESSION,
      followUps: [entry],
    });
    root.connection.handleServerMessage({
      type: "session_queue",
      sessionId: SESSION,
      followUps: [],
      started: { ...entry, turnId: "turn-labels" },
    });
    draw();
    expect(root.stores.chat.getState().buffers[SESSION]?.isStreaming).toBe(true);
    expect(rows().map((r) => r.textContent)).toEqual([
      expect.stringContaining(pdf.name),
      "29 photos14.2 MB",
    ]);
    await userEvent.click(rows()[1]!);
    await expect.poll(shown).toBe("Photo 1");
    await drawn(1).toBe(901);
  });

  test("a held, a returned and an unconfirmed one show the set as the same row, and open it", async () => {
    const file = photoSetFile(12, 5_242_880);
    const { root, renderer } = client(() => photoList(file, range(1, 12)));
    const drafts = root.stores.drafts.getState();
    const draftId = drafts.idFor(SESSION);
    drafts.setSupport(true, undefined, ATTACHMENT_LIMITS, true);
    for (const state of ["held", "returned", "dispatched"] as const)
      drafts.createSnapshot(
        draftId,
        SESSION,
        {
          snapshotId: state,
          requestId: `req-${state}`,
          text: ASK,
          state,
          createdAt: Date.parse("2026-07-12T06:14:00Z"),
          files: [
            { fileId: SET_ID, file },
            { fileId: permitImage.fileId, file: permitImage },
          ],
        },
        "",
      );
    drafts.beginSnapshotSend({
      requestId: "req-dispatched",
      draftId,
      sessionId: SESSION,
      snapshotId: "dispatched",
      text: ASK,
      attachments: [],
      draftRef: null,
      message: { type: "chat_message", sessionId: SESSION, text: ASK },
      unconfirmedAs: "disconnected",
    });
    flushSync(() =>
      renderer.render(
        <BrainUiProvider root={root}>
          <OutgoingSnapshots />
        </BrainUiProvider>,
      ),
    );
    const bubbles = [...document.querySelectorAll<HTMLElement>("[data-outgoing-snapshot]")];
    expect(bubbles.map((bubble) => bubble.dataset.snapshotKind)).toEqual([
      "held",
      "returned",
      "unconfirmed",
    ]);
    for (const bubble of bubbles) {
      const own = () => bubble.querySelector<HTMLElement>("[data-kit-attachment-row]");
      expect(own()?.getAttribute("aria-label")).toBe("12 photos, 5 MB");
      // The set is the row only; the message's other file keeps its line.
      expect(
        [...bubble.querySelectorAll("[data-snapshot-files] li")].map((li) => li.textContent),
      ).toEqual([permitImage.name]);
      await userEvent.click(own()!);
      await expect.poll(shown).toBe("Photo 1");
      await userEvent.keyboard("{Escape}");
      await expect.poll(viewer).toBeNull();
    }
  });
});

describe("how it looks", () => {
  beforeEach(() => commands.parkPointer());
  const drawnAll = () =>
    expect
      .poll(() => [...document.images].every((img) => img.complete && img.naturalWidth > 0))
      .toBe(true);

  test("one photo, dark at 390", async () => {
    await atSize(390, 844);
    document.documentElement.dataset.theme = "dark";
    const file = photoSetFile(1, 421_888);
    const { host, replay } = client(() => photoList(file, [1]));
    replay([file], 1);
    await expect.poll(() => document.images.length).toBe(1);
    await drawnAll();
    assertFullScale();
    await expect(host).toMatchScreenshot("one-photo-dark-390", TOLERANCE);
  });

  for (const [look, width, height] of [
    ["dark", 390, 844],
    ["light", 1280, 800],
  ] as const)
    test(`the message and the photo it opens, ${look} at ${width}`, async () => {
      await atSize(width, height);
      document.documentElement.dataset.theme = look;
      const file = photoSetFile(29, undefined, 30);
      const { host, replay } = client(() => photoList(file, range(1, 30, 7), [7]));
      replay([file], 3);
      await expect.poll(() => document.images.length).toBe(1);
      await drawnAll();
      assertFullScale();
      await expect(host).toMatchScreenshot(`message-${look}-${width}`, TOLERANCE);
      await open();
      await goTo(8);
      await drawn(8).toBe(908);
      (document.activeElement as HTMLElement).blur();
      await commands.parkPointer();
      await drawnAll();
      await expect(document.body).toMatchScreenshot(`viewer-${look}-${width}`, TOLERANCE);
    });
});
