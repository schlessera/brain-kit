import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { AttachmentFile } from "@schlessera/brain-ui-sdk/protocol";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { MessageBubble } from "../../src/components/chat/message-bubble.js";
import { sentTrackFiles } from "../sent-track-fixtures.js";

let renderer: Root | undefined,
  root: BrainUiRoot | undefined,
  host: HTMLDivElement | undefined,
  styles: HTMLStyleElement;
let viewport: { width: number; height: number },
  outer: { width: number; height: number },
  themeBefore: string | undefined;
beforeEach(() => {
  viewport = { width: innerWidth, height: innerHeight };
  themeBefore = document.documentElement.dataset.theme;
});
beforeAll(async () => {
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
});
afterAll(() => styles.remove());
afterEach(async () => {
  if (renderer) flushSync(() => renderer!.unmount());
  root?.dispose();
  host?.remove();
  renderer = undefined;
  root = undefined;
  host = undefined;
  if (themeBefore === undefined) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = themeBefore;
  await page.viewport(viewport.width, viewport.height);
  if (outer) await commands.formViewport(outer.width - 100, outer.height - 120);
});
const noop = () => {};
const timestamp = Date.parse("2026-07-12T06:12:00Z");
for (const width of [320, 1280])
  for (const theme of ["dark", "light"]) {
    test(`${theme} ${width}: actual sent/replayed GPX and no-line KML wrap all facts and stay out of the tab order`, async () => {
      outer = await commands.formViewport(width, 900);
      await page.viewport(width, 900);
      document.documentElement.dataset.theme = theme;
      const requests: string[] = [];
      root = createBrainUiRoot({
        storage: null,
        request: async (url) => {
          requests.push(String(url));
          throw new Error("no attachment lookup");
        },
      });
      const files = sentTrackFiles();
      expect(files[0]!.bytes).toBeGreaterThan(0);
      expect(files[1]!.summary!.waypointCount).toBe(4);
      root.stores.chat
        .getState()
        .addUserMessage(null, "Here is the route.", undefined, undefined, undefined, files);
      const message = { ...root.stores.chat.getState().draft!.messages[0]!, timestamp };
      host = document.createElement("div");
      host.style.cssText = `width:${Math.min(width, 720)}px;background:var(--bk-color-canvas);color:var(--bk-color-ink)`;
      document.body.append(host);
      renderer = createRoot(host);
      const draw = (value: typeof message) =>
        flushSync(() =>
          renderer!.render(
            <BrainUiProvider root={root!}>
              <button data-before>Before attachments</button>
              <MessageBubble
                message={value}
                onToolApproval={noop}
                onAskUserSubmit={noop}
                onAskUserCancel={noop}
                onAskUserListSubmit={noop}
              />
              <button data-after>Continue</button>
            </BrainUiProvider>,
          ),
        );
      draw(message);
      const rows = [...host.querySelectorAll<HTMLElement>("[data-kit-attachment-row]")];
      expect(rows).toHaveLength(2);
      const facts = rows.map((row) => row.textContent);
      expect(facts[0]).toContain(files[0]!.incomingName);
      expect(facts[0]).toContain(`Staged as ${files[0]!.name}`);
      expect(facts[1]).toContain("4 waypoints; no usable track line. The original is attached.");
      for (const row of rows) {
        expect(row.getAttribute("role")).toBeNull();
        expect(row.hasAttribute("tabindex")).toBe(false);
        expect(row.querySelectorAll('a,button,[role="button"],[tabindex]')).toHaveLength(0);
        for (const line of row.querySelectorAll<HTMLElement>("b,span")) {
          expect(line.scrollWidth, "complete supplied label/metadata fits").toBeLessThanOrEqual(
            line.clientWidth + 1,
          );
          if (line.tagName === "B") {
            expect(getComputedStyle(line).textOverflow).not.toBe("ellipsis");
            expect(getComputedStyle(line).whiteSpace).toBe("normal");
          }
        }
      }
      expect(host.textContent).not.toContain("0:38");
      expect(host.textContent).not.toContain("transcribed on device");
      expect(host.textContent).not.toContain("untrusted");
      expect(requests).toEqual([]);
      host.querySelector<HTMLButtonElement>("[data-before]")!.focus();
      await userEvent.tab();
      expect(document.activeElement).toBe(host.querySelector("[data-after]"));
      root.stores.chat.getState().setActiveSession("sent-replay");
      root.connection.handleServerMessage({
        type: "session_history",
        sessionId: "sent-replay",
        messages: [{ role: "user", content: message.content, toolCalls: [], files }],
      });
      draw({ ...root.stores.chat.getState().buffers["sent-replay"]!.messages[0]!, timestamp });
      expect(
        [...host.querySelectorAll("[data-kit-attachment-row]")].map((row) => row.textContent),
      ).toEqual(facts);
      expect(requests).toEqual([]);
      await expect
        .poll(
          () =>
            getComputedStyle(host!.querySelector("[data-kit-attachment-row]")!.closest(".py-4")!)
              .opacity,
        )
        .toBe("1");
      await commands.formViewport(width, Math.ceil(host.scrollHeight) + 32);
      await page.viewport(width, Math.ceil(host.scrollHeight) + 32);
      await page.screenshot({
        element: host,
        path: `../../.vitest-attachments/sent-attachments/${theme}-${width}.png`,
      });
    });
  }
// One theme per width: the image targets are measured, never captured or read
// for colour, and Storybook owns light/dark parity.
for (const width of [320, 1280]) {
  test(`${width}: live images retain 80px zoom targets and replay retains only its known count`, async () => {
    outer = await commands.formViewport(width, 800);
    await page.viewport(width, 800);
    root = createBrainUiRoot({ storage: null });
    const pixel = document.createElement("canvas");
    pixel.width = 1;
    pixel.height = 1;
    pixel.getContext("2d")!.fillRect(0, 0, 1, 1);
    const preview = pixel.toDataURL("image/png");
    root.stores.chat
      .getState()
      .addUserMessage(
        null,
        "The crossing.",
        undefined,
        [{ previewUrl: preview, mediaType: "image/png" }],
        undefined,
      );
    host = document.createElement("div");
    host.style.width = `${Math.min(width, 720)}px`;
    document.body.append(host);
    renderer = createRoot(host);
    const draw = () =>
      flushSync(() =>
        renderer!.render(
          <BrainUiProvider root={root!}>
            <MessageBubble
              message={{ ...root!.stores.chat.getState().draft!.messages[0]!, timestamp }}
              onToolApproval={noop}
              onAskUserSubmit={noop}
              onAskUserCancel={noop}
              onAskUserListSubmit={noop}
            />
          </BrainUiProvider>,
        ),
      );
    draw();
    const image = host.querySelector("img")!;
    await expect.poll(() => image.naturalWidth).toBe(1);
    expect(image.getBoundingClientRect().width, "SENT_IMAGE_ZOOM_TARGET").toBe(80);
    expect(image.getBoundingClientRect().height).toBe(80);
    expect(host.querySelectorAll("[data-kit-attachment-row]")).toHaveLength(0);
    const trigger = image.closest<HTMLButtonElement>('button[type="button"]')!;
    expect(trigger, "SENT_IMAGE_NATIVE_TRIGGER").not.toBeNull();
    expect(image.hasAttribute("role")).toBe(false);
    expect(image.hasAttribute("tabindex")).toBe(false);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => document.querySelectorAll('[role="dialog"]').length).toBe(1);
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelectorAll('[role="dialog"]').length).toBe(0);
    root.connection.handleServerMessage({
      type: "session_history",
      messages: [{ role: "user", content: "The crossing.", toolCalls: [], attachmentCount: 1 }],
    });
    draw();
    expect(host.textContent).toContain("1 image");
    expect(host.querySelectorAll("img,[data-kit-attachment-row]")).toHaveLength(0);
  });
}

/**
 * Sent composer originals (#3155): each row says what the host recorded the
 * agent reading (#3589), from the session's reads route and its live frames.
 * The real root, its reads client and MessageBubble; the host is a fixture
 * answering the route. No key, no network.
 */
const ORIGINALS = (() => {
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const base = (n: number, name: string) => ({
    fileId: id(n),
    name,
    path: `.brain-ui/attachments/${id(n)}/${name}`,
    sha256: String(n).repeat(64),
  });
  return [
    {
      ...base(1, "ithaca-permit-harbour-fees-and-mooring-rules.pdf"),
      mediaType: "application/pdf",
      bytes: 2_516_582,
      kind: "pdf",
      reader: "pdf",
    },
    {
      ...base(2, "crew-list.txt"),
      mediaType: "text/plain",
      bytes: 1_843,
      kind: "text",
      reader: "text",
    },
    {
      ...base(3, "sirens.m4a"),
      mediaType: "audio/mp4",
      bytes: 3_250_000,
      kind: "binary",
      reader: "none",
    },
    {
      ...base(4, "aeolus-ledger.pdf"),
      mediaType: "application/pdf",
      bytes: 655_360,
      kind: "pdf",
      reader: "pdf",
    },
  ] as const;
})();
for (const width of [320, 1280])
  for (const theme of ["dark", "light"]) {
    test(`${theme} ${width}: sent originals show recorded reads, update in place from a frame, and claim nothing before the host answers`, async () => {
      outer = await commands.formViewport(width, 900);
      await page.viewport(width, 900);
      document.documentElement.dataset.theme = theme;
      const SESSION = "odysseus-ithaca";
      const asked: string[] = [];
      let answer!: () => void;
      const answered = new Promise<void>((resolve) => {
        answer = resolve;
      });
      const at = Date.parse("2026-07-12T06:14:00Z");
      root = createBrainUiRoot({
        storage: null,
        request: async (url) => {
          asked.push(new URL(String(url), "http://fixture.invalid").pathname);
          if (!String(url).includes("/attachment-reads"))
            throw new Error("only the reads route is fixtured");
          await answered;
          return Response.json({
            sessionId: SESSION,
            reads: [
              {
                fileId: ORIGINALS[0].fileId,
                turnId: "turn-1",
                outcome: "read",
                scope: { pages: [1, 3], pageCount: 12 },
                at,
              },
              {
                fileId: ORIGINALS[3].fileId,
                turnId: "turn-1",
                outcome: "encrypted",
                scope: null,
                at: at + 1,
              },
            ],
          });
        },
      });
      root.stores.chat.getState().setActiveSession(SESSION);
      root.connection.handleServerMessage({
        type: "server_hello",
        protocolRev: 5,
        capabilities: { composerFiles: true, attachmentReads: true },
      });
      root.connection.handleServerMessage({
        type: "session_history",
        sessionId: SESSION,
        messages: [
          {
            role: "user",
            content: "Which harbour fees does the permit list?",
            toolCalls: [],
            attachmentFiles: [...ORIGINALS],
          },
        ],
      });
      host = document.createElement("div");
      host.style.cssText = `width:${Math.min(width, 720)}px;background:var(--bk-color-canvas);color:var(--bk-color-ink)`;
      document.body.append(host);
      renderer = createRoot(host);
      flushSync(() =>
        renderer!.render(
          <BrainUiProvider root={root!}>
            <MessageBubble
              message={{
                ...root!.stores.chat.getState().buffers[SESSION]!.messages[0]!,
                timestamp,
              }}
              onToolApproval={noop}
              onAskUserSubmit={noop}
              onAskUserCancel={noop}
              onAskUserListSubmit={noop}
            />
          </BrainUiProvider>,
        ),
      );
      const rows = () =>
        [...host!.querySelectorAll<HTMLElement>("[data-sent-files] [data-kit-attachment-row]")].map(
          (row) => row.textContent ?? "",
        );
      expect(asked).toEqual([`/api/sessions/${SESSION}/attachment-reads`]);
      // Before the host answers, no row claims read or not read yet.
      expect(rows()).toHaveLength(4);
      for (const row of rows()) expect(row).not.toMatch(/not read yet|\bread\b|couldn't read/);
      answer();
      await expect.poll(() => rows()[0]).toContain("PDF · 2.4 MB · read p. 1–3");
      expect(rows()[1]).toContain("Text · 2 KB · not read yet");
      expect(rows()[2]).toContain("3.1 MB · no reader for this kind of file");
      expect(rows()[3]).toContain("PDF · 640 KB · couldn't read: password-protected");
      // A later turn's read arrives as a frame and updates its row in place.
      root.connection.handleServerMessage({
        type: "attachment_read",
        sessionId: SESSION,
        read: {
          fileId: ORIGINALS[1].fileId,
          turnId: "turn-2",
          outcome: "partial",
          scope: { bytes: [0, 1_024], totalBytes: 1_843 },
          at: at + 2,
        },
      });
      await expect.poll(() => rows()[1]).toContain("Text · 2 KB · read stopped at 1 KB");
      for (const row of host.querySelectorAll<HTMLElement>(
        "[data-sent-files] [data-kit-attachment-row]",
      )) {
        for (const line of row.querySelectorAll<HTMLElement>("b,span"))
          expect(line.scrollWidth, "complete label/metadata fits").toBeLessThanOrEqual(
            line.clientWidth + 1,
          );
      }
      expect(asked, "one read of the route, no other request").toHaveLength(1);
      await expect
        .poll(
          () =>
            getComputedStyle(host!.querySelector("[data-kit-attachment-row]")!.closest(".py-4")!)
              .opacity,
        )
        .toBe("1");
      await commands.formViewport(width, Math.ceil(host.scrollHeight) + 32);
      await page.viewport(width, Math.ceil(host.scrollHeight) + 32);
      await page.screenshot({
        element: host,
        path: `../../.vitest-attachments/sent-attachments/originals-${theme}-${width}.png`,
      });
    });
  }

/**
 * A sent image as one attachment (#3988): paired with its preview by the
 * original's id alone, one press to the viewer, and the original inside it.
 * The real root, store and MessageBubble; the host is a fixture that answers
 * the original's route. No key, no network.
 */
describe("a sent image and its original", () => {
  const id = (n: number) => `00000000-0000-4000-8000-0000000001${n.toString().padStart(2, "0")}`;
  const image = (
    n: number,
    name: string,
    bytes: number,
    mediaType = "image/jpeg",
    reader: "image" | "none" = "image",
  ) => ({
    fileId: id(n),
    name,
    path: `.brain-ui/attachments/${id(n)}/${name}`,
    sha256: String(n).repeat(64),
    mediaType,
    bytes,
    kind: "image" as const,
    reader,
  });
  const RAFT = image(1, "raft-at-ithaca.jpg", 2_516_582);
  const TWIN = image(2, "raft-at-ithaca.jpg", 1_153_434);
  const SKETCH = image(3, "sail-sketch.heic", 3_145_728, "image/heic", "none");
  const MAST = image(4, "mast.svg", 2_048, "image/svg+xml");
  const NOTES = { ...ORIGINALS[0], fileId: id(5), name: "ithaca-harbour-notes.pdf" };
  const SESSION = "odysseus-raft";
  const missing = () =>
    Response.json({ error: "ATTACHMENT_NOT_FOUND", message: "none" }, { status: 404 });

  const picture = (color: string) => {
    const canvas = document.createElement("canvas");
    canvas.width = 60;
    canvas.height = 80;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 60, 80);
    return canvas.toDataURL("image/png");
  };
  const frame = (color: string, fileId?: string) => ({
    previewUrl: picture(color),
    mediaType: "image/png",
    ...(fileId ? { fileId } : {}),
  });

  interface Send {
    attachments?: ReturnType<typeof frame>[];
    files: (typeof RAFT | typeof NOTES)[];
  }
  /** `answer` is the host's for the original's route. */
  async function scene(
    { attachments, files }: Send,
    {
      width = 320,
      theme = "dark",
      answer = missing as (url: string) => Response,
      empty = false,
    } = {},
  ) {
    outer ??= await commands.formViewport(width, 900);
    await page.viewport(width, 900);
    document.documentElement.dataset.theme = theme;
    const asked: string[] = [];
    root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        asked.push(String(url));
        return answer(String(url));
      },
    });
    const chat = root.stores.chat.getState();
    chat.setActiveSession(SESSION);
    if (!empty)
      chat.addUserMessage(
        SESSION,
        "Where should the raft be moored?",
        undefined,
        attachments,
        undefined,
        undefined,
        files as unknown as AttachmentFile[],
      );
    host = document.createElement("div");
    host.style.cssText = `width:${Math.min(width, 720)}px;background:var(--bk-color-canvas);color:var(--bk-color-ink)`;
    document.body.append(host);
    renderer = createRoot(host);
    const show = () =>
      flushSync(() =>
        renderer!.render(
          <BrainUiProvider root={root!}>
            <MessageBubble
              message={{
                ...root!.stores.chat
                  .getState()
                  .buffers[SESSION]!.messages.find((m) => m.role === "user")!,
                timestamp,
              }}
              onToolApproval={noop}
              onAskUserSubmit={noop}
              onAskUserCancel={noop}
              onAskUserListSubmit={noop}
            />
          </BrainUiProvider>,
        ),
      );
    if (!empty) show();
    return { asked, show };
  }
  const rows = () => [...host!.querySelectorAll<HTMLElement>("[data-kit-attachment-row]")];
  const pictures = () =>
    rows().map((row) => row.querySelector<HTMLImageElement>("img")?.src ?? null);
  /** Pictures outside any row: the ones whose original is not known. */
  const loose = () =>
    [...host!.querySelectorAll<HTMLImageElement>("img")].filter(
      (img) => !img.closest("[data-kit-attachment-row]"),
    );
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"], dialog[open]');
  const acts = () =>
    [...(dialog()?.querySelectorAll<HTMLElement>("button") ?? [])]
      .map((b) => b.textContent!)
      .filter((text) => text.endsWith("original"));
  const act = (name: string) =>
    [...dialog()!.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === name)!;

  for (const width of [320, 1280])
    for (const theme of ["dark", "light"])
      test(`${theme} ${width}: each is one row in the order sent, paired by id and not by name`, async () => {
        const [first, second] = [frame("#2a6f97", TWIN.fileId), frame("#8a6a3f", RAFT.fileId)];
        const { asked } = await scene(
          // The frames come in another order than the files, and one has no original.
          { attachments: [first, frame("#444"), second], files: [RAFT, NOTES, TWIN, SKETCH] },
          { width, theme },
        );
        expect(rows().map((row) => row.querySelector("b")!.textContent)).toEqual([
          RAFT.name,
          NOTES.name,
          TWIN.name,
          SKETCH.name,
        ]);
        expect(pictures(), "PAIRED_BY_ID").toEqual([
          second.previewUrl,
          null,
          first.previewUrl,
          null,
        ]);
        expect(loose(), "ONE_DISPLAY_EACH").toHaveLength(1);
        expect(host!.textContent).not.toMatch(/\d images?\b/);
        expect(rows()[0]!.textContent).toContain("Image \u00b7 2.4 MB \u00b7 sent \u00b7 1 of 2");
        expect(rows()[2]!.textContent).toContain("Image \u00b7 1.1 MB \u00b7 sent \u00b7 2 of 2");
        expect(rows()[3]!.textContent).toContain("preview not available");
        expect(host!.textContent, "a preview is no reading").not.toMatch(/\bread\b/);
        const thumb = rows()[0]!.querySelector("img")!.getBoundingClientRect();
        expect(thumb.width).toBe(width < 768 ? 64 : 96);
        for (const row of [rows()[0]!, rows()[2]!, rows()[3]!]) {
          expect(row.tagName).toBe("BUTTON");
          expect(row.getAttribute("type")).toBe("button");
          expect(row.getAttribute("role")).toBeNull();
          expect(row.querySelectorAll("button,a,[role=button],[tabindex]")).toHaveLength(0);
          expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
          const icon = row.querySelector(
            ".bk-attach-large > svg:last-child, .bk-attach-large > :last-child",
          )!;
          expect(icon.getBoundingClientRect().left, "ACTION_MARK_ENDS_THE_LINE").toBeGreaterThan(
            row.querySelector("b")!.getBoundingClientRect().left,
          );
        }
        for (const line of host!.querySelectorAll<HTMLElement>("[data-kit-attachment-row] b"))
          expect(line.scrollWidth).toBeLessThanOrEqual(line.clientWidth + 1);
        expect(asked.filter((url) => url.includes("/attachments/"))).toEqual([]);
        await expect.poll(() => getComputedStyle(rows()[0]!.closest(".py-4")!).opacity).toBe("1");
        await commands.formViewport(width, Math.ceil(host!.scrollHeight) + 32);
        await page.viewport(width, Math.ceil(host!.scrollHeight) + 32);
        await page.screenshot({
          element: host!,
          path: `../../.vitest-attachments/sent-attachments/sent-image-${theme}-${width}.png`,
        });
      });

  test("the row opens its preview and asks for nothing; the original opens and downloads from there", async () => {
    const { asked } = await scene(
      { attachments: [frame("#2a6f97", RAFT.fileId)], files: [RAFT] },
      { answer: () => new Response("raft", { headers: { "content-type": "image/jpeg" } }) },
    );
    const row = page.getByRole("button", {
      name: "raft-at-ithaca.jpg, Image, 2.4 MB, sent. Open preview.",
      exact: true,
    });
    (row.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect
      .poll(acts, { message: "ORIGINAL_IN_VIEWER" })
      .toEqual(["Open original", "Download original"]);
    const original = () => asked.filter((url) => url.includes("/attachments/"));
    expect(original(), "OPENING_READS_NOTHING").toEqual([]);
    for (const name of ["Open original", "Download original"]) {
      const box = act(name).getBoundingClientRect();
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.right).toBeLessThanOrEqual(320);
    }

    const tab = { opener: window as unknown, location: { replace: vi.fn() }, close: vi.fn() };
    const opened = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    const saved: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    try {
      act("Open original").click();
      await expect
        .poll(() => tab.location.replace.mock.calls.flat())
        .toEqual([expect.stringMatching(new RegExp(`/attachments/${RAFT.fileId}$`))]);
      expect(tab.opener).toBeNull();
      act("Download original").click();
      await expect.poll(() => saved).toEqual(["raft-at-ithaca.jpg"]);
    } finally {
      opened.mockRestore();
      click.mockRestore();
    }
    expect(original()).toHaveLength(2);
    await userEvent.keyboard("{Escape}");
    await expect.poll(dialog).toBeNull();
    expect(document.activeElement, "FOCUS_RETURNS_TO_THE_ROW").toBe(rows()[0]);
  });

  test.each([
    ["gone", missing, "original no longer available"],
    [
      "forbidden",
      () => Response.json({ error: "x" }, { status: 403 }),
      "original not shared with you",
    ],
  ] as const)(
    "an original that is %s keeps its preview and loses its actions",
    async (_, answer, note) => {
      await scene({ attachments: [frame("#2a6f97", RAFT.fileId)], files: [RAFT] }, { answer });
      rows()[0]!.click();
      await expect.poll(acts).toHaveLength(2);
      act("Download original").click();
      await expect.poll(acts, { message: "NO_ACTION_WITHOUT_THE_ORIGINAL" }).toEqual([]);
      expect(dialog()!.querySelector('[role="group"] [role="status"]')!.textContent).toBe(note);
      expect(dialog()!.querySelector('[aria-label="Share image"]')).toBeNull();
      expect(document.body.innerHTML, "NO_ADDRESS").not.toContain(`/attachments/${RAFT.fileId}`);
      await userEvent.keyboard("{Escape}");
      await expect.poll(dialog).toBeNull();
      expect(rows()[0]!.textContent).toContain(note);
      expect(pictures()[0]).not.toBeNull();
      expect(rows()[0]!.tagName, "the preview still opens").toBe("BUTTON");
    },
  );

  test("a failure that says nothing of the original keeps the way to it", async () => {
    await scene(
      { attachments: [frame("#2a6f97", RAFT.fileId)], files: [RAFT] },
      { answer: () => new Response("", { status: 503 }) },
    );
    rows()[0]!.click();
    await expect.poll(acts).toHaveLength(2);
    act("Download original").click();
    await expect
      .poll(() => dialog()!.querySelector('[role="group"] [role="status"]')!.textContent)
      .toBe("Couldn't get the original. Try again.");
    expect(acts()).toHaveLength(2);
  });

  // An SVG's source can be read like a text file, whatever the row shows of the picture.
  for (const previews of [true, false])
    test(`an SVG ${previews ? "with its preview" : "without a preview"} says what was read of its source, and no other image does`, async () => {
      const svg = (n: number, name: string) => image(n, name, 2_048, "image/svg+xml");
      const files = [
        svg(11, "mast.svg"),
        svg(12, "sail.svg"),
        svg(13, "keel.svg"),
        svg(14, "oar.svg"),
        RAFT,
      ];
      const at = Date.parse("2026-07-12T06:14:00Z");
      const record = (n: number, outcome: string, end?: number) => ({
        fileId: files[n]!.fileId,
        turnId: "turn-1",
        outcome,
        scope: end ? { bytes: [0, end], totalBytes: 2_048 } : null,
        at: at + n,
      });
      await scene(
        {
          attachments: previews ? files.map((file) => frame("#2a6f97", file.fileId)) : undefined,
          files,
        },
        {
          answer: (url) =>
            url.includes("/attachment-reads")
              ? Response.json({
                  sessionId: SESSION,
                  reads: [
                    record(0, "read", 2_048),
                    record(1, "partial", 1_024),
                    record(2, "changed"),
                    // What a read of any other image records.
                    record(4, "unavailable"),
                  ],
                })
              : missing(),
        },
      );
      const said = () =>
        rows().map((row) => row.getAttribute("aria-label")!.replace(/\. (?:Open|Download).*$/, ""));
      const unknown = files.map(
        (file) => `${file.name}, Image, ${file === RAFT ? "2.4 MB" : "2 KB"}, sent`,
      );
      expect(said(), "SVG_READS_UNKNOWN").toEqual(unknown);
      root!.connection.handleServerMessage({
        type: "server_hello",
        protocolRev: 5,
        capabilities: { composerFiles: true, attachmentReads: true },
      });
      await expect
        .poll(said, { message: "SVG_READS_SHOWN" })
        .toEqual([
          "mast.svg, Image, 2 KB, read",
          "sail.svg, Image, 2 KB, read stopped at 1 KB",
          "keel.svg, Image, 2 KB, original changed since sending",
          "oar.svg, Image, 2 KB, not read yet",
          "raft-at-ithaca.jpg, Image, 2.4 MB, sent",
        ]);
      expect(pictures().filter(Boolean)).toHaveLength(previews ? 5 : 0);
      root!.connection.handleServerMessage({
        type: "attachment_read",
        sessionId: SESSION,
        read: { ...record(3, "failed"), outcome: "failed", scope: null },
      });
      await expect
        .poll(() => said()[3], { message: "SVG_FAILED_READ" })
        .toBe("oar.svg, Image, 2 KB, couldn't read");
      if (!previews) return;
      rows()[1]!.click();
      await expect
        .poll(() => dialog()?.textContent, { message: "SVG_READ_IN_VIEWER" })
        .toContain("read stopped at 1 KB");
    });

  // The host shows an image in a tab only when it has a reader for it and it carries no script.
  for (const [name, mediaType, reader, opens] of [
    ["raft.jpg", "image/jpeg", "image", true],
    ["raft.png", "image/png", "image", true],
    ["raft.gif", "image/gif", "image", true],
    ["raft.webp", "image/webp", "image", true],
    ["raft.bmp", "image/bmp", "image", true],
    ["packed-raft.bmp", "image/bmp", "none", false],
    ["raft.heic", "image/heic", "none", false],
    ["raft.heif", "image/heif", "none", false],
    ["raft.svg", "image/svg+xml", "image", false],
  ] as const)
    test(`${name} (reader ${reader}) ${opens ? "opens in a tab" : "is only downloaded"}, from its row and from the viewer`, async () => {
      const file = image(21, name, 2_048, mediaType, reader);
      const answer = () => new Response("raft");
      const tab = { opener: null, location: { replace: vi.fn() }, close: vi.fn() };
      const opened = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
      const saved: string[] = [];
      const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
        this: HTMLAnchorElement,
      ) {
        saved.push(this.download);
      });
      try {
        await scene({ files: [file] }, { answer });
        const does = opens ? "Open original" : "Download original";
        expect(rows()[0]!.getAttribute("aria-label"), "ROW_SAYS_WHAT_THE_HOST_ALLOWS").toMatch(
          new RegExp(`\\. ${does}\\.$`),
        );
        rows()[0]!.focus();
        await userEvent.keyboard("{Enter}");
        await expect.poll(() => tab.location.replace.mock.calls.length + saved.length).toBe(1);
        expect(opened.mock.calls.length, "NO_EMPTY_TAB").toBe(opens ? 1 : 0);
        expect(saved).toEqual(opens ? [] : [name]);

        flushSync(() => renderer!.unmount());
        root!.dispose();
        host!.remove();
        await scene({ attachments: [frame("#2a6f97", file.fileId)], files: [file] }, { answer });
        rows()[0]!.click();
        await expect
          .poll(acts, { message: "VIEWER_OFFERS_WHAT_THE_HOST_ALLOWS" })
          .toEqual(opens ? ["Open original", "Download original"] : ["Download original"]);
        act("Download original").click();
        await expect.poll(() => saved.length).toBe(opens ? 1 : 2);
        expect(opened).toHaveBeenCalledTimes(opens ? 1 : 0);
      } finally {
        opened.mockRestore();
        click.mockRestore();
      }
    });

  test("a saved message keeps the pairs of this page; after a reload the originals stand alone and claim no failure", async () => {
    const files = [RAFT, MAST];
    const own = frame("#2a6f97", RAFT.fileId);
    const { show } = await scene({ attachments: [own], files });
    const history = () =>
      root!.connection.handleServerMessage({
        type: "session_history",
        sessionId: SESSION,
        messages: [
          {
            role: "user",
            content: "Where should the raft be moored?",
            toolCalls: [],
            attachmentCount: 1,
            attachmentFiles: files as unknown as AttachmentFile[],
          },
        ],
      });
    // Another chat and back: the message is the page's own still.
    root!.stores.chat.getState().setActiveSession("odysseus-other");
    root!.stores.chat.getState().setActiveSession(SESSION);
    show();
    expect(pictures()).toEqual([own.previewUrl, null]);
    expect(loose()).toHaveLength(0);

    // What a reconnect delivers to a page that is still open.
    history();
    show();
    expect(pictures(), "HISTORY_KEEPS_THE_PAIR").toEqual([own.previewUrl, null]);
    expect(loose()).toHaveLength(0);

    // A reload: a new page that has only history.
    flushSync(() => renderer!.unmount());
    root!.dispose();
    host!.remove();
    const reloaded = await scene({ files: [] }, { empty: true });
    history();
    reloaded.show();
    expect(rows()).toHaveLength(2);
    expect(host!.textContent, "HISTORY_CLAIMS_NO_FAILURE").not.toContain("not available");
    expect(rows().map((row) => row.getAttribute("aria-label"))).toEqual([
      "raft-at-ithaca.jpg, Image, 2.4 MB, sent. Open original.",
      // The host gives an SVG only as a download.
      "mast.svg, Image, 2 KB, sent. Download original.",
    ]);
  });
});
