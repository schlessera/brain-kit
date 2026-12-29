import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { BrowserContext, Page, WebSocketRoute } from "playwright";
import {
  historyDigestSession,
  type ClientMessage,
  type ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { until as untilCondition } from "../../../tests/helpers/until.js";
import { watchdogMs } from "../../../scripts/test-deadlines.ts";
import { runtimeHookPhases } from "./fixtures/runtime-hook-phases";
import { runtimePackageBuild } from "./fixtures/runtime-package-build";
import {
  answers,
  button,
  clearHostDrafts,
  composer,
  device,
  executablePath,
  gates,
  hostDrafts,
  hostUntil,
  newChat,
  openFromSessions,
  origin,
  press,
  reads,
  release,
  restartHost,
  runs,
  send,
  SESSION_WAIT_MS,
  settleCase,
  startCase,
  setUp,
  started,
  tearDown,
  durableTerminalRecovery,
  transcripts,
  until,
  type Device,
} from "./parallel-sessions-harness";

// Faults on the wire of replay, streaming and send (#6269), on a phone: the
// whole app in real Chrome, the real host, and between them a relay that
// loses, cuts or holds single frames. Each case ends with a second page that
// had no fault: both must show the same rows, tools, activity, cards and
// drafts. The first case is the control: the same work with no fault at all.
let server: ReturnType<typeof Bun.serve> | undefined;
const hook = runtimeHookPhases("replay-faults-runtime.test.ts");
beforeAll(
  () =>
    setUp((repo) => runtimePackageBuild(repo, ["ui-react", "ui-server", "core"], hook), {
      hook,
      get: () => server,
      set: (next) => {
        server = next;
      },
    }),
  240_000,
);
beforeEach(startCase);
afterEach(settleCase);
afterAll(tearDown);

const run = runs[0]!;

/** What becomes of a frame: `last` arrives and then the connection drops, `cut` drops it unread. */
type Verdict = "pass" | "drop" | "last" | "cut";
type Combined = Extract<ClientMessage, { type: "draft_save_and_send" }>;
type History = Extract<ServerMessage, { type: "session_history" }>;

/** The connection between one page and the host. */
class Wire {
  readonly up: ClientMessage[] = [];
  readonly down: ServerMessage[] = [];
  onUp: (frame: ClientMessage) => Verdict = () => "pass";
  onDown: (frame: ServerMessage) => Verdict = () => "pass";
  /** What an older host's greeting lacks. */
  lacks: readonly string[] = [];
  /** The first frame that arrives late, and with it, in order, every one after it. */
  lateFrom: ((frame: ServerMessage) => boolean) | undefined;
  private late: Array<() => void> | undefined;
  /** No new connection comes about while this is set. */
  away = false;
  private live: (() => void) | undefined;

  prepare = async (context: BrowserContext) => {
    await context.routeWebSocket(`${origin.replace("http", "ws")}/**`, (page) => this.join(page));
  };

  private join(page: WebSocketRoute) {
    if (this.away) {
      void page.close({ code: 1006 });
      return;
    }
    const host = page.connectToServer();
    let open = true;
    const cut = () => {
      if (!open) return;
      open = false;
      void page.close({ code: 1006 });
      void host.close();
    };
    this.live = cut;
    page.onMessage((raw) => {
      if (!open) return;
      const frame = JSON.parse(String(raw)) as ClientMessage;
      this.up.push(frame);
      const verdict = this.onUp(frame);
      if (verdict === "pass" || verdict === "last") host.send(this.asOlderClient(frame, raw));
      if (verdict === "last" || verdict === "cut") cut();
    });
    const arrive = (raw: string | Buffer) => {
      if (!open) return;
      const frame = JSON.parse(String(raw)) as ServerMessage;
      if (this.lateFrom?.(frame)) {
        this.lateFrom = undefined;
        this.late = [];
      }
      if (this.late) {
        this.late.push(() => arrive(raw));
        return;
      }
      const verdict = this.onDown(frame);
      if (verdict === "pass" || verdict === "last") {
        this.down.push(frame);
        page.send(this.asOlderHost(frame, raw));
      }
      if (verdict === "last" || verdict === "cut") cut();
    };
    host.onMessage(arrive);
  }

  get isLate() {
    return this.late !== undefined;
  }
  /** What was late arrives now. */
  catchUp() {
    const late = this.late ?? [];
    this.late = undefined;
    for (const frame of late) frame();
  }

  private asOlderHost(frame: ServerMessage, raw: string | Buffer) {
    if (frame.type !== "server_hello" || !this.lacks.length) return raw;
    const capabilities = Object.fromEntries(
      Object.entries(frame.capabilities ?? {}).filter(([name]) => !this.lacks.includes(name)),
    );
    return JSON.stringify({ ...frame, capabilities });
  }

  /** An older host ignores what it does not know in a hello. */
  private asOlderClient(frame: ClientMessage, raw: string | Buffer) {
    if (frame.type !== "client_hello" || !this.lacks.length) return raw;
    const { bootstrap, ...hello } = frame;
    const capabilities = Object.fromEntries(
      Object.entries(hello.capabilities ?? {}).filter(([name]) => !this.lacks.includes(name)),
    );
    // A host that says it reads the requests in a hello answers them.
    const requests = this.lacks.includes("helloBootstrap") ? {} : { bootstrap };
    return JSON.stringify({ ...hello, capabilities, ...requests });
  }

  /** The network goes, and stays away until `restore`. */
  lose() {
    this.away = true;
    this.live?.();
  }
  restore() {
    this.away = false;
  }

  sends(): Array<{ text: string; requestId?: string }> {
    return this.up.flatMap((f) =>
      f.type === "draft_save_and_send"
        ? [{ text: f.message.text, requestId: f.message.requestId }]
        : f.type === "chat_message"
          ? [{ text: f.text, requestId: f.requestId }]
          : [],
    );
  }
  histories(sessionId: string): History[] {
    return this.down.filter(
      (f): f is History => f.type === "session_history" && f.sessionId === sessionId,
    );
  }
}

type Settled = {
  rows: Array<{
    role: string;
    content: string;
    tools: Array<{ id: string; name: string; status: string; output?: string }>;
  }>;
  streaming: boolean;
  spans: Array<[string, string, string | null, number | null]>;
  sends: Array<[string, string]>;
  draft: string;
  outgoing: Array<[string, string]>;
};
async function settled(page: Page, sessionId: string): Promise<Settled> {
  const shown = await page.evaluate(
    (id) =>
      (window as unknown as { __parallel: { settled(id: string): Settled } }).__parallel.settled(
        id,
      ),
    sessionId,
  );
  // An accepted send is a finished record of its own page.
  return { ...shown, sends: shown.sends.filter(([, state]) => state !== "accepted") };
}
/**
 * One answer per run of assistant rows: a page that joins a turn it never saw
 * start shows what follows its replay as a second row until it is reloaded (#6774).
 */
function joined(shown: Settled): Settled {
  const rows: Settled["rows"] = [];
  for (const row of shown.rows) {
    const last = rows.at(-1);
    if (row.role === "assistant" && last?.role === "assistant") {
      last.content += row.content;
      last.tools = [...last.tools, ...row.tools];
    } else rows.push({ ...row });
  }
  return { ...shown, rows };
}
const sendsOf = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __parallel: { sends(): Array<[string, string]> } }).__parallel.sends(),
  );
/** The reader asks whether an unconfirmed message arrived. */
const check = (page: Page) => page.getByRole("button", { name: /^Check/ }).first();
const connected = (page: Page) => until(page, "p?.connected()");
const count = (rows: Settled["rows"], text: string) =>
  rows.filter((r) => r.role === "user" && r.content === text).length;

/** A page that never had a fault shows the same as `a`; returns what both show. */
async function agrees(
  a: Device,
  sessionId: string,
  as: (shown: Settled) => Settled = (shown) => shown,
): Promise<Settled> {
  const control = await device(run);
  try {
    await openFromSessions(run, control.page, sessionId);
    const end = Date.now() + watchdogMs(15_000);
    for (;;) {
      const mine = as(await settled(a.page, sessionId));
      const theirs = as(await settled(control.page, sessionId));
      // A control that has not read its activity yet proves nothing about it.
      const read = theirs.rows.length > 0 && theirs.spans.length > 0;
      const still = !mine.streaming && !theirs.streaming && read;
      if (still && Bun.deepEquals(mine, theirs)) return mine;
      if (Date.now() > end) {
        expect(mine, "the page with the fault, against one without").toEqual(theirs);
        throw new Error("neither page came to rest");
      }
      await Bun.sleep(50);
    }
  } finally {
    await control.context.close();
  }
}

/** The session a message started or continued, once the host runs it. */
async function sessionOf(text: string, opening?: Wire) {
  // A saved opening can still be in host admission after the default poll
  // expires (#6809). Use the fixture's session watchdog for this setup only.
  await untilCondition(
    () => started.some((s) => s.command === text),
    () => {
      if (!opening) return `the host to start ${text}`;
      const sends = opening.sends().filter((s) => s.text === text);
      const receipts = opening.down.flatMap((f) =>
        f.type === "draft_save_receipt" && sends.some((s) => s.requestId === f.requestId)
          ? [f.status]
          : [],
      );
      return { phase: "REPLAY_OPENING_START", sends: sends.length, receipts, starts: starts(text) };
    },
    opening ? SESSION_WAIT_MS : undefined,
  );
  return started.find((s) => s.command === text)!.sessionId;
}
const starts = (text: string) => started.filter((s) => s.command === text).length;

type ReplayPage = Window & {
  __historyCheck?: { matches(digest: string): boolean; restore(): void };
};

/** Rendering a full reply does not mean the page can offer it on reconnect.
 * Observe the real hash for this session. A later browser task sees the result
 * after the client's verification microtasks, even if opening it read it twice. */
function observeHistory(prefix: string) {
  const page = window as ReplayPage;
  const subtle = crypto.subtle;
  const descriptor = Object.getOwnPropertyDescriptor(subtle, "digest");
  const original = subtle.digest;
  let latest = 0;
  let verified: string | undefined;
  page.__historyCheck = {
    matches: (digest) => verified === digest,
    restore() {
      if (descriptor) Object.defineProperty(subtle, "digest", descriptor);
      else Reflect.deleteProperty(subtle, "digest");
      delete page.__historyCheck;
    },
  };
  subtle.digest = function (algorithm, bytes) {
    const result = original.call(this, algorithm, bytes);
    if (algorithm === "SHA-256" && new TextDecoder().decode(bytes).startsWith(prefix)) {
      const current = ++latest;
      verified = undefined;
      void result.then(
        (hash) => {
          if (latest === current)
            verified = Array.from(new Uint8Array(hash), (byte) =>
              byte.toString(16).padStart(2, "0"),
            ).join("");
        },
        () => {},
      );
    }
    return result;
  };
}

/** A chat whose history has `rows` entries of about `size` characters, open on `a`. */
async function longChat(a: Device, wire: Wire, rows: number, size: number, proof?: "verified") {
  const opening = `Note: The log of day ${started.length}`;
  await send(run, a.page, opening);
  const id = await sessionOf(opening, wire);
  expect(wire.sends().filter((s) => s.text === opening).length, "one opening command").toBe(1);
  expect(starts(opening), "one opening start").toBe(1);
  await until(a.page, "p.transcript(p.activeSessionId()).length === 2");
  const log = transcripts.get(id)!;
  log.length = 0;
  for (let i = 0; i < rows; i++)
    log.push({
      role: i % 2 ? "assistant" : "user",
      content: `Entry ${i}. ${"The oars kept time. ".repeat(Math.ceil(size / 20))}`,
      toolCalls: [],
    });
  const observer = proof && (await a.page.addInitScript(observeHistory, historyDigestSession(id)));
  try {
    await a.page.reload();
    await connected(a.page);
    await openFromSessions(run, a.page, id);
    await until(a.page, `p.transcript(${JSON.stringify(id)}).length === ${rows}`, 30_000);
    if (proof) {
      const reply = wire.histories(id).at(-1)!;
      expect(reply.totalMessages, "the prefix the page must verify").toBe(rows);
      expect(reply.headDigest).toBeTruthy();
      await until(a.page, `window.__historyCheck.matches(${JSON.stringify(reply.headDigest)})`);
    }
  } finally {
    if (observer) {
      try {
        await a.page.evaluate(() => (window as ReplayPage).__historyCheck?.restore());
      } finally {
        await observer.dispose();
      }
    }
  }
  return { id, log };
}

describe.skipIf(!executablePath)("replay, streaming and send with faults on the wire", () => {
  async function withDevice(work: (a: Device, wire: Wire) => Promise<void>, wire = new Wire()) {
    const a = await device(run, { prepare: wire.prepare });
    try {
      await work(a, wire);
    } finally {
      transcripts.clear();
      await a.context.close();
      await clearHostDrafts();
    }
  }

  test("control: with no fault, a turn with a tool is one entry and one answer, in one command", async () => {
    await withDevice(async (a, wire) => {
      const text = "Strait: Between the rocks";
      await send(run, a.page, text);
      const id = await sessionOf(text);
      await release(text);
      await release(text);
      const shown = await agrees(a, id);
      expect(shown.rows.map((r) => [r.role, r.content])).toEqual([
        ["user", text],
        [
          "assistant",
          "Rowing for the strait: Between the rocks. The chart says to hold close to the cliff. Through the strait.",
        ],
      ]);
      expect(shown.rows[1]!.tools).toMatchObject([
        { name: "Read", output: "Keep to the side of the cliff." },
      ]);
      expect(shown.spans.length).toBeGreaterThan(0);
      expect(shown).toMatchObject({ draft: "", outgoing: [], sends: [] });
      expect(wire.up.filter((f) => f.type === "draft_save_and_send")).toHaveLength(1);
      expect(wire.up.filter((f) => f.type === "chat_message")).toHaveLength(0);
      expect(starts(text)).toBe(1);
    });
  }, 120_000);

  test("a message sent while the turn before it closes: one entry and one answer", async () => {
    await withDevice(async (a, wire) => {
      const [first, second] = ["Note: Ship the oars", "Note: Step the mast"];
      wire.lateFrom = (frame) =>
        frame.type === "status" && frame.status === "idle" && !!frame.turnId;
      await send(run, a.page, first);
      const id = await sessionOf(first);
      await a.page.getByText("Noted: Ship the oars.").first().waitFor();
      await untilCondition(() => wire.isLate, "the closing status of the first turn");
      await send(run, a.page, second);
      await untilCondition(() => starts(second) === 1, "the second turn");
      wire.catchUp();
      const shown = await agrees(a, id);
      expect(shown.rows.map((r) => [r.role, r.content])).toEqual([
        ["user", first],
        ["assistant", "Noted: Ship the oars."],
        ["user", second],
        ["assistant", "Noted: Step the mast."],
      ]);
      expect(shown).toMatchObject({ draft: "", outgoing: [], sends: [] });
    });
  }, 120_000);

  test("a gap in a running turn: what streamed unseen comes once, and only the missing rows are sent", async () => {
    await withDevice(async (a, wire) => {
      const { id, log } = await longChat(a, wire, 40, 400, "verified");
      const text = "Strait: Past the Sirens";
      await send(run, a.page, text);
      await sessionOf(text);
      await a.page.getByText("Rowing for the strait: Past the Sirens.").first().waitFor();
      wire.lose();
      await until(a.page, "!p.connected()");
      await release(text);
      await untilCondition(() => gates.has(text), "the unseen part");
      const before = wire.down.length;
      wire.restore();
      await connected(a.page);
      await until(
        a.page,
        "p.transcript(p.activeSessionId()).at(-1).includes('close to the cliff')",
      );
      const replay = wire.down
        .slice(before)
        .filter((f): f is History => f.type === "session_history");
      expect(replay.map((f) => [f.incremental ?? false, f.startIndex, f.messages.length])).toEqual([
        [true, 40, 2],
      ]);
      await release(text);
      const shown = await agrees(a, id);
      expect(shown.rows).toHaveLength(42);
      expect(shown.rows[0]!.content).toBe(log[0]!.content);
      expect(shown.rows[41]!.content).toBe(
        "Rowing for the strait: Past the Sirens. The chart says to hold close to the cliff. Through the strait.",
      );
      expect(shown.rows[41]!.tools).toHaveLength(1);
      expect(starts(text)).toBe(1);
    });
  }, 120_000);

  test("a turn that ends while the page is away: its answer, and its timing without a reload", async () => {
    await withDevice(async (a, wire) => {
      const text = "Strait: Past the wandering rocks";
      await send(run, a.page, text);
      const id = await sessionOf(text);
      await release(text);
      await until(a.page, `p.settled(${JSON.stringify(id)}).spans.length === 2`);
      const { turnId } = wire.down.find((f) => f.type === "text_delta")!;
      wire.lose();
      await until(a.page, "!p.connected()");
      await release(text);
      await durableTerminalRecovery(id, turnId!);
      wire.restore();
      await connected(a.page);
      const shown = await agrees(a, id);
      expect(shown.spans.map(([, name, outcome]) => [name, outcome]).sort()).toEqual([
        ["execute_tool Read", "success"],
        ["invoke_agent", "success"],
      ]);
    });
  }, 120_000);

  test("a stale digest: an entry changed while the page was away is replaced, by a whole history", async () => {
    await withDevice(async (a, wire) => {
      const { id, log } = await longChat(a, wire, 40, 400, "verified");
      // Unchanged first: nothing is sent again.
      wire.lose();
      await until(a.page, "!p.connected()");
      let before = wire.histories(id).length;
      wire.restore();
      await connected(a.page);
      await untilCondition(() => wire.histories(id).length > before, "the unchanged answer");
      expect(wire.histories(id).slice(before)).toMatchObject([{ unchanged: true, messages: [] }]);
      // Same length, in the middle.
      wire.lose();
      await until(a.page, "!p.connected()");
      log[17]!.content = log[17]!.content.replace("Entry 17", "Entry XX");
      before = wire.histories(id).length;
      wire.restore();
      await connected(a.page);
      await until(a.page, "p.transcript(p.activeSessionId()).some((t) => t.includes('Entry XX'))");
      const [answer, ...rest] = wire.histories(id).slice(before);
      expect(rest).toEqual([]);
      expect([answer!.incremental, answer!.unchanged, answer!.startIndex]).toEqual([
        undefined,
        undefined,
        0,
      ]);
      expect((await agrees(a, id)).rows.map((r) => r.content)).toEqual(log.map((m) => m.content));
    });
  }, 120_000);

  test("a history cut between its parts, twice, is shown whole and once", async () => {
    await withDevice(async (a, wire) => {
      const { id, log } = await longChat(a, wire, 12, 120_000);
      let cuts = 0;
      const before = wire.histories(id).length;
      wire.onDown = (frame) =>
        frame.type === "session_history" && frame.sessionId === id && cuts < 2
          ? (cuts++, "last")
          : "pass";
      await a.page.reload();
      await connected(a.page);
      await openFromSessions(run, a.page, id);
      await untilCondition(() => cuts === 2, "two cut replies");
      await until(
        a.page,
        "p.connected() && p.transcript(p.activeSessionId()).length === 12",
        30_000,
      );
      const whole = wire.histories(id).slice(before + 2);
      expect(whole.length, "a reply of several frames").toBeGreaterThan(1);
      expect((await agrees(a, id)).rows.map((r) => r.content)).toEqual(log.map((m) => m.content));
    });
  }, 120_000);

  test("every answer to a send lost: the page finds its message accepted, once, and never sends it again", async () => {
    await withDevice(async (a, wire) => {
      const first = "Note: Word to Penelope";
      await send(run, a.page, first);
      const id = await sessionOf(first);
      await until(a.page, "p.transcript(p.activeSessionId()).length === 2");
      const text = "Strait: Under the cliff";
      wire.onUp = (frame) => {
        if (frame.type !== "draft_save_and_send") return "pass";
        wire.away = true;
        return "last";
      };
      await send(run, a.page, text);
      await untilCondition(() => starts(text) === 1, "the turn of the lost answers");
      await until(a.page, "!p.connected()");
      wire.onUp = () => "pass";
      wire.restore();
      await connected(a.page);
      await release(text);
      await release(text);
      await until(
        a.page,
        "p.transcript(p.activeSessionId()).at(-1).includes('Through the strait.')",
      );
      // Its transcript shows the message, and still nobody but the reader settles the send.
      expect(await sendsOf(a.page)).toContainEqual([text, "unconfirmed"]);
      await press(run, check(a.page));
      const shown = await agrees(a, id, joined);
      expect(count(shown.rows, text)).toBe(1);
      expect(shown.rows).toHaveLength(4);
      expect(shown).toMatchObject({ draft: "", outgoing: [] });
      expect(wire.sends().filter((s) => s.text === text)).toHaveLength(1);
      expect(starts(text)).toBe(1);
      expect((await hostDrafts()).filter((d) => d.sessionId === id)).toEqual([]);
      // The next message goes as usual.
      await send(run, a.page, "Note: All is well");
      await a.page.getByText("Noted: All is well.").first().waitFor();
      expect(starts("Note: All is well")).toBe(1);
    });
  }, 120_000);

  test("a running turn's tool that arrives before the history of a reconnect is that turn's alone", async () => {
    await withDevice(async (a, wire) => {
      const first = "Note: Word to Eumaeus";
      await send(run, a.page, first);
      const id = await sessionOf(first);
      await until(a.page, "p.transcript(p.activeSessionId()).length === 2");
      const text = "Strait: Past the swineherd";
      wire.onUp = (frame) => {
        if (frame.type !== "draft_save_and_send") return "pass";
        wire.away = true;
        return "last";
      };
      await send(run, a.page, text);
      await untilCondition(() => starts(text) === 1, "the turn of the lost answers");
      await until(a.page, "!p.connected()");
      wire.onUp = () => "pass";
      let read = () => {};
      reads.held = new Promise((resolve) => (read = resolve));
      try {
        const before = wire.down.length;
        wire.restore();
        await connected(a.page);
        await release(text);
        await untilCondition(
          () => wire.down.slice(before).some((f) => f.type === "tool_result"),
          "the tool",
        );
        expect(wire.down.slice(before).some((f) => f.type === "session_history")).toBe(false);
      } finally {
        reads.held = undefined;
        read();
      }
      await release(text);
      await until(
        a.page,
        "p.transcript(p.activeSessionId()).at(-1).includes('Through the strait.')",
      );
      await press(run, check(a.page));
      const shown = await agrees(a, id, joined);
      expect(shown.rows.map((r) => r.tools.length)).toEqual([0, 0, 0, 1]);
      expect(starts(text)).toBe(1);
    });
  }, 120_000);

  test("a send that never arrived stays for its reader, and is sent once when they say so", async () => {
    await withDevice(async (a, wire) => {
      const first = "Note: Word to Laertes";
      await send(run, a.page, first);
      const id = await sessionOf(first);
      await until(a.page, "p.transcript(p.activeSessionId()).length === 2");
      const text = "Note: Prune the pear trees";
      wire.onUp = (frame) => (frame.type === "draft_save_and_send" ? "cut" : "pass");
      await send(run, a.page, text);
      await until(a.page, "!p.connected()");
      wire.onUp = () => "pass";
      await connected(a.page);
      const again = a.page.getByRole("button", { name: /^Send again/ }).first();
      await again.waitFor();
      expect(starts(text), "nothing sent it by itself").toBe(0);
      expect(wire.sends().filter((s) => s.text === text)).toHaveLength(1);
      await hostUntil((drafts) => drafts.some((d) => d.sessionId === id));
      await press(run, again);
      await sessionOf(text);
      const shown = await agrees(a, id);
      expect(count(shown.rows, text)).toBe(1);
      expect(shown).toMatchObject({ draft: "", outgoing: [], sends: [] });
      expect(starts(text)).toBe(1);
    });
  }, 120_000);

  test("two chats sent at once: each message starts one turn in its own chat", async () => {
    await withDevice(async (a) => {
      const b = await device(run);
      try {
        const mine = "Strait: By the north wind";
        const other = "Strait: By the south wind";
        await Promise.all([send(run, a.page, mine), send(run, b.page, other)]);
        const [one, two] = await Promise.all([sessionOf(mine), sessionOf(other)]);
        expect(one).not.toBe(two);
        await release(other);
        await release(mine);
        await Promise.all([release(mine), release(other)]);
        const [shownMine, shownOther] = [await agrees(a, one), await agrees(b, two)];
        expect(shownMine.rows.map((r) => r.role)).toEqual(["user", "assistant"]);
        expect(count(shownMine.rows, mine)).toBe(1);
        expect(count(shownOther.rows, other)).toBe(1);
        expect([starts(mine), starts(other)]).toEqual([1, 1]);
      } finally {
        await b.context.close();
      }
    });
  }, 120_000);

  test("a draft another device changed refuses the send: no turn, and both texts stay", async () => {
    await withDevice(async (a, wire) => {
      const first = "Note: The harbours";
      await send(run, a.page, first);
      const id = await sessionOf(first);
      await until(a.page, "p.transcript(p.activeSessionId()).length === 2");
      await composer(a.page).fill("Ask about Pylos");
      await a.page.locator('[data-draft-save="saved"]').waitFor();
      const b = await device(run);
      try {
        await openFromSessions(run, b.page, id);
        await until(b.page, "p.draft().text === 'Ask about Pylos'");
        await composer(b.page).fill("Ask about Sparta");
        await b.page.locator('[data-draft-save="saved"]').waitFor();
        await hostUntil((d) => d.some((x) => x.preview === "Ask about Sparta"));
        const text = "Note: Ask about Pylos";
        await send(run, a.page, text);
        await untilCondition(
          () => wire.down.some((f) => f.type === "draft_save_receipt" && f.status === 409),
          "the refusal",
        );
        expect(wire.up.filter((f): f is Combined => f.type === "draft_save_and_send")).toHaveLength(
          2,
        );
        await a.page.locator('[data-draft-save="conflict"]').waitFor();
        expect((await settled(a.page, id)).outgoing).toEqual([[text, "dispatched"]]);
        expect(await a.page.getByText(text).count()).toBeGreaterThan(0);
        expect(
          (await hostDrafts()).filter((d) => d.sessionId === id).map((d) => d.preview),
        ).toEqual(["Ask about Sparta"]);
        // A turn after it in the same chat: one started by the refused command would precede it.
        const later = "Note: Ask about Sparta";
        await send(run, b.page, later);
        await untilCondition(() => starts(later) === 1, "the other device's turn");
        await until(b.page, "p.transcript(p.activeSessionId()).length === 4");
        expect(starts(text)).toBe(0);
      } finally {
        await b.context.close();
      }
    });
  }, 120_000);

  test("a host that restarts under a sent message: no second turn, and the page says what it knows", async () => {
    await withDevice(async (a, wire) => {
      const text = "Strait: Before the storm";
      wire.onUp = (frame) => {
        if (frame.type !== "draft_save_and_send") return "pass";
        wire.away = true;
        return "last";
      };
      await send(run, a.page, text);
      const id = await sessionOf(text);
      await until(a.page, "!p.connected()");
      await restartHost();
      wire.onUp = () => "pass";
      wire.restore();
      await connected(a.page);
      await openFromSessions(run, a.page, id);
      await a.page.getByText("Rowing for the strait: Before the storm.").first().waitFor();
      const shown = await agrees(a, id);
      expect(count(shown.rows, text)).toBe(1);
      expect(starts(text), "the new host started nothing").toBe(1);
      expect(wire.sends()).toHaveLength(1);
    });
  }, 120_000);

  test("an older host gets the separate save and send, and its unasked history adds nothing", async () => {
    const wire = new Wire();
    wire.lacks = [
      "incrementalHistory",
      "compactHistory",
      "helloBootstrap",
      "inboxCatchUp",
      "draftSaveAndSend",
    ];
    const prepare = wire.prepare;
    wire.prepare = async (context) => {
      await prepare(context);
      // It does not know the flag on the upgrade either.
      await context.addInitScript(() => {
        const Native = window.WebSocket;
        window.WebSocket = class extends Native {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(String(url).replace(/[?&]explicitResume=1/, ""), protocols);
          }
        };
      });
    };
    await withDevice(async (a) => {
      const text = "Strait: With an old pilot";
      await send(run, a.page, text);
      const id = await sessionOf(text);
      await a.page.getByText("Rowing for the strait: With an old pilot.").first().waitFor();
      wire.lose();
      await until(a.page, "!p.connected()");
      await release(text);
      await untilCondition(() => gates.has(text), "the unseen part");
      const before = wire.histories(id).length;
      wire.restore();
      await connected(a.page);
      await until(
        a.page,
        "p.transcript(p.activeSessionId()).at(-1).includes('close to the cliff')",
      );
      await release(text);
      const shown = await agrees(a, id);
      expect(shown.rows.map((r) => r.role)).toEqual(["user", "assistant"]);
      expect(shown.rows[1]!.tools).toHaveLength(1);
      expect(wire.up.filter((f) => f.type === "draft_save_and_send")).toEqual([]);
      expect(wire.sends()).toHaveLength(1);
      const replays = wire.histories(id).slice(before);
      expect(replays.length).toBeGreaterThan(0);
      for (const f of replays) expect([f.incremental, f.unchanged]).toEqual([undefined, undefined]);
      expect(starts(text)).toBe(1);
    }, wire);
  }, 120_000);

  /** The host stores the page's next draft save, and no save is answered until this is undone. */
  async function loseSaves(page: Page) {
    let stored = 0;
    const saves = /\/api\/drafts\/[^/]+$/;
    await page.route(saves, async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      if (stored === 0) stored = (await route.fetch()).status();
      await route.abort();
    });
    return {
      stored: () => stored,
      find: () => page.unroute(saves),
    };
  }

  test.each([
    ["in one frame", "after its draft's save", []],
    ["in two steps", "after its draft's save", ["draftSaveAndSend"]],
    ["in one frame", "after a reconnect", []],
    ["in two steps", "after a reconnect", ["draftSaveAndSend"]],
  ] as const)(
    "a stored save whose answer was lost, on a host that sends %s: a message sent %s goes once",
    async (way, when, lacks) => {
      const wire = new Wire();
      wire.lacks = lacks;
      await withDevice(async (a) => {
        const opening = `Note: Word to Nausicaa ${way} ${when}`;
        await send(run, a.page, opening);
        const id = await sessionOf(opening);
        await agrees(a, id);
        const saves = await loseSaves(a.page);
        const text = `Note: Row by night ${way} ${when}`;
        await composer(a.page).fill(text);
        await untilCondition(() => saves.stored() !== 0, "the stored save");
        expect(saves.stored()).toBe(200);
        if (when === "after a reconnect") {
          wire.lose();
          await until(a.page, "!p.connected()");
          await saves.find();
          wire.restore();
          await connected(a.page);
          await send(run, a.page, text);
        } else {
          await send(run, a.page, text);
          expect(starts(text)).toBe(0);
          await saves.find();
        }
        // The lost save waits out its backoff before it is asked for again.
        await untilCondition(() => starts(text) > 0, "the message's turn", 30_000);
        const shown = await agrees(a, id);
        expect(shown.rows.map((r) => r.content)).toEqual([
          opening,
          `Noted: ${opening.slice("Note: ".length)}.`,
          text,
          `Noted: ${text.slice("Note: ".length)}.`,
        ]);
        expect(shown).toMatchObject({ draft: "", outgoing: [], sends: [] });
        expect(starts(text)).toBe(1);
        expect(wire.sends().filter((s) => s.text === text)).toHaveLength(1);
        const combined = wire.up.filter(
          (f) => f.type === "draft_save_and_send" && f.message.text === text,
        );
        expect(combined).toHaveLength(lacks.length ? 0 : 1);
        expect((await hostDrafts()).filter((d) => d.sessionId === id)).toEqual([]);
      }, wire);
    },
    120_000,
  );

  test("a running chat in the background over a drop is whole when Activity opens it", async () => {
    await withDevice(async (a, wire) => {
      const text = "Strait: While Circe talks";
      await send(run, a.page, text);
      const id = await sessionOf(text);
      await a.page.getByText("Rowing for the strait: While Circe talks.").first().waitFor();
      await newChat(run, a.page);
      const other = "Note: Moly for Circe";
      await send(run, a.page, other);
      const shownId = await sessionOf(other);
      await until(a.page, `p.activeSessionId() === ${JSON.stringify(shownId)}`);
      await a.page.getByText("Noted: Moly for Circe.").first().waitFor();
      wire.lose();
      await until(a.page, "!p.connected()");
      await release(text);
      await untilCondition(() => gates.has(text), "the unseen part");
      wire.restore();
      await connected(a.page);
      // Activity only selects the chat; it asks for no history itself.
      await press(
        run,
        a.page
          .getByRole("tab", { name: /^Actions/ })
          .locator("visible=true")
          .first(),
      );
      await until(a.page, "p.view() === 'activity'");
      await press(run, a.page.getByRole("tab", { name: /^running \d/ }).first());
      await press(run, a.page.getByRole("button", { name: /^Open run / }).first());
      await until(a.page, `p.activeSessionId() === ${JSON.stringify(id)}`);
      await until(
        a.page,
        "p.transcript(p.activeSessionId()).at(-1).includes('close to the cliff')",
      );
      await release(text);
      const shown = await agrees(a, id);
      expect(shown.rows.map((r) => r.content)).toEqual([
        text,
        "Rowing for the strait: While Circe talks. The chart says to hold close to the cliff. Through the strait.",
      ]);
      expect(starts(text)).toBe(1);
    });
  }, 120_000);

  describe.each([
    ["in one frame", []],
    ["in two steps", ["draftSaveAndSend"]],
  ] as const)("a message with a file, sent first in a new chat, %s", (_name, lacks) => {
    /** Sends `later` while its file is still on its way, then `first`, which starts the chat. */
    async function both(a: Device, first: string, later: string) {
      const others = new Set((await hostDrafts()).map((d) => d.draftId));
      const own = (drafts: Awaited<ReturnType<typeof hostDrafts>>) =>
        drafts.find((d) => !others.has(d.draftId));
      let arrive = () => {};
      const way = new Promise<void>((resolve) => (arrive = resolve));
      await a.page.route(/\/api\/drafts\/[^/]+\/files$/, async (route) => {
        await way;
        await route.continue();
      });
      const files = a.page.locator("input[data-files-input]");
      await files.waitFor({ state: "attached" });
      await files.setInputFiles({
        name: "pylos.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Sandy Pylos, one day's sail."),
      });
      await send(run, a.page, later);
      await a.page.getByText(later).first().waitFor();
      await hostUntil((drafts) => own(drafts) !== undefined);
      await send(run, a.page, first);
      await untilCondition(() => starts(first) === 1, "the first message's turn");
      return { arrive, own };
    }
    /** One chat with both, each once, and nothing left over. */
    async function oneChat(a: Device, id: string, first: string, later: string) {
      await untilCondition(() => starts(later) === 1, "the message with the file");
      expect(started.find((s) => s.command === later)!.sessionId, "the same chat").toBe(id);
      const shown = await agrees(a, id);
      expect(shown.rows.filter((r) => r.role === "user").map((r) => r.content)).toEqual([
        first,
        later,
      ]);
      expect(shown).toMatchObject({ draft: "", outgoing: [], sends: [] });
      expect([starts(first), starts(later)]).toEqual([1, 1]);
      expect((await hostDrafts()).filter((d) => d.sessionId === id)).toEqual([]);
    }
    const wired = () => {
      const wire = new Wire();
      wire.lacks = lacks;
      return wire;
    };

    test("goes to the chat the next message started", async () => {
      const wire = wired();
      await withDevice(async (a) => {
        const first = `Note: To sandy Pylos, ${_name}`;
        const later = `Note: With the chart of Pylos, ${_name}`;
        const { arrive, own } = await both(a, first, later);
        const id = await sessionOf(first);
        await until(a.page, "p.transcript(p.activeSessionId()).length === 2");
        expect(starts(later), "it waits for its file").toBe(0);
        arrive();
        await oneChat(a, id, first, later);
        expect(own(await hostDrafts())).toBeUndefined();
        expect(wire.up.filter((f) => f.type === "draft_save_and_send").length > 0).toBe(
          lacks.length === 0,
        );
        expect(
          wire.down.filter((f) => f.type === "draft_save_receipt" && f.status !== 200),
        ).toEqual([]);
      }, wire);
    }, 120_000);

    test("goes there too when the connection was lost and its file is saved before that chat has its id", async () => {
      const wire = wired();
      await withDevice(async (a) => {
        const first = `Late: To sandy Pylos, ${_name}`;
        const later = `Note: With the late chart of Pylos, ${_name}`;
        const { arrive, own } = await both(a, first, later);
        const before = own(await hostDrafts())!;
        wire.lose();
        await until(a.page, "!p.connected()");
        await until(a.page, "p.sends().some(([, state]) => state === 'unconfirmed')");
        arrive();
        wire.restore();
        await connected(a.page);
        // The host's revision is no longer the one the first message names.
        await hostUntil((drafts) => own(drafts)!.revision > before.revision);
        expect(starts(later), "it waits for the chat").toBe(0);
        const id = started.find((s) => s.command === first)!.sessionId;
        await release(first);
        await oneChat(a, id, first, later);
        expect(own(await hostDrafts())).toBeUndefined();
      }, wire);
    }, 120_000);

    test("the first message of a new chat never arrived: Send again starts the chat", async () => {
      const wire = wired();
      await withDevice(async (a) => {
        const text = `Note: Hail, Nestor, ${_name}`;
        wire.onUp = (frame) =>
          frame.type === "draft_save_and_send" || frame.type === "chat_message" ? "cut" : "pass";
        await send(run, a.page, text);
        await until(a.page, "!p.connected()");
        wire.onUp = () => "pass";
        await connected(a.page);
        const again = a.page.getByRole("button", { name: /^Send again/ }).first();
        await again.waitFor();
        expect(starts(text), "nothing sent it by itself").toBe(0);
        await press(run, again);
        const shown = await agrees(a, await sessionOf(text));
        expect(count(shown.rows, text)).toBe(1);
        expect(shown).toMatchObject({ draft: "", outgoing: [], sends: [] });
        expect(starts(text)).toBe(1);
      }, wire);
    }, 120_000);
  });

  test("all at once: a lost receipt, a stale digest, a cut history and a gap, with an approval waiting", async () => {
    await withDevice(async (a, wire) => {
      // A turn that waits for the reader in a chat of its own.
      const approve = "Approve: Seal the hatches";
      await send(run, a.page, approve);
      const pending = await sessionOf(approve);
      await a.page.locator("[data-approval-card]").waitFor();
      await newChat(run, a.page);
      const { id, log } = await longChat(a, wire, 12, 120_000);

      const text = "Strait: Past the cattle";
      wire.onUp = (frame) => {
        if (frame.type !== "draft_save_and_send") return "pass";
        wire.away = true;
        return "last";
      };
      await send(run, a.page, text);
      await untilCondition(() => starts(text) === 1, "the turn of the lost receipt");
      await until(a.page, "!p.connected()");
      await release(text);
      await untilCondition(() => gates.has(text), "the unseen part");
      log[5]!.content = log[5]!.content.replace("Entry 5", "Entry X");
      let cuts = 0;
      wire.onUp = () => "pass";
      wire.onDown = (frame) =>
        frame.type === "session_history" && frame.sessionId === id && cuts < 1
          ? (cuts++, "last")
          : "pass";
      wire.restore();
      await untilCondition(() => cuts === 1, "the cut history");
      await until(
        a.page,
        "p.connected() && p.transcript(p.activeSessionId()).some((t) => t.includes('Entry X')) && p.transcript(p.activeSessionId()).at(-1).includes('close to the cliff')",
        30_000,
      );
      await release(text);
      await until(
        a.page,
        "p.transcript(p.activeSessionId()).at(-1).includes('Through the strait.')",
      );
      await press(run, check(a.page));
      const shown = await agrees(a, id, joined);
      expect(shown.rows).toHaveLength(14);
      expect(count(shown.rows, text)).toBe(1);
      expect(shown.rows[13]!.tools).toHaveLength(1);
      expect(shown).toMatchObject({ draft: "", outgoing: [] });
      expect(starts(text)).toBe(1);
      expect(wire.sends().filter((s) => s.text === text)).toHaveLength(1);

      // The approval is still one card, and one answer settles it.
      await openFromSessions(run, a.page, pending);
      await a.page.locator("[data-approval-card]").waitFor();
      expect(await a.page.locator("[data-approval-card]").count()).toBe(1);
      expect(answers.has(approve)).toBe(false);
      await press(run, button(a.page, "Allow"));
      await untilCondition(() => answers.get(approve) === "allow", "the one answer");
      await a.page.getByText("Sealed: Seal the hatches.").first().waitFor();
      expect(await a.page.locator("[data-approval-card]").count()).toBe(0);
      const sealed = joined(await settled(a.page, pending)).rows;
      expect(sealed.map((r) => [r.role, r.content])).toEqual([
        ["user", approve],
        ["assistant", "Sealed: Seal the hatches."],
      ]);
      expect(sealed[1]!.tools).toMatchObject([{ name: "Bash", output: "Ears sealed." }]);
      expect((await sendsOf(a.page)).map(([, state]) => state)).toEqual(["accepted"]);
    });
  }, 180_000);
});
