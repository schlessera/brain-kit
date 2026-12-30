/// <reference types="@vitest/browser-playwright" />
import { afterAll, beforeAll, expect, test, vi, type TestContext } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createBrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import {
  CONVERSATION_LIMITS,
  type DialogueRecord,
  type ServerConversationOpened,
} from "@schlessera/brain-ui-sdk/protocol";
import type { ConversationRecognition } from "../../src/voice/conversation-client.js";
import { installFaultNetwork } from "./offline/fault-network.js";
import { pointDetails } from "./spoken-details.js";

const SESSION = "odysseus-raft";
let styles: HTMLStyleElement;
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-07-12T12:00:00Z"));
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
});
afterAll(() => {
  styles.remove();
  vi.useRealTimers();
});

async function scene(
  ctx: TestContext,
  width = 320,
  theme: "light" | "dark" = "dark",
  zoom = 1,
  fullChat = true,
) {
  const previous = {
    width: innerWidth,
    height: innerHeight,
    theme: document.documentElement.dataset.theme,
    size: document.documentElement.style.fontSize,
  };
  const outer = await commands.formViewport(width, 720);
  await page.viewport(width, 720);
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.fontSize = `${16 * zoom}px`;
  const network = installFaultNetwork({
    routes: (url) =>
      url.pathname.endsWith("/sessions") ? Response.json({ sessions: [] }) : undefined,
    onOpen(socket) {
      socket.deliver({
        type: "server_hello",
        protocolRev: 5,
        principalKey: "odysseus",
        capabilities: {},
      });
      socket.deliver({ type: "session_info", sessionId: SESSION, isNew: false });
      socket.deliver({ type: "session_history", sessionId: SESSION, messages: [] });
      socket.deliver({ type: "status", sessionId: SESSION, status: "idle" });
    },
  });
  const ui = createBrainUiRoot({ storage: null, request: network.request });
  ui.stores.chat.getState().setActiveSession(SESSION);
  ui.stores.ui.getState().setTheme(theme);
  const host = document.createElement("div");
  host.style.cssText = `position:fixed;inset:0;width:${width}px;height:720px;background:var(--bk-color-canvas);padding:${fullChat ? 0 : 16}px;color:var(--bk-color-ink);overflow:auto`;
  document.body.append(host);
  const root = createRoot(host);
  const render = (content = <ChatPage />) =>
    flushSync(() => root.render(<BrainUiProvider root={ui}>{content}</BrainUiProvider>));
  render(fullChat ? <ChatPage /> : <></>);
  const release = ui.connection.connect();
  ctx.onTestFinished(async () => {
    flushSync(() => root.unmount());
    release();
    ui.dispose();
    network.restore();
    host.remove();
    document.documentElement.style.fontSize = previous.size;
    if (previous.theme === undefined) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = previous.theme;
    await page.viewport(previous.width, previous.height);
    await commands.formViewport(outer.width - 100, outer.height - 120);
  });
  await expect.poll(() => ui.stores.connection.getState().wsStatus).toBe("connected");
  return { ui, host, render, network };
}
function fragments(providerId = "gemini-live", count = 100): ConversationRecognition[] {
  return Array.from({ length: count }, (_, sequence) => ({
    kind: "unassigned_input_fragment",
    conversationId: "odysseus-voice",
    epoch: 1,
    sessionId: SESSION,
    providerId,
    activation: 1,
    contextual: true,
    sequence,
    timing: { kind: "unavailable" },
    text:
      sequence === 0 ? "Find the raft preparation notes. " : "Keep the launch list within reach. ",
    finalization: sequence === count - 1 ? "final" : "unknown",
  }));
}
async function closeDetails() {
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => document.querySelector("dialog[open]")).toBeNull();
}

const profile = (providerId = "gpt-live"): ServerConversationOpened => ({
  type: "conversation_opened",
  conversationId: "new-voice",
  epoch: 2,
  sessionId: SESSION,
  providerId,
  historyOwnerId: "odysseus-voice",
  historyGeneration: 1,
  capabilities: {
    nonblockingWork: "supported",
    manualEndpoint: "supported",
    finalTranscript: "unproven",
    remoteOutputCancelAck: "unproven",
    exactPermissionSpeech: "unproven",
    echoIsolatedInput: "unproven",
    outputWordAlignment: "unproven",
    contextualTasks: "supported",
  },
  disclosure: {
    voiceService:
      providerId === "gpt-live" ? "Audio goes to GPT-Live." : "Audio goes to Gemini Live.",
    destinations: [],
  },
  limits: { ...CONVERSATION_LIMITS },
  resync: { work: 0, outputs: 0 },
});
function retained(sequence: number, text: string, kind: "input" | "output" = "input") {
  return {
    sequence,
    identity: `record-${sequence}`,
    evidence: {
      kind: "voice" as const,
      conversationId: "odysseus-voice",
      epoch: 1,
      providerId: "gemini-live",
      event:
        kind === "input"
          ? {
              kind: "unassigned_input_fragment" as const,
              sequence,
              text,
              timing: { kind: "unavailable" as const },
            }
          : { kind: "output_transcript" as const, outputId: "retained-reply", sequence, text },
    },
  };
}
function evidence(s: Awaited<ReturnType<typeof scene>>) {
  flushSync(() =>
    s.ui.connection.conversation.state.setState({
      sessionId: SESSION,
      profile: profile(),
      dialogue: {
        [SESSION]: {
          ownerId: "odysseus-voice",
          sessionId: SESSION,
          generation: 1,
          coverage: "partial",
          through: 2,
          records: [
            retained(1, "Check the mast lashings. "),
            retained(2, "The mast lashings were checked.", "output"),
          ],
        },
      },
      dialogueRestoredThrough: { [SESSION]: 2 },
      recognition: [
        {
          ...fragments("gemini-live", 1)[0]!,
          sequence: 3,
          text: "Also check the sail.",
          unsaved: true,
        },
      ],
      outputs: [
        {
          conversationId: "odysseus-voice",
          epoch: 1,
          sessionId: SESSION,
          providerId: "gemini-live",
          outputId: "unsaved-reply",
          generated: "",
          unsavedGenerated: "The sail still needs review.",
          unsavedFragments: 1,
          playback: "unknown",
        },
      ],
    }),
  );
}
for (const theme of ["light", "dark"] as const)
  for (const width of [320, 1280])
    for (const zoom of [1, 2])
      test(`saved and unsaved evidence reflows with accessible details ${theme} ${width} ${zoom * 100}%`, async (ctx) => {
        const s = await scene(ctx, width, theme, zoom);
        evidence(s);
        const column = s.host.querySelector<HTMLElement>("[data-reading-column]")!;
        const qualifiers = [
          ...column.querySelectorAll<HTMLButtonElement>("[data-transcript-qualifiers]"),
        ];
        expect(qualifiers).toHaveLength(4);
        const unsaved = qualifiers.filter((q) => q.getAttribute("aria-label")!.includes("unsaved"));
        expect(unsaved).toHaveLength(2);
        expect(qualifiers[0]!.getAttribute("aria-label")).toContain(
          "Gemini Live; unverified; restored",
        );
        expect(column.textContent).not.toContain("Original discussion position unknown");
        expect(
          column.querySelectorAll(
            "[data-conversation-recognition] [aria-live],[data-conversation-output] [aria-live]",
          ),
        ).toHaveLength(0);
        expect(column.scrollWidth).toBeLessThanOrEqual(column.clientWidth + 1);
        const scroll = column.parentElement!;
        scroll.scrollTop = 0;
        await page.screenshot({
          element: s.host,
          path: `../../.vitest-attachments/durable-dialogue/rows-${theme}-${width}-${zoom}.png`,
        });
        scroll.scrollTop = scroll.scrollHeight;
        await page.screenshot({
          element: s.host,
          path: `../../.vitest-attachments/durable-dialogue/tail-${theme}-${width}-${zoom}.png`,
        });
        const trigger = unsaved.find((q) => q.dataset.transcriptQualifiers === "recognized")!;
        trigger.scrollIntoView({ block: "center" });
        expect(
          trigger.closest(".bk-spoken-turn")!.querySelector(".bk-transcript-glyphs"),
          "no glyph on a spoken turn (#3700)",
        ).toBeNull();
        trigger.focus();
        await userEvent.keyboard("{Enter}");
        const dialog = document.querySelector<HTMLDialogElement>("dialog[open]")!;
        expect(dialog.textContent).toContain(
          "Unsaved text evidence. These words are not saved and are unavailable after reload.",
        );
        expect(dialog.textContent).toContain("Words may be uncertain; speaker unverified.");
        expect(dialog.querySelector("details")!.open).toBe(false);
        expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth + 1);
        [...dialog.querySelectorAll("p")]
          .find((p) => p.textContent?.startsWith("Unsaved text evidence"))!
          .scrollIntoView({ block: "center" });
        await page.screenshot({
          element: dialog,
          path: `../../.vitest-attachments/durable-dialogue/unsaved-details-${theme}-${width}-${zoom}.png`,
        });
        await closeDetails();
        expect(document.activeElement).toBe(trigger);
        await pointDetails(unsaved.find((q) => q.dataset.transcriptQualifiers === "generated")!);
        expect(document.querySelector("dialog[open]")!.textContent).toContain("Playback unknown");
        await closeDetails();
      });
for (const unsaved of [true, false])
  for (const kind of ["recognition", "speech"] as const)
    test(`paging and live-tail windowing preserve the ${kind} unsaved=${unsaved} reader until real source removal`, async (ctx) => {
      const s = await scene(ctx);
      evidence(s);
      const voice = s.ui.connection.conversation.state;
      const trigger = [
        ...s.host.querySelectorAll<HTMLButtonElement>(
          `[data-transcript-qualifiers="${kind === "recognition" ? "recognized" : "generated"}"]`,
        ),
      ].find((q) => q.getAttribute("aria-label")!.includes("unsaved") === unsaved)!;
      const key = trigger.closest<HTMLElement>("[data-arrival-key]")!.dataset.arrivalKey;
      await pointDetails(trigger);
      expect(document.querySelector("dialog[open]")).not.toBeNull();
      flushSync(() =>
        voice.setState((current) => ({
          dialogue: {
            [SESSION]: {
              ...current.dialogue[SESSION]!,
              records: [retained(0, "Earlier mast note. "), ...current.dialogue[SESSION]!.records],
            },
          },
          recognition: [
            ...current.recognition,
            {
              ...fragments("gemini-live", 1)[0]!,
              sequence: 4,
              text: " Keep the sail within reach.",
              unsaved: true,
            },
          ],
          outputs: [
            ...current.outputs.map((o) =>
              o.unsavedGenerated
                ? { ...o, unsavedGenerated: o.unsavedGenerated + " Keep the rigging clear." }
                : o,
            ),
            ...Array.from({ length: 41 }, (_, i) => ({
              conversationId: "tail",
              epoch: 1,
              sessionId: SESSION,
              providerId: "gpt-live",
              outputId: `tail-${i}`,
              generated: `Later report ${i}.`,
              playback: "unknown" as const,
            })),
          ],
        })),
      );
      expect(trigger.isConnected).toBe(true);
      expect(trigger.closest<HTMLElement>("[data-arrival-key]")!.dataset.arrivalKey).toBe(key);
      expect(s.host.querySelectorAll("[data-arrival-key]").length).toBeLessThanOrEqual(9);
      expect(document.querySelector("dialog[open]")).not.toBeNull();
      await closeDetails();
      expect(document.activeElement).toBe(trigger);
      const elsewhere = document.createElement("button");
      elsewhere.textContent = "Continue reading";
      document.body.append(elsewhere);
      ctx.onTestFinished(() => elsewhere.remove());
      elsewhere.focus();
      await expect.poll(() => trigger.isConnected).toBe(false);
      expect(s.host.querySelectorAll("[data-arrival-key]")).toHaveLength(8);
      // Reveal earlier history with the actual existing window control.
      const earlier = [...s.host.querySelectorAll<HTMLElement>('button,[role="button"]')].find(
        (b) => b.textContent?.includes("earlier message"),
      )!;
      await userEvent.click(earlier);
      const restored = [
        ...s.host.querySelectorAll<HTMLButtonElement>(
          `[data-transcript-qualifiers="${kind === "recognition" ? "recognized" : "generated"}"]`,
        ),
      ].find((q) => q.getAttribute("aria-label")!.includes("unsaved") === unsaved)!;
      await pointDetails(restored);
      const anchor = s.host.querySelector("[data-reading-column]");
      flushSync(() =>
        voice.setState((current) =>
          unsaved
            ? kind === "recognition"
              ? { recognition: [] }
              : { outputs: current.outputs.filter((o) => !o.unsavedGenerated) }
            : {
                dialogue: {
                  [SESSION]: {
                    ...current.dialogue[SESSION]!,
                    records: current.dialogue[SESSION]!.records.filter(
                      (r) =>
                        r.evidence.kind !== "voice" ||
                        (kind === "recognition"
                          ? r.evidence.event.kind === "output_transcript"
                          : r.evidence.event.kind !== "output_transcript"),
                    ),
                  },
                },
              },
        ),
      );
      await expect.poll(() => document.querySelector("dialog[open]")).toBeNull();
      expect(document.activeElement).toBe(anchor);
    });
for (const providerId of ["gemini-live", "gpt-live"])
  test(`${providerId} consent discloses durable text without audio or engine receipt`, async (ctx) => {
    const s = await scene(ctx, 320, "light");
    s.ui.stores.provider.setState({
      available: [{ id: "athena", label: "Athena", backendId: "local" }],
      selectedId: "athena",
      loaded: true,
    });
    flushSync(() =>
      s.ui.connection.conversation.state.setState({
        active: true,
        sessionId: SESSION,
        connection: "Connected",
        profile: profile(providerId),
        conversationProfile: profile(providerId),
        durableAvailable: true,
        disclosureOpen: true,
      }),
    );
    // The Start card (#3698) keeps the former sheet's disclosure behind "What's shared".
    const dialog = document.querySelector<HTMLElement>("[data-start-card]")!;
    await userEvent.click(dialog.querySelector<HTMLElement>(".bk-voice-shared")!);
    expect(dialog.textContent).toContain(
      "Recognized speech and generated voice replies are saved as text with this chat.",
    );
    expect(dialog.textContent).toContain("This feature does not save audio.");
    expect(dialog.textContent).toContain(
      "does not replay audio or prove the voice service received this history",
    );
    dialog.scrollTop = 0;
    await page.screenshot({
      element: dialog,
      path: `../../.vitest-attachments/durable-dialogue/consent-top-${providerId}.png`,
    });
    [...dialog.querySelectorAll("li")]
      .find((p) => p.textContent?.startsWith("Recognized speech and generated"))!
      .scrollIntoView({ block: "center" });
    await page.screenshot({
      element: dialog,
      path: `../../.vitest-attachments/durable-dialogue/consent-retention-${providerId}.png`,
    });
  });

const VOYAGE = "odysseus-ithaca";
const voyageNotes = (first: number, count: number) =>
  Array.from({ length: count }, (_, i) =>
    retained(first + i, `Voyage note ${first + i}.`, i % 2 ? "input" : "output"),
  );

async function pagedChat(ctx: TestContext, through: number) {
  const client = localStorage.getItem("brain-ui:notice-client");
  ctx.onTestFinished(() => {
    if (client === null) localStorage.removeItem("brain-ui:notice-client");
    else localStorage.setItem("brain-ui:notice-client", client);
  });
  const s = await scene(ctx);
  const socket = s.network.socket()!;
  s.ui.stores.chat.getState().setActiveSession(VOYAGE);
  socket.deliver({ type: "session_history", sessionId: VOYAGE, messages: [] });
  socket.deliver({
    type: "server_hello",
    protocolRev: 5,
    principalKey: "odysseus",
    capabilities: { sessionDialogue: true },
  });
  const snapshot = {
    type: "dialogue_history",
    ownerId: "odysseus-voice",
    sessionId: VOYAGE,
    generation: 1,
    coverage: "complete" as const,
    through,
  };
  const reads = () => socket.frames("dialogue_read");
  const deliver = (records: DialogueRecord[], before?: number, cursor = "older") =>
    socket.deliver({
      ...snapshot,
      requestId: reads().at(-1)!.requestId,
      records,
      ...(before ? { before, cursor } : {}),
    });
  const earlier = page.getByRole("button", { name: /earlier/i });
  const latest = page.getByRole("button", { name: "Scroll to latest", exact: true });
  return {
    ...s,
    reads,
    deliver,
    earlier,
    latest,
    snapshot,
    conversation: s.ui.connection.conversation,
  };
}

test("one earlier button reveals local rows, then pages saved dialogue in place", async (ctx) => {
  const { host, conversation, reads, deliver, earlier, latest } = await pagedChat(ctx, 152);
  conversation.loadDialogue(VOYAGE);
  deliver(voyageNotes(61, 92), 61);
  await expect.poll(() => host.textContent).toContain("Voyage note 145.");
  const column = host.querySelector<HTMLElement>("[data-reading-column]")!;
  const scroll = column.parentElement!;
  const top = async () => {
    scroll.scrollTop = 0;
    await expect.poll(() => scroll.scrollTop).toBe(0);
  };
  await top();
  expect(earlier.elements()).toHaveLength(1);
  expect(column.textContent).not.toContain("Show latest conversation");
  expect(earlier.element().textContent).toContain("Show 40 earlier messages");
  // The client is already prefetching this cursor. Local reveals leave
  // that request alone, then the same button can use the pending page.
  expect(reads()).toHaveLength(2);
  const actions = page.getByRole("button", { name: "New chat" }).element();
  expect(earlier.element().getBoundingClientRect().top - 8).toBeGreaterThanOrEqual(
    actions.getBoundingClientRect().bottom,
  );
  await userEvent.click(earlier);
  await expect.poll(() => column.textContent).toContain("Voyage note 105.");
  await top();
  await userEvent.click(earlier);
  await expect.poll(() => column.textContent).toContain("Voyage note 65.");
  await top();
  await userEvent.click(earlier);
  await expect.poll(() => column.textContent).toContain("Voyage note 61.");
  expect(reads()).toHaveLength(2);

  await top();
  const first = column.querySelector<HTMLElement>("[data-arrival-key]")!;
  const y = first.getBoundingClientRect().top;
  expect(earlier.element().textContent).toBe("Show earlier messages");
  await userEvent.click(earlier);
  await userEvent.click(earlier);
  expect(reads()).toHaveLength(2);
  expect(reads()[1]).toMatchObject({ sessionId: VOYAGE, cursor: "older", generation: 1 });
  deliver(voyageNotes(1, 60));
  await expect.poll(() => column.textContent).toContain("Voyage note 21.");
  expect(column.textContent).not.toContain("Voyage note 20.");
  expect(first.getBoundingClientRect().top).toBeCloseTo(y, 0);
  await top();
  await userEvent.click(earlier);
  await expect.poll(() => column.textContent).toContain("Voyage note 1.");
  expect(earlier.elements()).toHaveLength(0);
  await userEvent.click(latest);
  await expect
    .poll(() => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight)
    .toBeLessThan(1);
  expect(reads()).toHaveLength(2);
});

test("the earlier button restores a local reveal immediately on revisiting a pending read", async (ctx) => {
  const { host, ui, conversation, deliver, earlier, latest } = await pagedChat(ctx, 152);
  conversation.loadDialogue(VOYAGE);
  deliver(voyageNotes(61, 92), 61);
  await expect.poll(() => host.textContent).toContain("Voyage note 145.");
  const scroll = () => host.querySelector("[data-reading-column]")!.parentElement!;
  for (let n = 0; n < 4; n++) {
    scroll().scrollTop = 0;
    await userEvent.click(earlier);
  }
  flushSync(() => ui.stores.chat.getState().setActiveSession(SESSION));
  flushSync(() => ui.stores.chat.getState().setActiveSession(VOYAGE));
  scroll().scrollTop = 0;
  await expect.poll(() => latest.elements()).toHaveLength(1);
  const first = scroll().querySelector("[data-arrival-key]")!;
  expect(first.textContent).toContain("Voyage note 145.");
  const y = first.getBoundingClientRect().top;
  await userEvent.click(earlier);
  await expect.poll(() => host.textContent).toContain("Voyage note 105.");
  expect(first.getBoundingClientRect().top).toBeCloseTo(y, 0);
  deliver(voyageNotes(1, 60));
  await expect.poll(() => earlier.element().textContent).toContain("104 hidden");
  expect(first.getBoundingClientRect().top).toBeCloseTo(y, 0);
});

test("the earlier button keeps the same words in view as automatic loading continues", async (ctx) => {
  const { host, conversation, reads, deliver, earlier, latest } = await pagedChat(ctx, 600);
  const line = "Sail on.\n";
  const lines = (first: number) =>
    Array.from({ length: 200 }, (_, i) => retained(first + i, line, "output"));
  conversation.loadDialogue(VOYAGE);
  deliver(lines(401), 401);
  await expect.poll(reads).toHaveLength(2);
  const scroll = host.querySelector("[data-reading-column]")!.parentElement!;
  scroll.scrollTop = 0;
  await expect.poll(() => latest.elements()).toHaveLength(1);
  const wordTop = (prefix: number) => {
    const node = host.querySelector("[data-generated-text]")!.firstChild!;
    const range = document.createRange();
    range.setStart(node, prefix * line.length);
    range.setEnd(node, prefix * line.length + 1);
    return range.getBoundingClientRect().top;
  };
  const y = wordTop(0);
  await userEvent.click(earlier);
  expect(reads()).toHaveLength(2);
  deliver(lines(201), 201, "oldest");
  await expect.poll(() => reads()[2]?.cursor).toBe("oldest");
  // The range has fractional coordinates and scrollTop rounds to a pixel.
  expect(Math.abs(wordTop(200) - y)).toBeLessThanOrEqual(0.5);
  deliver(lines(1));
  await expect.poll(() => earlier.elements()).toHaveLength(0);
  expect(Math.abs(wordTop(400) - y)).toBeLessThanOrEqual(0.5);
});

test("a jump to latest waits for automatic paging when live arrivals displace saved speech", async (ctx) => {
  const { host, conversation, reads, deliver, earlier, latest, network, snapshot } =
    await pagedChat(ctx, 2000);
  const notes = (first: number, count = 200) =>
    Array.from({ length: count }, (_, i) =>
      retained(first + i, first + i === 2000 ? "Ithaca is in sight." : "", "output"),
    );
  conversation.loadDialogue(VOYAGE);
  for (let first = 1801; first >= 401; first -= 200) {
    deliver(notes(first), first, String(first));
    await Promise.resolve();
  }
  await expect.poll(() => host.textContent).toContain("Ithaca is in sight.");
  await userEvent.click(earlier);
  deliver(notes(201), 201);
  await expect.poll(() => reads().at(-1)?.cursor).toBe("older");
  const pending = reads().length;
  network.socket()!.deliver({ ...snapshot, through: 2200, records: notes(2001) });
  network.socket()!.deliver({ ...snapshot, through: 2201, records: notes(2201, 1) });
  await expect.poll(() => latest.elements()).toHaveLength(1);
  expect(host.textContent).not.toContain("Ithaca is in sight.");
  await userEvent.click(latest);
  deliver(notes(1));
  await expect.poll(reads).toHaveLength(pending + 1);
  expect(reads().at(-1)!.cursor).toBeUndefined();
  deliver(notes(1801), 1801);
  await expect.poll(() => host.textContent).toContain("Ithaca is in sight.");
});

for (const [through, notice] of [
  [600, false],
  [2200, false],
  [600, true],
] as const)
  test(`the earlier button reveals the first visible rows after an empty automatic page, through=${through}, notice=${notice}`, async (ctx) => {
    const { host, conversation, deliver, earlier, latest, reads, network, snapshot } =
      await pagedChat(ctx, through);
    const empty = (first: number, count: number) =>
      Array.from({ length: count }, (_, i) => retained(first + i, "", "output"));
    conversation.loadDialogue(VOYAGE);
    for (let first = through - 199; first > 401; first -= 200) {
      deliver(empty(first, 200), first, String(first));
      await Promise.resolve();
    }
    const initial: DialogueRecord[] = voyageNotes(401, 40);
    if (notice) {
      // An unmatched range puts a notice before the first spoken row.
      const text = "Sail on.";
      const digest = new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
      ).toHex();
      initial[39] = {
        sequence: 440,
        identity: "text:answer:0",
        evidence: { kind: "backend", turnId: "answer", start: 0, end: text.length, digest, text },
      };
    }
    deliver([...initial, ...empty(441, 160)], 401);
    await expect.poll(() => earlier.element().textContent).toContain("hidden");
    await userEvent.click(earlier);
    await expect.poll(() => host.textContent).toContain("Voyage note 401.");
    if (notice) expect(host.textContent).toContain("Original discussion position unknown.");
    const column = host.querySelector<HTMLElement>("[data-reading-column]")!;
    column.parentElement!.scrollTop = 0;
    await expect.poll(() => latest.elements()).toHaveLength(1);
    const first = column.querySelector<HTMLElement>("[data-arrival-key]")!;
    const y = first.getBoundingClientRect().top;
    await userEvent.click(earlier);
    deliver(empty(201, 200), 201, "oldest");
    await Promise.resolve();
    expect(reads().at(-1)?.cursor).toBe("oldest");
    if (notice) {
      network
        .socket()!
        .deliver({ ...snapshot, through: 601, records: [retained(601, "The crew is ready.")] });
      await expect.poll(() => column.textContent).toContain("The crew is ready.");
    }
    deliver(voyageNotes(1, 200));
    await expect.poll(() => earlier.element().textContent).toContain("hidden");
    expect(earlier.element().textContent).toContain(notice ? "161 hidden" : "160 hidden");
    expect(column.textContent).toContain("Voyage note 161.");
    expect(first.getBoundingClientRect().top).toBeCloseTo(y, 0);
  });

test("the earlier button continues past a full page of positions for an existing reply", async (ctx) => {
  const { host, ui, conversation, earlier, latest, reads, deliver } = await pagedChat(ctx, 2201);
  const chat = ui.stores.chat.getState();
  const part = "Sail on. ";
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(part)),
  ).toHex();
  chat.addUserMessage(VOYAGE, "Read the sailing orders.", "typed", undefined, {
    requestId: "orders",
  });
  chat.startAssistantMessage(VOYAGE, "answer");
  chat.appendText(VOYAGE, part.repeat(199));
  chat.finishAssistantMessage(VOYAGE);
  conversation.loadDialogue(VOYAGE);
  for (let first = 2002; first >= 202; first -= 200)
    deliver(
      Array.from({ length: 200 }, (_, i) =>
        retained(first + i, first + i === 202 ? "Check the sail." : "", "output"),
      ),
      first,
      String(first),
    );
  await expect.poll(() => host.textContent).toContain("Check the sail.");
  const column = host.querySelector<HTMLElement>("[data-reading-column]")!;
  await expect
    .poll(() => column.querySelector(".chat-message-body p")?.textContent)
    .toContain(part);
  await expect.poll(() => column.parentElement!.scrollTop).toBeGreaterThan(0);
  column.parentElement!.scrollTop = 0;
  await expect.poll(() => latest.elements()).toHaveLength(1);
  const prompt = column.querySelector<HTMLElement>("[data-arrival-key]")!;
  expect(prompt.textContent).toContain("Read the sailing orders.");
  const y = prompt.getBoundingClientRect().top;
  await userEvent.click(earlier);
  expect(reads().at(-1)?.cursor).toBe("202");
  deliver(
    [
      {
        sequence: 2,
        identity: "orders",
        evidence: { kind: "request", turnId: "answer", requestId: "orders" },
      },
      ...Array.from({ length: 199 }, (_, i): DialogueRecord => ({
        sequence: i + 3,
        identity: `text:answer:${i * part.length}`,
        evidence: {
          kind: "backend",
          turnId: "answer",
          start: i * part.length,
          end: (i + 1) * part.length,
          digest,
          text: part,
        },
      })),
    ],
    2,
    "oldest",
  );
  await Promise.resolve();
  expect(reads().at(-1)?.cursor).toBe("oldest");
  deliver([retained(1, "The crew is ready.")]);
  await expect.poll(() => column.textContent).toContain("The crew is ready.");
  expect(prompt.getBoundingClientRect().top).toBeCloseTo(y, 0);
  expect(earlier.elements()).toHaveLength(0);
  expect(latest.elements()).toHaveLength(1);
});

test("earlier dialogue is reachable when the saved page has no visible text", async (ctx) => {
  const { host, conversation, deliver, earlier, reads } = await pagedChat(ctx, 201);
  conversation.loadDialogue(VOYAGE);
  deliver(
    Array.from({ length: 200 }, (_, i) => retained(i + 2, "")),
    2,
  );
  await expect.poll(() => earlier.elements()).toHaveLength(1);
  await userEvent.click(earlier);
  expect(reads()[1]?.cursor).toBe("older");
  deliver([retained(1, "The crew is ready.")]);
  await expect.poll(() => host.textContent).toContain("The crew is ready.");
  expect(earlier.elements()).toHaveLength(0);
});

for (const failed of [false, true])
  test(`the first row stays in place when a live message arrives during paging, failed=${failed}`, async (ctx) => {
    const { host, network, conversation, snapshot, deliver, earlier, latest, reads } =
      await pagedChat(ctx, 80);
    conversation.loadDialogue(VOYAGE);
    deliver(voyageNotes(41, 40), 41);
    await expect.poll(() => earlier.element().textContent).toContain("32 hidden");
    await userEvent.click(earlier);
    await expect.poll(() => host.textContent).toContain("Voyage note 41.");
    const column = host.querySelector<HTMLElement>("[data-reading-column]")!;
    column.parentElement!.scrollTop = 0;
    await expect.poll(() => latest.elements()).toHaveLength(1);
    const first = column.querySelector<HTMLElement>("[data-arrival-key]")!;
    const y = first.getBoundingClientRect().top;
    await userEvent.click(earlier);
    network.socket()!.deliver({ ...snapshot, through: 81, records: voyageNotes(81, 1) });
    await expect.poll(() => column.textContent).toContain("Voyage note 81.");
    expect(column.textContent).toContain("Voyage note 41.");
    expect(first.getBoundingClientRect().top).toBeCloseTo(y, 0);
    if (failed) {
      network.socket()!.deliver({
        type: "error",
        code: "DIALOGUE_UNAVAILABLE",
        sessionId: VOYAGE,
        requestId: reads()[1]!.requestId,
        message: "History unavailable.",
      });
      await expect.poll(() => host.textContent).toContain("Conversation history unavailable.");
    } else {
      deliver(voyageNotes(1, 40));
      await expect.poll(() => column.textContent).toContain("Voyage note 1.");
    }
    expect(column.textContent).toContain("Voyage note 41.");
    expect(first.getBoundingClientRect().top).toBeCloseTo(y, 0);
  });

test("scrolling to the bottom follows live arrivals while a saved dialogue page is pending", async (ctx) => {
  const { host, network, conversation, snapshot, deliver, earlier, latest, reads } =
    await pagedChat(ctx, 80);
  conversation.loadDialogue(VOYAGE);
  deliver(voyageNotes(41, 40), 41);
  await expect.poll(() => earlier.element().textContent).toContain("32 hidden");
  await userEvent.click(earlier);
  await expect.poll(() => host.textContent).toContain("Voyage note 41.");
  const scroll = host.querySelector("[data-reading-column]")!.parentElement!;
  const gap = () => scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
  scroll.scrollTop = 0;
  await expect.poll(() => latest.elements()).toHaveLength(1);
  await userEvent.click(earlier);
  expect(reads()[1]?.cursor).toBe("older");
  scroll.scrollTop = scroll.scrollHeight;
  await expect.poll(() => latest.elements()).toHaveLength(0);
  const height = scroll.scrollHeight;
  network.socket()!.deliver({ ...snapshot, through: 84, records: voyageNotes(81, 4) });
  await expect.poll(() => host.textContent).toContain("Voyage note 84.");
  expect(scroll.scrollHeight).toBeGreaterThan(height + 20);
  await expect.poll(gap).toBeLessThan(1);
  deliver(voyageNotes(1, 40));
  await expect.poll(() => host.textContent).toContain("Voyage note 1.");
  await expect.poll(gap).toBeLessThan(1);
  expect(reads()).toHaveLength(2);
});

test("a failed older read leaves local reveals and retries available", async (ctx) => {
  const { host, ui, network, conversation, deliver, earlier, latest, reads } = await pagedChat(
    ctx,
    9,
  );
  conversation.loadDialogue(VOYAGE);
  deliver(voyageNotes(2, 8), 2);
  await expect.poll(() => host.textContent).toContain("Voyage note 2.");
  host.querySelector("[data-reading-column]")!.parentElement!.scrollTop = 0;
  await expect.poll(() => latest.elements()).toHaveLength(1);
  await userEvent.click(earlier);
  network.socket()!.deliver({
    type: "error",
    code: "DIALOGUE_UNAVAILABLE",
    sessionId: VOYAGE,
    requestId: reads()[1]!.requestId,
    message: "History unavailable.",
  });
  await expect.poll(() => host.textContent).toContain("Conversation history unavailable.");
  ui.stores.chat.getState().addUserMessage(VOYAGE, "Check the sail before leaving.", "typed");
  await expect.poll(() => earlier.element().textContent).toContain("1 hidden");
  await userEvent.click(earlier);
  await expect.poll(() => host.textContent).toContain("Check the sail before leaving.");
  expect(reads()).toHaveLength(2);
  await userEvent.click(earlier);
  expect(reads()[2]?.cursor).toBe("older");
  deliver([retained(1, "The crew is ready.")]);
  await expect.poll(() => host.textContent).toContain("The crew is ready.");
});

for (const jump of [false, true])
  test(`a failed older read without a request ID leaves navigation available, latest=${jump}`, async (ctx) => {
    const { host, network, conversation, deliver, earlier, latest, reads, snapshot } =
      await pagedChat(ctx, 2400);
    const empty = (first: number, count: number) =>
      Array.from({ length: count }, (_, i) => retained(first + i, "", "output"));
    conversation.loadDialogue(VOYAGE);
    for (let first = 2201; first >= 401; first -= 200)
      deliver([retained(first, "Sail on. ", "output"), ...empty(first + 1, 199)], first);
    await expect.poll(() => host.textContent).toContain("Sail on.");
    await userEvent.click(earlier);
    deliver(empty(201, 200), 201, "oldest");
    expect(reads().at(-1)?.cursor).toBe("oldest");
    await expect.poll(() => latest.elements()).toHaveLength(1);
    const count = reads().length;
    network.socket()!.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many frames." });
    await userEvent.click(jump ? latest : earlier);
    expect(reads()).toHaveLength(count + 1);
    expect(reads().at(-1)?.cursor).toBe(jump ? undefined : "oldest");
    const text = jump ? "Ithaca is in sight." : "The crew is ready.";
    deliver([retained(jump ? snapshot.through : 1, text)]);
    await expect.poll(() => host.textContent).toContain(text);
  });

test("a failed older read can retry while the unsaved buffer warning stays visible", async (ctx) => {
  const { host, network, conversation, deliver, earlier, reads } = await pagedChat(ctx, 2);
  const current = profile();
  const format = { encoding: "pcm16", channels: 1, sampleRate: 24000 } as const;
  const frame = {
    type: "conversation_event",
    conversationId: current.conversationId,
    epoch: current.epoch,
  } as const;
  conversation.state.setState({
    active: true,
    profile: current,
    sessionId: VOYAGE,
    recognition: fragments("gpt-live", CONVERSATION_LIMITS.maxPendingDialogueObservations).map(
      (f) => ({ ...f, unsaved: true as const }),
    ),
  });
  conversation.receive({ ...frame, event: { kind: "ready", input: format, output: format } });
  conversation.receive({
    ...frame,
    retention: "unsaved",
    event: {
      kind: "unassigned_input_fragment",
      sequence: 999,
      text: " sail",
      timing: { kind: "unavailable" },
    },
  });
  conversation.loadDialogue(VOYAGE);
  deliver([retained(2, "Sail on.", "output")], 2);
  await expect.poll(() => host.textContent).toContain("temporary buffer");
  await userEvent.click(earlier);
  network.socket()!.deliver({
    type: "error",
    code: "DIALOGUE_UNAVAILABLE",
    sessionId: VOYAGE,
    requestId: reads()[1]!.requestId,
    message: "History unavailable.",
  });
  expect(host.textContent).toContain("temporary buffer");
  await userEvent.click(earlier);
  expect(reads()).toHaveLength(3);
  expect(reads()[2]?.cursor).toBe("older");
});

for (const [mixed, kind] of [
  [false, "output"],
  [true, "output"],
  [false, "input"],
] as const)
  test(`scrolling during an older read preserves the new reading position in a reply, mixed=${mixed}, kind=${kind}`, async (ctx) => {
    const { ui, host, conversation, deliver, earlier, latest } = await pagedChat(ctx, 2);
    if (mixed)
      ui.stores.chat.getState().addUserMessage(VOYAGE, "Check the sail before leaving.", "typed");
    conversation.loadDialogue(VOYAGE);
    const opening = mixed ? "" : "Sail on. ".repeat(4);
    deliver([retained(2, opening + "Sail on.\n".repeat(150), kind)], 2);
    await expect.poll(() => host.textContent).toContain("Sail on.");
    const scroll = host.querySelector("[data-reading-column]")!.parentElement!;
    scroll.scrollTop = 0;
    await expect.poll(() => latest.elements()).toHaveLength(1);
    await userEvent.click(earlier);
    const scrolled = new Promise<void>((resolve) =>
      scroll.addEventListener("scroll", () => resolve(), { once: true }),
    );
    scroll.scrollTop = 500;
    await scrolled;
    expect(scroll.scrollTop).toBe(500);
    const prefix = "The crew raised the sail. ".repeat(mixed ? 60 : 59);
    const position = (prepended: boolean) => {
      const text = host.querySelector("[data-generated-text], [data-recognized-text]")!.lastChild!;
      const offset = (prepended && kind === "output" ? prefix.length : 0) + 180;
      const range = document.createRange();
      range.setStart(text, offset);
      range.setEnd(text, offset + 1);
      return range.getBoundingClientRect().top;
    };
    const y = position(false);
    deliver([retained(1, prefix, kind)]);
    await expect.poll(() => host.textContent).toContain("The crew raised the sail.");
    expect(position(true)).toBeCloseTo(y, 0);
  });

for (const kind of ["input", "output"] as const)
  test(`scrolling during an older read follows the visible ${kind} fragment across a typed reply`, async (ctx) => {
    const { host, ui, conversation, deliver, earlier, latest } = await pagedChat(ctx, 5);
    const chat = ui.stores.chat.getState();
    const part = "Check the sail.\n\n".repeat(12);
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(part)),
    ).toHex();
    const backend = (sequence: number, start: number): DialogueRecord => ({
      sequence,
      identity: `text:answer:${start}`,
      evidence: {
        kind: "backend",
        turnId: "answer",
        start,
        end: start + part.length,
        text: part,
        digest,
      },
    });
    chat.addUserMessage(VOYAGE, "Read the sailing orders.", "typed", undefined, {
      requestId: "orders",
    });
    chat.startAssistantMessage(VOYAGE, "answer");
    chat.appendText(VOYAGE, part + part);
    chat.finishAssistantMessage(VOYAGE);
    conversation.loadDialogue(VOYAGE);
    deliver(
      [
        retained(3, "Raise the sail.\n".repeat(10), kind),
        backend(4, part.length),
        retained(5, "Sail on.\n".repeat(90), kind),
      ],
      3,
    );
    const words = () => host.querySelectorAll("[data-generated-text], [data-recognized-text]");
    await expect.poll(() => words().length).toBe(1);
    await expect.poll(() => host.querySelectorAll(".chat-message-body p").length).toBe(24);
    const scroll = host.querySelector("[data-reading-column]")!.parentElement!;
    scroll.scrollTop = 0;
    await expect.poll(() => latest.elements()).toHaveLength(1);
    await userEvent.click(earlier);
    const line = () => {
      const text = [...words()].at(-1)!.lastChild!;
      const range = document.createRange();
      const at = text.textContent!.indexOf("Sail on.") + 180;
      range.setStart(text, at);
      range.setEnd(text, at + 1);
      return range.getBoundingClientRect().top;
    };
    const scrolled = new Promise<void>((resolve) =>
      scroll.addEventListener("scroll", () => resolve(), { once: true }),
    );
    scroll.scrollTop += line() - scroll.getBoundingClientRect().top + 2;
    await scrolled;
    const y = line();
    expect(y).toBeCloseTo(scroll.getBoundingClientRect().top - 2, 0);
    deliver([
      {
        sequence: 1,
        identity: "orders",
        evidence: { kind: "request", turnId: "answer", requestId: "orders" },
      },
      backend(2, 0),
    ]);
    await expect.poll(() => words().length).toBe(2);
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    expect(line()).toBeCloseTo(y, 0);
  });

for (const [change, readProgress, motion = false] of [
  ["progress", false],
  ["interleaved speech", false],
  ["interleaved speech", false, true],
  ["trailing padding", false],
  ["padding before speech", false],
  ["rejoined after eviction", false],
  ["rejoined after revisit", false],
  ["moved before speech", false],
  ["progress", true],
  ["rejoined after eviction", true],
] as const)
  test(`paging preserves the typed answer or its progress when its rows change: ${change}, readProgress=${readProgress}, motion=${motion}`, async (ctx) => {
    if (motion) {
      const previous = matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "reduce"
        : "no-preference";
      ctx.onTestFinished(() => commands.dictationMotion(previous));
      await commands.dictationMotion("no-preference");
      await expect.poll(() => matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(false);
    }
    const beforeSpeech = change === "padding before speech";
    const padding = change === "trailing padding" || beforeSpeech;
    const revisit = change === "rejoined after revisit";
    const rejoin = change === "rejoined after eviction" || revisit || beforeSpeech;
    const moved = change === "moved before speech";
    const through = moved || revisit ? 2200 : rejoin ? 2001 : 60;
    const last = revisit ? through - 7 : moved || rejoin ? through : 20;
    const { host, ui, conversation, deliver, earlier, latest, snapshot } = await pagedChat(
      ctx,
      through,
    );
    const chat = ui.stores.chat.getState();
    const orders = Array.from(
      { length: 90 },
      (_, i) => `Sail on ${String(i).padStart(2, "0")}.\n\n`,
    );
    const text = orders.join("");
    const backend = async (
      sequence: number,
      start: number,
      end: number,
    ): Promise<DialogueRecord> => {
      const part = text.slice(start, end);
      const digest = new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(part)),
      ).toHex();
      return {
        sequence,
        identity: `text:answer:${start}`,
        evidence: { kind: "backend", turnId: "answer", start, end, digest, text: part },
      };
    };
    const split = orders.slice(0, 18).join("").length;
    const ranges =
      change === "interleaved speech" || padding || rejoin
        ? [
            await backend(last - 2, 0, split),
            retained(last - 1, "Check the sail.\n".repeat(24)),
            await backend(last, split, text.length),
          ]
        : [
            ...(readProgress ? [retained(last - 1, "Check the sail.\n".repeat(90))] : []),
            await backend(last, 0, text.length),
          ];
    const request: DialogueRecord = {
      sequence: last - ranges.length,
      identity: "orders",
      evidence: { kind: "request", turnId: "answer", requestId: "orders" },
    };
    chat.addUserMessage(VOYAGE, "Read the sailing orders.", "typed", undefined, {
      requestId: "orders",
    });
    chat.startAssistantMessage(VOYAGE, "answer");
    if (readProgress) chat.appendThinking(VOYAGE, "Consider the ship.");
    chat.appendText(VOYAGE, text);
    chat.finishAssistantMessage(VOYAGE);
    if (rejoin || moved) {
      // Evict the last range, or the whole request and answer. In the
      // latter case the native answer moves ahead of the restored speech.
      const before = through - 1999;
      const records = [
        ...Array.from({ length: request.sequence - before }, (_, i) =>
          retained(i + before, moved && !i ? "Raise the sail." : ""),
        ),
        request,
        ...ranges,
        ...voyageNotes(last + 1, through - last),
      ];
      flushSync(() =>
        conversation.state.setState({
          dialogue: { [VOYAGE]: { ...snapshot, before, cursor: "older", records } },
          dialogueRestoredThrough: { [VOYAGE]: snapshot.through },
        }),
      );
    } else {
      conversation.loadDialogue(VOYAGE);
      deliver(voyageNotes(21, 40), 21);
      await expect.poll(() => host.textContent).toContain("Voyage note 53.");
    }
    let column = host.querySelector<HTMLElement>("[data-reading-column]")!;
    let scroll = column.parentElement!;
    const finishedEntering = () =>
      expect
        .poll(() =>
          [...column.querySelectorAll("[data-arrival-key] > div")].every(
            (bubble) =>
              getComputedStyle(bubble).opacity === "1" &&
              getComputedStyle(bubble).transform === "none",
          ),
        )
        .toBe(true);
    scroll.scrollTop = 0;
    await expect.poll(() => latest.elements()).toHaveLength(1);
    if ((!rejoin && !moved) || revisit) await userEvent.click(earlier);
    await expect.poll(() => column.querySelectorAll(".chat-message-body p").length).toBe(90);
    if (motion) await finishedEntering();
    scroll.scrollTop = 0;
    await userEvent.click(earlier);
    const paragraphs = () => [...column.querySelectorAll(".chat-message-body p")];
    const layout = () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    if (revisit) {
      // Only the final answer segment and the seven newer notes are mounted.
      flushSync(() => ui.stores.chat.getState().setActiveSession(SESSION));
      flushSync(() => ui.stores.chat.getState().setActiveSession(VOYAGE));
      column = host.querySelector<HTMLElement>("[data-reading-column]")!;
      scroll = column.parentElement!;
      await expect.poll(() => paragraphs().length).toBe(72);
      await layout();
      scroll.scrollTop = scroll.scrollHeight;
      await expect.poll(() => latest.elements()).toHaveLength(0);
    }
    const scrolled = new Promise<void>((resolve) =>
      scroll.addEventListener("scroll", () => resolve(), { once: true }),
    );
    const progressTop = () =>
      column
        .querySelector('[data-transcript-anchor="1"]')!
        .closest("[data-arrival-key]")!
        .getBoundingClientRect().top;
    const nextNoteTop = () =>
      [...column.querySelectorAll("[data-arrival-key]")]
        .find((row) =>
          row.textContent?.includes(beforeSpeech ? "Check the sail." : "Voyage note 21."),
        )!
        .getBoundingClientRect().top;
    scroll.scrollTop = padding
      ? nextNoteTop() - scroll.getBoundingClientRect().top - 4
      : readProgress
        ? progressTop() - scroll.getBoundingClientRect().top + 1
        : revisit
          ? 700
          : rejoin
            ? 1950
            : moved
              ? 1300
              : 1000;
    await scrolled;
    if (revisit) {
      await expect.poll(() => latest.elements()).toHaveLength(1);
      await layout();
      scroll.scrollTop = 700;
      await layout();
    }
    const index = paragraphs().findIndex(
      (p) => p.getBoundingClientRect().bottom > scroll.getBoundingClientRect().top,
    );
    const reading = paragraphs()[index]?.textContent;
    if (padding) expect(nextNoteTop()).toBeCloseTo(scroll.getBoundingClientRect().top + 4, 0);
    else if (readProgress)
      expect(progressTop()).toBeCloseTo(scroll.getBoundingClientRect().top - 1, 0);
    else expect(orders.findIndex((order) => order.trim() === reading)).toBeGreaterThan(18);
    const readingTop = padding
      ? nextNoteTop
      : readProgress
        ? progressTop
        : () =>
            paragraphs()
              .find((p) => p.textContent === reading)!
              .getBoundingClientRect().top;
    const y = readingTop();
    deliver(
      moved || revisit
        ? voyageNotes(1, 200)
        : rejoin
          ? voyageNotes(1, 1)
          : [...voyageNotes(1, request.sequence - 1), request, ...ranges],
    );
    if (revisit) await expect.poll(() => paragraphs().length).toBe(90);
    else
      await expect
        .poll(() => column.textContent)
        .toContain(moved ? "Voyage note 161." : "Voyage note 1.");
    // Let Chromium lay out offscreen prose after replacing the original row.
    await layout();
    expect(paragraphs()).toHaveLength(90);
    expect(readingTop()).toBeCloseTo(y, 0);
    if (motion) {
      await finishedEntering();
      expect(readingTop()).toBeCloseTo(y, 0);
    }
  });

test("paging into the same spoken reply keeps its previously visible text in place", async (ctx) => {
  const { host, conversation, deliver, earlier, latest } = await pagedChat(ctx, 3);
  conversation.loadDialogue(VOYAGE);
  deliver(
    [retained(2, "Ithaca is in sight.", "output"), retained(3, "Lower the sail. ".repeat(80))],
    2,
  );
  await expect.poll(() => host.textContent).toContain("Ithaca is in sight.");
  host.querySelector("[data-reading-column]")!.parentElement!.scrollTop = 0;
  await expect.poll(() => latest.elements()).toHaveLength(1);
  const reply = host.querySelector<HTMLElement>("[data-conversation-output]")!;
  const bottom = reply.getBoundingClientRect().bottom;
  await userEvent.click(earlier);
  deliver([retained(1, "The crew raised the sail. ".repeat(60), "output")]);
  await expect.poll(() => reply.textContent).toContain("The crew raised the sail.");
  expect(reply.getBoundingClientRect().bottom).toBeCloseTo(bottom, 0);
});

test("paging saved speech keeps a typed message that precedes the whole discussion", async (ctx) => {
  const { ui, conversation, host, earlier, latest, deliver } = await pagedChat(ctx, 43);
  ui.stores.chat.getState().addUserMessage(VOYAGE, "Check the sail before leaving.", "typed");
  conversation.loadDialogue(VOYAGE);
  deliver([retained(43, "Ready to sail.", "output")], 43);
  await expect.poll(() => host.textContent).toContain("Ready to sail.");
  const typed = host.querySelector<HTMLElement>("[data-transcript-anchor]")!;
  expect(typed.textContent).toContain("Check the sail before leaving.");
  await userEvent.click(earlier);
  deliver(voyageNotes(1, 42));
  await expect.poll(() => host.textContent).toContain("Voyage note 42.");
  expect(typed.isConnected).toBe(true);
  expect(host.textContent).toContain("Voyage note 1.");
  expect(host.querySelector("[data-reading-column]")!.parentElement!.scrollTop).toBe(0);
  expect(latest.elements()).toHaveLength(1);
});

async function fullDialogueCache(ctx: TestContext, fragment: string) {
  const s = await pagedChat(ctx, 2001);
  // One grouped reply can fill the cache without filling the screen.
  const records = Array.from({ length: 2000 }, (_, i) =>
    retained(i + 2, i === 1999 ? "Ithaca is in sight." : fragment, "output"),
  );
  flushSync(() =>
    s.conversation.state.setState({
      dialogue: { [VOYAGE]: { ...s.snapshot, before: 2, cursor: "older", records } },
      dialogueRestoredThrough: { [VOYAGE]: s.snapshot.through },
    }),
  );
  const scroll = s.host.querySelector("[data-reading-column]")!.parentElement!;
  const evict = () => s.deliver([retained(1, "The sail is set.", "output")]);
  const restore = () => s.deliver(records.slice(-200), 1802, "recent");
  return { ...s, scroll, evict, restore };
}

for (const kind of ["input", "output"] as const)
  test(`paging a grouped ${kind} preserves the opening words when its end is evicted`, async (ctx) => {
    const { host, earlier, latest, conversation, deliver, snapshot, network } = await pagedChat(
      ctx,
      2200,
    );
    // Load the tail first so the group's original DOM key will be evicted.
    conversation.loadDialogue(VOYAGE);
    const notes = (start: number, count: number) =>
      Array.from({ length: count }, (_, i) => retained(start + i, "Sail on. ", kind));
    const tail = notes(2001, 200);
    deliver(tail, 2001);
    await expect.poll(() => host.textContent).toContain("Sail on.");
    for (let first = 1801; first >= 201; first -= 200) {
      deliver(notes(first, 200), first);
      await Promise.resolve();
    }
    const scroll = host.querySelector("[data-reading-column]")!.parentElement!;
    scroll.scrollTop = 0;
    await expect.poll(() => latest.elements()).toHaveLength(1);
    const wordTop = (offset: number) => {
      const text = host.querySelector("[data-generated-text], [data-recognized-text]")!;
      const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode()!;
      while (offset >= node.textContent!.length) {
        offset -= node.textContent!.length;
        node = walker.nextNode()!;
      }
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      return range.getBoundingClientRect().top;
    };
    const y = wordTop(0);
    await userEvent.click(earlier);
    network.socket()!.deliver({ ...snapshot, through: 2201, records: notes(2201, 1) });
    expect(conversation.state.getState().dialogue[VOYAGE]?.records[0]?.sequence).toBe(201);
    deliver(notes(1, 200));
    await expect.poll(() => earlier.elements()).toHaveLength(0);
    expect(wordTop("Sail on. ".length * 200)).toBeCloseTo(y, 0);
  });

for (const refresh of ["pending", "failed", "overlap"])
  test(`the earlier button recovers the prefix evicted by live speech, refresh=${refresh}`, async (ctx) => {
    const failed = refresh === "failed";
    const overlap = refresh === "overlap";
    const through = overlap ? 2200 : failed ? 2000 : 2001;
    const { host, conversation, earlier, latest, reads, deliver, snapshot, network } =
      await pagedChat(ctx, through);
    const notes = (first: number, count = 200) =>
      Array.from({ length: count }, (_, i) =>
        retained(
          first + i,
          (overlap ? first + i <= 2 || first + i === 202 : first + i <= 3)
            ? `Voyage note ${first + i}. `
            : first + i === through + 1
              ? "Ithaca is in sight."
              : "",
          "output",
        ),
      );
    conversation.loadDialogue(VOYAGE);
    for (let first = through - 199; first >= through - 1999; first -= 200) {
      deliver(notes(first), first > 1 ? first : undefined, `old-${first}`);
      await Promise.resolve();
    }
    const socket = network.socket()!;
    const live = { ...snapshot, through: through + 1 };
    socket.deliver({ ...live, records: notes(through + 1, 1) });
    await expect.poll(reads).toHaveLength(11);
    expect(reads().at(-1)?.cursor).toBeUndefined();
    if (failed) {
      socket.deliver({
        type: "error",
        code: "DIALOGUE_UNAVAILABLE",
        sessionId: VOYAGE,
        requestId: reads().at(-1)!.requestId,
        message: "History unavailable.",
      });
      await expect.poll(() => host.textContent).toContain("Conversation history unavailable.");
    }
    expect(earlier.elements()).toHaveLength(1);
    await userEvent.click(earlier);
    expect(reads()).toHaveLength(failed ? 12 : 11);
    expect(reads().at(-1)?.cursor).toBeUndefined();
    // A byte-limited first page shifts the boundary: the last recovery
    // page contains note 202 again, but no new words until the next page.
    const firstPage = through - (overlap ? 197 : 198);
    const lastPage = overlap ? 3 : through - 1998;
    for (let first = firstPage; first >= lastPage; first -= 200) {
      socket.deliver({
        ...live,
        requestId: reads().at(-1)!.requestId,
        records: notes(first, overlap && first === firstPage ? 199 : 200),
        before: first,
        cursor: `fresh-${first}`,
      });
      await Promise.resolve();
      expect(reads().at(-1)?.cursor).toBe(`fresh-${first}`);
      expect(conversation.state.getState().dialogue[VOYAGE]!.records).toHaveLength(2000);
    }
    socket.deliver({
      ...live,
      requestId: reads().at(-1)!.requestId,
      records: notes(1, lastPage - 1),
    });
    await expect
      .poll(() => host.textContent)
      .toContain(
        overlap
          ? "Voyage note 1. Voyage note 2. Voyage note 202."
          : "Voyage note 1. Voyage note 2. Voyage note 3.",
      );
    expect(conversation.state.getState().dialogue[VOYAGE]!.records).toHaveLength(2000);
    expect(earlier.elements()).toHaveLength(0);
    expect(latest.elements()).toHaveLength(1);
  });

test("the earlier button keeps a click made while a resumed chat refreshes its snapshot", async (ctx) => {
  const { host, conversation, earlier, latest, reads, restore, evict, network, snapshot } =
    await fullDialogueCache(ctx, "");
  conversation.loadDialogue(VOYAGE);
  expect(reads()).toHaveLength(1);
  expect(reads()[0]!.cursor).toBeUndefined();
  await userEvent.click(earlier);
  expect(reads()).toHaveLength(1);
  network
    .socket()!
    .deliver({ ...snapshot, through: 2002, records: [retained(2002, "Ready to land.")] });
  expect(conversation.state.getState().dialogue[VOYAGE]!.records[0]!.sequence).toBe(2);
  restore();
  await expect.poll(reads).toHaveLength(2);
  expect(reads()[1]!.cursor).toBe("older");
  evict();
  await expect.poll(() => host.textContent).toContain("The sail is set.");
  expect(conversation.state.getState().dialogue[VOYAGE]!.records[1]!.sequence).toBe(2);
  expect(host.textContent).toContain("Ready to land.");
  expect(earlier.elements()).toHaveLength(0);
  expect(latest.elements()).toHaveLength(1);
});

for (const gap of [true, false])
  test(`an earlier click during refresh continues automatic paging and keeps gaps recoverable, gap=${gap}`, async (ctx) => {
    const { host, conversation, earlier, latest, reads, deliver, snapshot, network } =
      await pagedChat(ctx, 600);
    const notes = (first: number) =>
      Array.from({ length: 200 }, (_, i) =>
        retained(first + i, i ? "" : `Voyage note ${first}. `, "output"),
      );
    conversation.loadDialogue(VOYAGE);
    deliver(notes(401), 401);
    await expect.poll(reads).toHaveLength(2);
    const socket = network.socket()!;
    socket.deliver({
      type: "error",
      code: "DIALOGUE_UNAVAILABLE",
      sessionId: VOYAGE,
      requestId: reads()[1]!.requestId,
      message: "History unavailable.",
    });
    await expect.poll(() => host.textContent).toContain("Conversation history unavailable.");
    conversation.loadDialogue(VOYAGE);
    await userEvent.click(earlier);
    // Live record 601 either bridges the snapshots or leaves missing speech.
    socket.deliver({
      ...snapshot,
      through: 601,
      records: [retained(601, "Check the sail. ", "output")],
    });
    const recent = gap ? 701 : 602;
    socket.deliver({
      ...snapshot,
      through: recent + 199,
      records: notes(recent),
      requestId: reads()[2]!.requestId,
      before: recent,
      cursor: "recent",
    });
    expect(reads()[3]?.cursor).toBe("older");
    deliver(notes(201), 201, "oldest");
    await Promise.resolve();
    expect(reads()[4]?.cursor).toBe("oldest");
    deliver(notes(1));
    await expect.poll(() => host.textContent).toContain("Voyage note 1.");
    expect(host.textContent).toContain("Check the sail.");
    expect(host.textContent).toContain(`Voyage note ${recent}.`);
    expect(earlier.elements()).toHaveLength(0);
    expect(latest.elements()).toHaveLength(gap ? 1 : 0);
    if (gap) {
      await userEvent.click(latest);
      expect(reads()).toHaveLength(6);
      expect(reads()[5]?.cursor).toBeUndefined();
    }
  });

test("an earlier click during refresh keeps missed speech before a newer live arrival", async (ctx) => {
  const { host, conversation, earlier, reads, deliver, snapshot, network } = await pagedChat(
    ctx,
    2,
  );
  conversation.state.setState({
    dialogue: { [VOYAGE]: { ...snapshot, before: 2, cursor: "older", records: voyageNotes(2, 1) } },
    dialogueRestoredThrough: { [VOYAGE]: 2 },
  });
  await expect.poll(() => earlier.elements()).toHaveLength(1);
  conversation.loadDialogue(VOYAGE);
  await userEvent.click(earlier);
  const socket = network.socket()!;
  socket.deliver({ ...snapshot, through: 4, records: voyageNotes(4, 1) });
  const missed = retained(3, "Voyage note 3.");
  socket.deliver({
    ...snapshot,
    through: 3,
    records: [
      ...voyageNotes(2, 1),
      {
        ...missed,
        evidence: {
          ...missed.evidence,
          event: {
            kind: "input_fragment",
            utteranceId: "voyage-note",
            sequence: 3,
            text: "Voyage note 3.",
            finalization: "interim",
            certainty: "known",
            confidence: 0.9,
            origin: "user",
          },
        },
      } satisfies DialogueRecord,
    ],
    requestId: reads()[0]!.requestId,
    before: 2,
    cursor: "recent",
  });
  expect(reads()[1]?.cursor).toBe("older");
  expect(conversation.state.getState().dialogueRestoredThrough[VOYAGE]).toBe(3);
  deliver(voyageNotes(1, 1));
  await expect.poll(() => host.textContent).toContain("Voyage note 1.");
  expect(host.textContent).toContain("Voyage note 3.");
  expect(host.textContent).toContain("Voyage note 4.");
  expect(host.querySelector("[data-conversation-recognition] [aria-busy=true]")).toBeNull();
  expect(conversation.state.getState().dialogueRestoredThrough[VOYAGE]).toBe(3);
});

test("an earlier click during voice-only restoration finishes the resume exactly once", async (ctx) => {
  const { ui, network, host, earlier, reads, snapshot } = await fullDialogueCache(ctx, "");
  const chat = ui.stores.chat;
  chat.getState().setHistoryOwner(VOYAGE, snapshot.ownerId);
  chat.setState({ buffers: {} });
  await expect.poll(reads).toHaveLength(1);
  expect(reads()[0]?.ownerId).toBe(snapshot.ownerId);
  const loads = chat.getState().historyLoads[VOYAGE] ?? 0;
  await userEvent.click(earlier);
  const reply = (records: DialogueRecord[]) =>
    network.socket()!.deliver({
      ...snapshot,
      sessionId: undefined,
      records,
      requestId: reads().at(-1)!.requestId,
    });
  reply([retained(2001, "Ithaca is in sight.", "output")]);
  expect(reads()[1]?.cursor).toBe("older");
  reply([retained(1, "The sail is set.", "output")]);
  await expect.poll(() => host.textContent).toContain("The sail is set.");
  expect(reads()).toHaveLength(2);
  expect(chat.getState().historyLoads[VOYAGE]).toBe(loads + 1);
});

for (const mixed of [false, true])
  test(`a jump to latest refreshes history after paging across a reconnect, mixed=${mixed}`, async (ctx) => {
    const { host, ui, network, conversation, earlier, latest, snapshot } = await pagedChat(
      ctx,
      201,
    );
    if (mixed)
      ui.stores.chat.getState().addUserMessage(VOYAGE, "Read the sailing orders.", "typed");
    else ui.stores.chat.getState().setHistoryOwner(VOYAGE, snapshot.ownerId);
    const speech = mixed ? snapshot : { ...snapshot, sessionId: undefined };
    const reply = (records: DialogueRecord[], through: number, before?: number) => {
      const socket = network.socket()!;
      socket.deliver({
        ...speech,
        through,
        records,
        requestId: socket.frames("dialogue_read").at(-1)?.requestId,
        ...(before ? { before, cursor: "older" } : {}),
      });
    };
    conversation.loadDialogue(VOYAGE);
    reply(
      [
        retained(2, "Sail on. ".repeat(150), "output"),
        ...Array.from({ length: 199 }, (_, i) => retained(i + 3, "", "output")),
      ],
      201,
      2,
    );
    await expect.poll(() => host.textContent).toContain("Sail on.");
    network.drop();
    network.recover();
    ui.connection.reconnectNow();
    await expect.poll(() => ui.stores.connection.getState().wsStatus).toBe("connected");
    const socket = network.socket()!;
    socket.deliver({
      type: "server_hello",
      protocolRev: 5,
      principalKey: "odysseus",
      capabilities: { sessionDialogue: true },
    });
    host.querySelector("[data-reading-column]")!.parentElement!.scrollTop = 0;
    await expect.poll(() => latest.elements()).toHaveLength(1);
    await userEvent.click(earlier);
    expect(socket.frames("dialogue_read").at(-1)?.cursor).toBe("older");
    if (mixed) {
      expect(socket.frames("session_resume")).toContainEqual({
        type: "session_resume",
        sessionId: VOYAGE,
      });
      socket.deliver({ type: "session_info", sessionId: VOYAGE, isNew: false });
    }
    reply([retained(1, "Raise the sail. ", "output")], 201);
    await expect.poll(() => host.textContent).toContain("Raise the sail.");
    await userEvent.click(latest);
    expect(socket.frames("dialogue_read")).toHaveLength(2);
    expect(socket.frames("dialogue_read").at(-1)?.cursor).toBeUndefined();
    reply([retained(202, "Ithaca is in sight.", "output")], 202);
    await expect.poll(() => host.textContent).toContain("Ithaca is in sight.");
    await expect.poll(() => latest.elements()).toHaveLength(0);
  });

for (const timing of ["before opening", "during read", "after failure"])
  test(`the earlier button can recover a failed initial history read after live speech ${timing}`, async (ctx) => {
    const { host, ui, conversation, earlier, network, snapshot, reads, deliver } = await pagedChat(
      ctx,
      201,
    );
    const socket = network.socket()!;
    const live = () =>
      socket.deliver({ ...snapshot, records: [retained(201, "Ithaca is in sight.", "output")] });
    if (timing === "before opening") {
      flushSync(() => ui.stores.chat.getState().setActiveSession(SESSION));
      live();
      flushSync(() => ui.stores.chat.getState().setActiveSession(VOYAGE));
    }
    conversation.loadDialogue(VOYAGE);
    if (timing === "during read") live();
    socket.deliver({
      type: "error",
      code: "DIALOGUE_UNAVAILABLE",
      requestId: reads()[0]!.requestId,
      message: "History unavailable.",
    });
    expect(conversation.state.getState().dialogueNotice).toContain(
      "Conversation history unavailable.",
    );
    if (timing === "after failure") live();
    await expect.poll(() => host.textContent).toContain("Ithaca is in sight.");
    expect(earlier.elements()).toHaveLength(1);
    await userEvent.click(earlier);
    expect(reads()).toHaveLength(2);
    expect(reads()[1]?.cursor).toBeUndefined();
    deliver([...voyageNotes(2, 199), retained(201, "Ithaca is in sight.", "output")], 2);
    await expect.poll(() => host.textContent).toContain("Voyage note 161.");
    expect(host.textContent).toContain("Ithaca is in sight.");
  });

for (const visit of ["open", "away", "away with live speech"])
  test(`paging saved speech keeps the latest messages reachable when another chat fills the cache, ${visit}`, async (ctx) => {
    const revisit = visit !== "open";
    const { host, ui, reads, conversation, deliver, earlier, latest, network, snapshot } =
      await pagedChat(ctx, 60);
    conversation.loadDialogue(VOYAGE);
    deliver(voyageNotes(21, 40), 21);
    const background = (i: number) =>
      network.socket()!.deliver({
        ...snapshot,
        sessionId: `voyage-${i}`,
        ownerId: `crew-${i}`,
        through: 1,
        records: [retained(1, "The crew is ready.")],
      });
    for (let i = 1; i < 8; i++) background(i);
    await expect.poll(() => host.textContent).toContain("Voyage note 60.");
    await userEvent.click(earlier);
    await expect.poll(() => host.textContent).toContain("Voyage note 21.");
    const scroll = host.querySelector("[data-reading-column]")!.parentElement!;
    scroll.scrollTop = 0;
    await expect.poll(() => latest.elements()).toHaveLength(1);
    await userEvent.click(earlier);
    if (revisit) flushSync(() => ui.stores.chat.getState().setActiveSession(SESSION));
    background(8);
    if (visit === "away with live speech")
      network.socket()!.deliver({ ...snapshot, through: 61, records: voyageNotes(61, 1) });
    deliver(voyageNotes(1, 20));
    if (revisit) {
      flushSync(() => ui.stores.chat.getState().setActiveSession(VOYAGE));
      // A revisit opens the tail of the cached page. The remaining saved
      // rows are local, even though its newer end has been evicted.
      await expect.poll(() => earlier.element().textContent).toContain("hidden");
      await userEvent.click(earlier);
    }
    await expect.poll(() => host.textContent).toContain("Voyage note 1.");
    expect(Object.keys(conversation.state.getState().dialogue)).toHaveLength(8);
    await userEvent.click(latest);
    if (revisit) {
      expect(reads()).toHaveLength(3);
      expect(reads().at(-1)?.cursor).toBeUndefined();
      deliver(voyageNotes(21, 40), 21);
    } else expect(reads()).toHaveLength(2);
    await expect.poll(() => host.textContent).toContain("Voyage note 60.");
    if (visit === "away with live speech") expect(host.textContent).toContain("Voyage note 61.");
    const current = host.querySelector("[data-reading-column]")!.parentElement!;
    await expect
      .poll(() => current.scrollHeight - current.scrollTop - current.clientHeight)
      .toBeLessThan(1);
  });

for (const revisit of [false, true])
  test(`a jump to latest during an older read restores the tail if that read evicts it, revisit=${revisit}`, async (ctx) => {
    const { host, ui, scroll, reads, earlier, latest, evict, restore } = await fullDialogueCache(
      ctx,
      "Sail on. ",
    );
    scroll.scrollTop = 0;
    await expect.poll(() => latest.elements()).toHaveLength(1);
    await userEvent.click(earlier);
    if (revisit) {
      flushSync(() => ui.stores.chat.getState().setActiveSession(SESSION));
      flushSync(() => ui.stores.chat.getState().setActiveSession(VOYAGE));
      host.querySelector("[data-reading-column]")!.parentElement!.scrollTop = 0;
      await expect.poll(() => latest.elements()).toHaveLength(1);
    }
    await userEvent.click(latest);
    expect(reads()).toHaveLength(1);
    evict();
    await expect.poll(reads).toHaveLength(2);
    expect(reads()[1]!.cursor).toBeUndefined();
    restore();
    await expect.poll(() => host.textContent).toContain("Ithaca is in sight.");
    const current = host.querySelector("[data-reading-column]")!.parentElement!;
    expect(current.scrollHeight - current.scrollTop - current.clientHeight).toBeLessThan(1);
  });

for (const live of [false, true])
  test(`Scroll to latest restores an evicted dialogue tail even when the transcript fits, live=${live}`, async (ctx) => {
    const { host, scroll, reads, earlier, latest, evict, restore, snapshot, network } =
      await fullDialogueCache(ctx, "");
    expect(host.textContent).toContain("Ithaca is in sight.");
    expect(latest.elements()).toHaveLength(0);
    await userEvent.click(earlier);
    expect(reads()[0]!.cursor).toBe("older");
    if (live)
      network
        .socket()!
        .deliver({ ...snapshot, through: 2002, records: [retained(2002, "Ready to land.")] });
    evict();
    await expect.poll(() => host.textContent).toContain("The sail is set.");
    expect(host.textContent).not.toContain("Ithaca is in sight.");
    if (live) expect(host.textContent).toContain("Ready to land.");
    expect(scroll.scrollHeight).toBe(scroll.clientHeight);
    expect(latest.elements()).toHaveLength(1);
    await userEvent.click(latest);
    expect(reads()).toHaveLength(2);
    expect(reads()[1]!.cursor).toBeUndefined();
    restore();
    await expect.poll(() => host.textContent).toContain("Ithaca is in sight.");
    expect(latest.elements()).toHaveLength(0);
  });

test("missing dialogue read purges its page and principal replacement rejects a late requested page", async (ctx) => {
  const s = await scene(ctx);
  const socket = s.network.socket()!;
  socket.deliver({
    type: "server_hello",
    protocolRev: 5,
    principalKey: "odysseus",
    capabilities: { sessionDialogue: true },
  });
  evidence(s);
  s.ui.connection.conversation.loadDialogue(SESSION);
  const request = socket.frames("dialogue_read").at(-1)!;
  socket.deliver({
    type: "error",
    code: "SESSION_NOT_FOUND",
    sessionId: SESSION,
    requestId: request.requestId,
    message: "This conversation is not available on this host.",
  });
  await expect
    .poll(() => s.ui.connection.conversation.state.getState().dialogue[SESSION])
    .toBeUndefined();
  socket.deliver({
    type: "dialogue_history",
    requestId: request.requestId,
    ownerId: "odysseus-voice",
    sessionId: SESSION,
    generation: 1,
    coverage: "legacy",
    through: 0,
    records: [],
  });
  expect(
    s.ui.connection.conversation.state.getState().dialogue[SESSION],
    "MISSING_READ_CANNOT_REAPPEAR_AS_LEGACY",
  ).toBeUndefined();
  s.ui.connection.conversation.loadDialogue(SESSION);
  const late = socket.frames("dialogue_read").at(-1)!;
  socket.deliver({
    type: "server_hello",
    protocolRev: 5,
    principalKey: "penelope",
    capabilities: { sessionDialogue: true },
  });
  socket.deliver({
    type: "dialogue_history",
    requestId: late.requestId,
    ownerId: "odysseus-voice",
    sessionId: SESSION,
    generation: 1,
    coverage: "complete",
    through: 1,
    records: [retained(1, "Old principal mast note.")],
  });
  await expect.poll(() => s.ui.connection.conversation.state.getState().dialogue).toEqual({});
  expect(s.ui.connection.conversation.state.getState().recognition).toEqual([]);
  expect(s.host.textContent).not.toContain("Old principal mast note.");
  expect(s.host.querySelector("dialog[open]")).toBeNull();
});

for (const theme of ["light", "dark"] as const)
  for (const width of [320, 1280])
    test(`live history coverage disclosure ${theme} ${width}`, async (ctx) => {
      const s = await scene(ctx, width, theme);
      s.ui.stores.provider.setState({
        available: [{ id: "athena", label: "Athena", backendId: "local" }],
        selectedId: "athena",
        loaded: true,
      });
      flushSync(() =>
        s.ui.connection.conversation.state.setState({
          active: true,
          sessionId: SESSION,
          connection: "Connected",
          conversationProfile: profile("gpt-live"),
          durableAvailable: true,
          profile: {
            ...profile("gpt-live"),
            historyCoverage: { state: "bounded", tailOmitted: true },
          },
          disclosureOpen: true,
        }),
      );
      expect(s.host.textContent).toContain("Newest prior context was not sent.");
      const dialog = document.querySelector<HTMLElement>("[data-start-card]")!;
      await userEvent.click(dialog.querySelector<HTMLElement>(".bk-voice-shared")!);
      expect(dialog.textContent).toContain(
        "Starting voice sends bounded prior chat text and completed results to this voice service, including when you switch services.",
      );
      expect(dialog.textContent).toContain("The newest prior item was not included.");
      expect(dialog.textContent).toContain("does not prove the service understood or recalled it");
      const paragraph = [...dialog.querySelectorAll("li")].find((p) =>
        p.textContent?.startsWith("Starting voice sends"),
      )!;
      paragraph.scrollIntoView({ block: "center" });
      expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth + 1);
      await page.screenshot({
        element: dialog,
        path: `../../.vitest-attachments/live-history/coverage-${theme}-${width}.png`,
      });
    });

for (const providerId of ["gemini-live", "gpt-live"])
  for (const theme of ["light", "dark"] as const)
    for (const width of [320, 1280])
      test(`prior context Details keyboard and tap ${providerId} ${theme} ${width}`, async (ctx) => {
        const s = await scene(ctx, width, theme);
        flushSync(() =>
          s.ui.connection.conversation.state.setState({
            active: true,
            sessionId: SESSION,
            connection: "Connected",
            conversationProfile: profile(providerId),
            durableAvailable: true,
            profile: {
              ...profile(providerId),
              historyCoverage: { state: "partial", tailOmitted: true },
            },
            disclosureOpen: false,
          }),
        );
        expect(s.host.textContent).toContain("Newest prior context may be missing.");
        const trigger = s.host.querySelector<HTMLButtonElement>(
          '[aria-label="Prior context details"]',
        )!;
        expect(trigger).not.toBeNull();
        expect(
          trigger.closest("[data-conversation-field]"),
          "R2: coverage is a chat notice, not a row above the field",
        ).toBeNull();
        expect(
          trigger.closest("[data-voice-coverage]")?.closest("[data-arrival-key]"),
          "R2: it sits in the transcript",
        ).not.toBeNull();
        trigger.focus();
        expect(document.activeElement).toBe(trigger);
        if (width === 320) await userEvent.click(trigger);
        else await userEvent.keyboard("{Enter}");
        // Details opens the Start card (#3698); its "What's shared" carries the coverage line.
        await expect.poll(() => document.querySelector("[data-start-card]")).not.toBeNull();
        const dialog = document.querySelector<HTMLElement>("[data-start-card]")!;
        expect(dialog.contains(document.activeElement), "DETAILS_RECEIVES_KEYBOARD_FOCUS").toBe(
          true,
        );
        await userEvent.click(dialog.querySelector<HTMLElement>(".bk-voice-shared")!);
        expect(dialog.textContent).toContain("The newest prior item may be missing.");
        [...dialog.querySelectorAll("li")]
          .find((p) => p.textContent?.includes("The newest prior item"))!
          .scrollIntoView({ block: "center" });
        await page.screenshot({
          element: dialog,
          path: `../../.vitest-attachments/live-history/details-${providerId}-${theme}-${width}.png`,
        });
        dialog.querySelector<HTMLElement>(".bk-voice-start")!.focus();
        await userEvent.keyboard("{Escape}");
        await expect.poll(() => document.querySelector("[data-start-card]")).toBeNull();
        expect(s.ui.connection.conversation.state.getState().micOn).toBe(false);
      });
