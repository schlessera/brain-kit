import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import { until } from "../../../tests/helpers/until.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { createOutgoing } from "../src/lib/composer-send.js";
import {
  createLocalWork,
  lostPhotos,
  takeLostPhotos,
  type LocalWork,
} from "../src/lib/local-work.js";
import {
  PartitionRefusedError,
  type LocalPartitions,
  type PartitionWrite,
} from "../src/lib/local-partitions.js";

// What one device snapshot costs (#4746): a draft object already written is
// not serialized again, and a snapshot that moves only the work context is
// written without reading the stored drafts. Keyless: a root without a host,
// a structural partitions double (the non-browser lock path), and Odysseus's
// drafts.

const SCOPE = "root:snapshot";
const roots: BrainUiRoot[] = [];
const works: LocalWork[] = [];
afterEach(() => {
  for (const w of works.splice(0)) w.dispose();
  for (const r of roots.splice(0)) r.dispose();
});

type Mutate = { puts: string[]; deletes: string[] };

function partitionsDouble(seed: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(
    Object.entries(seed).map(([k, v]) => [k, structuredClone(v)]),
  );
  const calls = { write: 0, mutate: [] as Mutate[] };
  let gate: Promise<void> | null = null;
  let writeGate: Promise<void> | null = null;
  let refuse: ((changes: readonly PartitionWrite[]) => boolean) | null = null;
  const apply = (changes: readonly PartitionWrite[]) => {
    for (const c of changes) {
      if ("put" in c) data.set(c.put, structuredClone(c.value));
      else data.delete(c.delete);
    }
  };
  const rows = (prefix: string) =>
    [...data]
      .filter(([k]) => k.startsWith(prefix))
      .map(([key, value]) => ({ key, value: structuredClone(value) }));
  const handle = {
    id: "account:odysseus",
    async get(key: string) {
      return structuredClone(data.get(key));
    },
    async list(prefix: string) {
      return rows(prefix);
    },
    async put(key: string, value: unknown) {
      calls.write++;
      apply([{ put: key, value }]);
    },
    async write(changes: readonly PartitionWrite[], signal?: AbortSignal) {
      calls.write++;
      const open = writeGate;
      if (open) {
        writeGate = null;
        await open;
      }
      // As the partition does: an aborted signal aborts the native transaction before it commits.
      if (signal?.aborted) throw new DOMException("IndexedDB write aborted", "AbortError");
      apply(changes);
    },
    async mutate<T>(
      prefix: string,
      update: (rows: Array<{ key: string; value: unknown }>) => {
        changes: readonly PartitionWrite[];
        result: T;
      },
    ) {
      const { changes, result } = update(rows(prefix));
      if (refuse?.(changes)) {
        refuse = null;
        throw new DOMException("The device refused the write", "UnknownError");
      }
      const open = gate;
      if (open) {
        gate = null;
        await open;
      }
      calls.mutate.push({
        puts: changes.flatMap((c) => ("put" in c ? [c.put] : [])),
        deletes: changes.flatMap((c) => ("delete" in c ? [c.delete] : [])),
      });
      apply(changes);
      return result;
    },
  };
  const partitions = { open: () => handle } as unknown as LocalPartitions;
  return {
    data,
    calls,
    partitions,
    /** Holds the next mutate after its callback ran, until the returned function is called. */
    /** Refuses the next mutate whose planned changes match, once. */
    refuseNextMutate(match: (changes: readonly PartitionWrite[]) => boolean) {
      refuse = match;
    },
    holdNextMutate() {
      let release!: () => void;
      gate = new Promise<void>((r) => {
        release = r;
      });
      return release;
    },
    /** Holds the next write before its transaction commits, until the returned function is called. */
    holdNextWrite() {
      let release!: () => void;
      writeGate = new Promise<void>((r) => {
        release = r;
      });
      return release;
    },
  };
}

/** The chats the host still has. */
let chats: string[] = [];

async function harness(
  seed?: Record<string, unknown>,
  options: Partial<Parameters<typeof createLocalWork>[0]> = {},
  /** What the owner did before the restore was through. */
  early: (r: BrainUiRoot) => void = () => {},
) {
  const r = createBrainUiRoot({
    storage: null,
    request: async (url) =>
      new URL(url, "http://localhost").pathname.endsWith("/sessions")
        ? Response.json({ sessions: chats.map((id) => ({ id })) })
        : Response.json({ error: "not found" }, { status: 404 }),
  });
  roots.push(r);
  r.stores.connection.setState({ accountKey: "odysseus" });
  // Only a host that has said who is signed in can say which chats there are.
  if (chats.length)
    r.connection.handleServerMessage({
      type: "server_hello",
      protocolRev: 5,
      principalKey: "odysseus",
      capabilities: { chatDeletion: true },
    });
  const double = partitionsDouble(seed);
  const work = createLocalWork({
    stores: r.stores,
    partitions: double.partitions,
    scope: SCOPE,
    tracks: () => [],
    watchTracks: () => () => {},
    ...options,
  });
  works.push(work);
  early(r);
  await work.restoring();
  return { r, work, ...double };
}

/** Counts JSON.stringify calls on a stored draft record, by draft id. */
function serializations() {
  const counts = new Map<string, number>();
  const real = JSON.stringify;
  const spy = spyOn(JSON, "stringify").mockImplementation(((value: unknown, ...rest: unknown[]) => {
    const v = value as { v?: unknown; draftId?: unknown; attachments?: unknown } | null;
    if (
      v &&
      typeof v === "object" &&
      v.v === 1 &&
      typeof v.draftId === "string" &&
      Array.isArray(v.attachments)
    )
      counts.set(v.draftId, (counts.get(v.draftId) ?? 0) + 1);
    return (real as (...args: unknown[]) => string)(value, ...rest);
  }) as typeof JSON.stringify);
  return {
    of: (id: string) => counts.get(id) ?? 0,
    reset: () => counts.clear(),
    restore: () => spy.mockRestore(),
  };
}

const draftKey = (id: string) => `${SCOPE}/draft/${id}`;

describe("a device snapshot", () => {
  test("serializes only the draft that was edited; an unchanged draft object is not serialized again", async () => {
    const { r, work, data } = await harness();
    const drafts = r.stores.drafts.getState();
    const a = drafts.idFor("odysseus-sirens"),
      b = drafts.idFor("odysseus-cyclops");
    drafts.edit(a, "odysseus-sirens", { text: "Wax for the crew" });
    drafts.edit(b, "odysseus-cyclops", { text: "Nobody is my name" });
    await work.snapshotNow();
    expect((data.get(draftKey(b)) as { text: string }).text).toBe("Nobody is my name");
    const count = serializations();
    try {
      r.stores.drafts
        .getState()
        .edit(a, "odysseus-sirens", { text: "Wax for the crew, rope for me" });
      await work.snapshotNow();
      expect(count.of(b)).toBe(0);
      expect(count.of(a)).toBeGreaterThan(0);
    } finally {
      count.restore();
    }
    expect((data.get(draftKey(a)) as { text: string }).text).toBe("Wax for the crew, rope for me");
  });

  test("a change to the work context alone is written with write, reading and serializing no draft", async () => {
    const { r, work, calls } = await harness();
    const drafts = r.stores.drafts.getState();
    const a = drafts.idFor("odysseus-sirens");
    drafts.edit(a, "odysseus-sirens", { text: "Wax for the crew" });
    await work.snapshotNow();
    const before = { write: calls.write, mutate: calls.mutate.length };
    const count = serializations();
    try {
      r.stores.voice.getState().setReviewText("Bind me to the mast");
      await work.snapshotNow();
      expect(count.of(a)).toBe(0);
    } finally {
      count.restore();
    }
    expect(calls.mutate.length - before.mutate).toBe(0);
    expect(calls.write - before.write).toBe(1);
  });

  // #4891: write has no callback inside the transaction, so the check that
  // the draft path makes there is the abort that lock() and dispose() send.
  for (const end of ["lock", "dispose"] as const)
    test(`${end}() during a held context-only write leaves the context unwritten and refuses the flush`, async () => {
      const { r, work, data, calls, holdNextWrite } = await harness();
      const drafts = r.stores.drafts.getState();
      const a = drafts.idFor("odysseus-sirens");
      drafts.edit(a, "odysseus-sirens", { text: "Wax for the crew" });
      await work.snapshotNow();
      const context = () =>
        (data.get(`${SCOPE}/context`) as { reviewText?: string } | undefined)?.reviewText;
      const before = { write: calls.write, mutate: calls.mutate.length, context: context() };
      const release = holdNextWrite();
      r.stores.voice.getState().setReviewText("Bind me to the mast");
      const snapshot = work.snapshotNow();
      snapshot.catch(() => {});
      await Bun.sleep(0);
      expect(calls.write - before.write).toBe(1);
      work[end]();
      release();
      await expect(snapshot).rejects.toBeInstanceOf(PartitionRefusedError);
      expect(context()).toBe(before.context);
      expect(context()).not.toBe("Bind me to the mast");
      expect(calls.mutate.length - before.mutate).toBe(0);
    });

  test("a draft read back from the device is compared by content on its first snapshot", async () => {
    const id = "draft-ithaca";
    const stored = {
      v: 1,
      draftId: id,
      sessionId: "odysseus-ithaca",
      text: "Home at last",
      attachments: [],
      editedAt: 1,
      host: null,
      deviceRevision: 3,
    };
    const { r, work, data } = await harness({ [draftKey(id)]: stored });
    expect(
      r.stores.drafts.getState().drafts[id],
      "no publication before the first handshake",
    ).toBeUndefined();
    r.connection.handleServerMessage({ type: "server_hello", protocolRev: 5, capabilities: {} });
    await new Promise((resolve) => setImmediate(resolve));
    expect(r.stores.drafts.getState().drafts[id]?.text).toBe("Home at last");
    const count = serializations();
    try {
      r.stores.voice.getState().setReviewText("Penelope waits");
      await work.snapshotNow();
      expect(count.of(id)).toBeGreaterThan(0);
      expect((data.get(draftKey(id)) as { text: string }).text).toBe("Home at last");
      // Written from this object now: the next snapshot does not serialize it.
      count.reset();
      r.stores.voice.getState().setReviewText("Penelope weaves");
      await work.snapshotNow();
      expect(count.of(id)).toBe(0);
    } finally {
      count.restore();
    }
  });

  test("a draft edited while a snapshot commits is written by the next one", async () => {
    const { r, work, data, holdNextMutate } = await harness();
    const drafts = r.stores.drafts.getState();
    const a = drafts.idFor("odysseus-sirens");
    drafts.edit(a, "odysseus-sirens", { text: "Row" });
    const release = holdNextMutate();
    const snapshot = work.snapshotNow();
    await Bun.sleep(0);
    r.stores.drafts.getState().edit(a, "odysseus-sirens", { text: "Row past the Sirens" });
    release();
    await snapshot;
    await work.snapshotNow();
    expect((data.get(draftKey(a)) as { text: string }).text).toBe("Row past the Sirens");
  });

  test("an accepted transcript writes its draft record and its receipt in one mutate", async () => {
    const { r, work, calls, data } = await harness();
    const drafts = r.stores.drafts.getState();
    const a = drafts.idFor("odysseus-sirens");
    drafts.edit(a, "odysseus-sirens", { text: "Notes:" });
    await work.snapshotNow();
    calls.mutate.length = 0;
    await work.addTranscript("rec-sirens", "The song was sweet", a, "odysseus-sirens");
    const withReceipt = calls.mutate.filter((m) =>
      m.puts.includes("recording:accepted:rec-sirens"),
    );
    expect(withReceipt.length).toBeGreaterThan(0);
    for (const m of withReceipt) expect(m.puts).toContain(draftKey(a));
    expect((data.get("recording:accepted:rec-sirens") as { finalized: boolean }).finalized).toBe(
      true,
    );
    expect((data.get(draftKey(a)) as { text: string }).text).toContain("The song was sweet");
  });

  test("a retried acceptance whose draft object was already written still writes the record with its receipt", async () => {
    const { r, work, calls, data, refuseNextMutate } = await harness();
    const drafts = r.stores.drafts.getState();
    const a = drafts.idFor("odysseus-sirens");
    drafts.edit(a, "odysseus-sirens", { text: "Notes:" });
    await work.snapshotNow();
    const finalizing = (changes: readonly PartitionWrite[]) =>
      changes.some(
        (c) =>
          "put" in c &&
          c.put === "recording:accepted:rec-sirens" &&
          (c.value as { finalized?: boolean }).finalized === true,
      );
    refuseNextMutate(finalizing);
    await expect(
      work.addTranscript("rec-sirens", "The song was sweet", a, "odysseus-sirens"),
    ).rejects.toThrow();
    expect((data.get("recording:accepted:rec-sirens") as { finalized: boolean }).finalized).toBe(
      false,
    );
    // An ordinary snapshot writes the live draft: the retry finalizes with that same object.
    await work.snapshotNow();
    const live = r.stores.drafts.getState().drafts[a];
    expect((data.get(draftKey(a)) as { text: string }).text).toBe(live!.text);
    calls.mutate.length = 0;
    await work.addTranscript("rec-sirens", "The song was sweet", a, "odysseus-sirens");
    expect(r.stores.drafts.getState().drafts[a]).toBe(live);
    const final = calls.mutate.filter((m) => m.puts.includes("recording:accepted:rec-sirens"));
    expect(final).toHaveLength(1);
    expect(final[0]!.puts).toContain(draftKey(a));
    expect((data.get("recording:accepted:rec-sirens") as { finalized: boolean }).finalized).toBe(
      true,
    );
  });
});

describe("a warm resume after a sign-out", () => {
  // #5412: the sign-out's reset gives the new-chat view a new id. The saved
  // context names the one it had, so the empty new-chat composer is matched
  // as the same view: its caret and focus come back as they did before.
  test("an empty new-chat composer gets its caret and focus back under the new-chat view's new id (#5412)", async () => {
    const { r, work, data } = await harness();
    const before = r.stores.drafts.getState().idFor(null);
    data.set(`${SCOPE}/context`, {
      v: 1,
      sessionId: null,
      draftId: before,
      selectionStart: 0,
      selectionEnd: 0,
      focusId: "composer",
      scroll: null,
      reviewText: "",
      tracks: [],
    });
    // As the auth lock does at sign-out (`dropContext`), then a sign-in.
    work.lock();
    r.stores.drafts.getState().release();
    r.stores.drafts.setState(r.stores.drafts.getInitialState(), true);
    const after = r.stores.drafts.getState().idFor(null);
    expect(after, "the reset gave the new-chat view a new id").not.toBe(before);
    expect(await work.resume()).toBe(true);
    expect(r.stores.drafts.getState().idFor(null), "the old id is not reopened").toBe(after);
    expect(
      work.restore.getState().selection,
      "the caret goes back into the new-chat composer",
    ).toEqual({ draftId: after, start: 0, end: 0 });
    expect(work.restore.getState().focusId, "and so does focus").toBe("composer");
  });

  test("a reload is not a resume: the new page's new-chat composer takes no caret saved under another id (#5412)", async () => {
    const { r, work } = await harness({
      [`${SCOPE}/context`]: {
        v: 1,
        sessionId: null,
        draftId: "draft-ithaca-earlier-page",
        selectionStart: 0,
        selectionEnd: 0,
        focusId: "composer",
        scroll: null,
        reviewText: "",
        tracks: [],
      },
    });
    expect(r.stores.drafts.getState().idFor(null)).not.toBe("draft-ithaca-earlier-page");
    expect(
      work.restore.getState().selection,
      "a cold restore keeps matching by id, as before",
    ).toBeNull();
    expect(work.restore.getState().focusId).toBeNull();
  });

  test("a new chat typed in before the resume keeps its own caret (#5412)", async () => {
    const { r, work, data } = await harness();
    const before = r.stores.drafts.getState().idFor(null);
    data.set(`${SCOPE}/context`, {
      v: 1,
      sessionId: null,
      draftId: before,
      selectionStart: 0,
      selectionEnd: 0,
      focusId: "composer",
      scroll: null,
      reviewText: "",
      tracks: [],
    });
    work.lock();
    r.stores.drafts.getState().release();
    r.stores.drafts.setState(r.stores.drafts.getInitialState(), true);
    const after = r.stores.drafts.getState().idFor(null);
    r.stores.drafts.getState().edit(after, null, { text: "Which harbour is safest?" });
    expect(await work.resume()).toBe(true);
    expect(
      work.restore.getState().selection,
      "the saved caret is not put into words it never saw",
    ).toBeNull();
    expect(work.restore.getState().focusId).toBeNull();
  });

  test("ephemeral React useId() targets are never saved or restored, and open dialogs are not stolen from", async () => {
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevRaf = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
    const focused: string[] = [];
    const elements = new Map<
      string,
      { id: string; matches(): boolean; closest(): null; focus(): void }
    >();
    const makeEl = (id: string) => ({
      id,
      matches: () => false,
      closest: () => null,
      focus: () => {
        focused.push(id);
      },
    });
    for (const id of ["_r_9_", ":r9:", "«r9»", "nav-search"]) elements.set(id, makeEl(id));
    let activeElement: ReturnType<typeof makeEl> | null = elements.get("_r_9_")!;
    let dialogOpen = false;
    const rafQueue: FrameRequestCallback[] = [];
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      writable: true,
      value: {
        body: {},
        visibilityState: "visible",
        addEventListener: () => {},
        removeEventListener: () => {},
        get activeElement() {
          return activeElement;
        },
        getElementById: (id: string) => elements.get(id) ?? null,
        querySelector: (selector: string) =>
          selector === "dialog[open]" && dialogOpen ? {} : null,
      },
    });
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      configurable: true,
      writable: true,
      value: (cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
    });
    try {
      // 1. Snapshot drops React useId() ids (`_r_9_`, `:r9:`, `«r9»`) and keeps semantic ids.
      const { work, data } = await harness();
      for (const ephemeral of ["_r_9_", ":r9:", "«r9»"]) {
        activeElement = elements.get(ephemeral)!;
        await work.snapshotNow();
        const saved = data.get(`${SCOPE}/context`) as { focusId: string | null };
        expect(saved.focusId, `ephemeral ${ephemeral} is not persisted`).toBeNull();
      }
      activeElement = elements.get("nav-search")!;
      await work.snapshotNow();
      expect((data.get(`${SCOPE}/context`) as { focusId: string | null }).focusId).toBe(
        "id:nav-search",
      );

      // 2. Restore never focuses a previously saved React useId() even if the id matches a mounted element.
      rafQueue.length = 0;
      focused.length = 0;
      await harness({
        [`${SCOPE}/context`]: {
          v: 1,
          sessionId: null,
          draftId: "draft-1",
          selectionStart: null,
          selectionEnd: null,
          focusId: "id:_r_9_",
          scroll: null,
          reviewText: "",
          tracks: [],
        },
      });
      while (rafQueue.length) rafQueue.shift()!(0);
      expect(focused, "ephemeral React id is never focused on restore").toEqual([]);

      // 3. Restore cancels instead of stealing focus while a modal dialog is open.
      dialogOpen = true;
      rafQueue.length = 0;
      focused.length = 0;
      const modalHarness = await harness({
        [`${SCOPE}/context`]: {
          v: 1,
          sessionId: null,
          draftId: "draft-2",
          selectionStart: null,
          selectionEnd: null,
          focusId: "id:nav-search",
          scroll: null,
          reviewText: "",
          tracks: [],
        },
      });
      while (rafQueue.length) rafQueue.shift()!(0);
      expect(focused, "open modal dialog keeps its own focus").toEqual([]);
      expect(modalHarness.work.restore.getState().focusId).toBeNull();

      // 4. Without an open modal dialog, semantic id restores normally.
      dialogOpen = false;
      rafQueue.length = 0;
      focused.length = 0;
      await harness({
        [`${SCOPE}/context`]: {
          v: 1,
          sessionId: null,
          draftId: "draft-3",
          selectionStart: null,
          selectionEnd: null,
          focusId: "id:nav-search",
          scroll: null,
          reviewText: "",
          tracks: [],
        },
      });
      while (rafQueue.length) rafQueue.shift()!(0);
      expect(focused, "semantic id restores when no modal dialog is open").toEqual(["nav-search"]);
    } finally {
      if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
      else Reflect.deleteProperty(globalThis, "document");
      if (prevRaf) Object.defineProperty(globalThis, "requestAnimationFrame", prevRaf);
      else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
    }
  });
});

for (const edited of [false, true])
  test(
    "a delayed positive lifecycle check restores a held saved draft and respects newer edits: " +
      edited,
    async () => {
      const id = "draft-ithaca";
      const session = "odysseus-ithaca";
      let listed = false;
      const r = createBrainUiRoot({
        storage: null,
        request: async (url) =>
          url.endsWith("/" + session)
            ? Response.json({ id: session, messages: [] })
            : Response.json({ sessions: listed ? [{ id: session }] : [] }),
      });
      roots.push(r);
      r.stores.connection.setState({ accountKey: "odysseus" });
      r.connection.handleServerMessage({
        type: "server_hello",
        protocolRev: 5,
        principalKey: "odysseus",
        capabilities: { chatDeletion: true },
      });
      const stored = {
        v: 1,
        draftId: id,
        sessionId: session,
        text: "Home at last",
        attachments: [],
        editedAt: 1,
        host: null,
        deviceRevision: 3,
      };
      const { partitions, data } = partitionsDouble({ [draftKey(id)]: stored });
      const work = createLocalWork({
        stores: r.stores,
        partitions,
        scope: SCOPE,
        tracks: () => [],
        watchTracks: () => () => {},
      });
      works.push(work);
      await work.restoring();
      const { deletions, drafts } = r.stores;
      expect(deletions.getState().validating.has(session)).toBe(true);
      expect(drafts.getState().drafts[id]).toBeUndefined();
      if (edited)
        drafts
          .getState()
          .edit(drafts.getState().idFor(session), session, { text: "Penelope waits" });
      listed = true;
      await deletions.validate([session]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(deletions.getState().validating.has(session)).toBe(false);
      expect(
        drafts.getState().drafts[drafts.getState().idFor(session)]?.text,
        "deferred device restoration",
      ).toBe(edited ? "Penelope waits" : "Home at last");
      await work.snapshotNow();
      expect((data.get(draftKey(id)) as { text: string }).text).toBe("Home at last");
    },
  );

for (const edited of [false, true])
  test(`a tab's own version of a draft returns once its chat is checked, never over newer words: ${edited}`, async () => {
    const session = "odysseus-ithaca";
    const row = (draftId: string, text: string, more: object) => ({
      [draftKey(draftId)]: {
        v: 1,
        draftId,
        sessionId: session,
        text,
        attachments: [],
        editedAt: 1,
        host: null,
        deviceRevision: 1,
        ...more,
      },
    });
    const { partitions, data } = partitionsDouble({
      ...row("d-weave", "Penelope keeps the committed weave", {}),
      ...row("d-voyage", "Telemachus keeps his own voyage", {
        sessionId: null,
        deviceConflict: { otherId: "d-weave", sessionId: session },
      }),
      [SCOPE + "/context"]: {
        v: 1,
        sessionId: session,
        draftId: "d-voyage",
        reviewText: "",
        tracks: [],
      },
    });
    const list = Promise.withResolvers<Response>();
    const r = createBrainUiRoot({ storage: null, request: async () => list.promise });
    roots.push(r);
    const { connection, chat, deletions, drafts } = r.stores;
    connection.setState({ accountKey: "odysseus" });
    chat.getState().setActiveSession(session);
    const work = createLocalWork({
      stores: r.stores,
      partitions,
      scope: SCOPE,
      tracks: () => [],
      watchTracks: () => () => {},
    });
    works.push(work);
    await work.restoring();
    expect(deletions.getState().validating.has(session)).toBe(true);
    deletions.hello({
      type: "server_hello",
      protocolRev: 5,
      principalKey: "odysseus",
      capabilities: { chatDeletion: true },
    });
    const inView = () => {
      const now = drafts.getState();
      return now.drafts[now.idFor(session)]?.text;
    };
    if (edited)
      drafts.getState().edit(drafts.getState().idFor(session), session, { text: "Circe calls" });
    list.resolve(Response.json({ sessions: [{ id: session }] }));
    await new Promise((resolve) => setImmediate(resolve));
    await work.snapshotNow();
    expect(inView(), "THIS_TABS_OWN_VERSION").toBe(
      edited ? "Circe calls" : "Telemachus keeps his own voyage",
    );
    if (!edited)
      expect(data.get(SCOPE + "/context"), "STILL_THIS_TABS_VERSION").toMatchObject({
        draftId: "d-voyage",
      });
    for (const [id, text] of [
      ["d-weave", "Penelope keeps the committed weave"],
      ["d-voyage", "Telemachus keeps his own voyage"],
    ])
      expect(data.get(draftKey(id!)), "BOTH_VERSIONS_KEPT").toMatchObject({ text });
  });

test("retirement during a divergent device commit publishes neither version", async () => {
  const { r, work, data, holdNextMutate } = await harness();
  const { drafts } = r.stores;
  const session = "ithaca";
  const id = drafts.getState().idFor(session);
  const control = drafts.getState().idFor("pylos");
  drafts.getState().edit(id, session, { text: "Odysseus ties the mast" });
  drafts.getState().edit(control, "pylos", { text: "Penelope waits" });
  await work.snapshotNow();
  const row = data.get(draftKey(id)) as { deviceRevision: number };
  data.set(draftKey(id), {
    ...row,
    text: "Check the sails",
    deviceRevision: row.deviceRevision + 1,
  });
  drafts.getState().edit(id, session, { text: "Inspect the oars" });
  const release = holdNextMutate();
  const committing = work.snapshotNow();
  await new Promise((resolve) => setImmediate(resolve));
  r.connection.handleServerMessage({
    type: "chat_retired",
    sessionId: session,
    historyOwnerIds: [],
    generation: 2,
  });
  work.retire!(session);
  const seen: string[] = [];
  const off = drafts.subscribe((s) => {
    for (const d of Object.values(s.drafts)) if (d.draftId !== control) seen.push(d.text);
  });
  release();
  await committing;
  await work.snapshotNow();
  off();
  expect(seen, "no device branch or original after retirement").toEqual([]);
  expect(Object.values(drafts.getState().drafts).map((d) => d.text)).toEqual(["Penelope waits"]);
  expect([...data.keys()].filter((k) => k.startsWith(SCOPE + "/draft/"))).toEqual([
    draftKey(control),
  ]);
});

for (const purge of [false, true])
  test(
    "warm resume preserves unrelated staged tracks after selected retirement, device purge " +
      purge,
    async () => {
      const r = createBrainUiRoot({ storage: null });
      roots.push(r);
      r.stores.connection.setState({ accountKey: "odysseus" });
      r.stores.deletions.legacy();
      const { partitions, data } = partitionsDouble();
      const restored: string[] = [];
      const work = createLocalWork({
        stores: r.stores,
        partitions,
        scope: SCOPE,
        tracks: () => [],
        watchTracks: () => () => {},
        restoreAllTracks: (views) => restored.push(...views.map((v) => v.key)),
      });
      works.push(work);
      await work.restoring();
      work.lock();
      data.set(SCOPE + "/context", {
        v: 1,
        sessionId: "ithaca",
        draftId: "d-oar",
        reviewText: "Tie the mast",
        tracks: [],
        selectionStart: 1,
        selectionEnd: 1,
        focusId: "composer",
        scroll: { anchor: "oars", offset: 1 },
        stagedTracks: [
          { key: "session:ithaca", tracks: [] },
          { key: "session:pylos", tracks: [] },
        ],
        uploading: [
          { draftId: "d-oar", sessionId: "ithaca", names: ["oar.txt"] },
          { draftId: "d-sail", sessionId: "pylos", names: ["sail.txt"] },
        ],
      });
      r.connection.handleServerMessage({
        type: "chat_retired",
        sessionId: "ithaca",
        historyOwnerIds: [],
        generation: 2,
      });
      if (purge) {
        work.retire!("ithaca");
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(await work.resume(), "a retired selection must not prevent same-account resume").toBe(
        true,
      );
      expect(restored).toEqual(["session:pylos"]);
      expect(r.stores.voice.getState().reviewText).toBe("");
      expect(work.restore.getState()).toMatchObject({
        selection: null,
        focusId: null,
        scroll: null,
      });
      if (purge) {
        const saved = data.get(SCOPE + "/context");
        expect(JSON.stringify(saved)).not.toContain("ithaca");
        expect(JSON.stringify(saved)).toContain("sail.txt");
        expect(JSON.stringify(saved)).not.toContain("oar.txt");
      }
    },
  );

test("a recording accepted while its chat retires cannot republish its transcript", async () => {
  const { r, work, data, holdNextMutate } = await harness();
  const id = r.stores.drafts.getState().idFor("ithaca");
  const release = holdNextMutate();
  const accepting = work.addTranscript("sail", "Check the sails", id, "ithaca");
  await new Promise((resolve) => setImmediate(resolve));
  r.connection.handleServerMessage({
    type: "chat_retired",
    sessionId: "ithaca",
    historyOwnerIds: [],
    generation: 2,
  });
  work.retire!("ithaca");
  release();
  await expect(accepting).rejects.toBeInstanceOf(PartitionRefusedError);
  await work.snapshotNow();
  expect(r.stores.drafts.getState().drafts[id]).toBeUndefined();
  expect(data.has(draftKey(id))).toBe(false);
  expect(data.get("recording:accepted:sail")).not.toMatchObject({ finalized: true });
});

test("cold restore reports an unrelated interrupted upload beside an unverified selection", async () => {
  const { r, work } = await harness({
    [SCOPE + "/context"]: {
      v: 1,
      sessionId: "ithaca",
      draftId: "d-oar",
      reviewText: "Tie the mast",
      tracks: [],
      uploading: [
        { draftId: "d-oar", sessionId: "ithaca", names: ["oar.txt"] },
        { draftId: "d-sail", sessionId: null, names: ["sail.txt"] },
      ],
    },
  });
  expect(r.stores.deletions.getState().validating.has("ithaca")).toBe(true);
  expect(
    work.restore.getState().uploads,
    "an uncertain selection does not hide another upload notice",
  ).toEqual([{ draftId: "d-sail", sessionId: null, names: ["sail.txt"] }]);
  expect(r.stores.voice.getState().reviewText).toBe("");
});

for (const outcome of ["live", "navigated", "edited", "retired", "login change"] as const)
  test("context waits for validation after an early restore – " + outcome, async () => {
    const sessionId = "ithaca";
    const draftId = "d-oar";
    const reviewText = "Tie the mast";
    const scroll = { anchor: "oar", offset: 14 };
    const stored = {
      v: 1,
      sessionId,
      draftId,
      selectionStart: 2,
      selectionEnd: 5,
      focusId: "composer",
      scroll,
      reviewText,
      tracks: [],
      uploading: [
        { sessionId, draftId, names: ["oar.txt"] },
        { sessionId: null, draftId: "sail", names: ["sail.txt"] },
      ],
    };
    const list = Promise.withResolvers<Response>();
    const r = createBrainUiRoot({ storage: null, request: async () => list.promise });
    roots.push(r);
    const { deletions, voice, chat, connection } = r.stores;
    connection.setState({ accountKey: "odysseus" });
    chat.getState().setActiveSession(sessionId);
    const { data, partitions } = partitionsDouble({
      [draftKey(draftId)]: {
        v: 1,
        sessionId,
        draftId,
        text: "The mast",
        attachments: [],
        editedAt: 1,
        host: null,
        deviceRevision: 1,
      },
      [SCOPE + "/context"]: stored,
    });
    const work = createLocalWork({
      stores: r.stores,
      partitions,
      scope: SCOPE,
      tracks: () => [],
      watchTracks: () => () => {},
    });
    works.push(work);
    await work.restoring();
    expect(deletions.getState().validating.has(sessionId)).toBe(true);
    expect(voice.getState().reviewText).toBe("");
    expect(work.restore.getState().uploads?.map((u) => u.draftId)).toEqual(["sail"]);
    await work.snapshotNow();
    const snapshot = data.get(SCOPE + "/context");
    const hello = (principalKey: string) =>
      deletions.hello({
        type: "server_hello",
        protocolRev: 5,
        principalKey,
        capabilities: { chatDeletion: true },
      });
    hello("odysseus");
    if (outcome === "edited") {
      const drafts = r.stores.drafts.getState();
      drafts.edit(drafts.idFor(sessionId), sessionId, { text: "Penelope waits" });
    }
    if (outcome === "navigated") {
      chat.getState().setActiveSession("pylos");
      voice.getState().setReviewText("A different course");
    }
    if (outcome === "retired") {
      deletions.retire({ sessionId, historyOwnerIds: [] });
      work.retire!(sessionId);
    }
    if (outcome === "login change") hello("telemachus");
    expect(voice.getState().reviewText).not.toBe(reviewText);
    list.resolve(Response.json({ sessions: [{ id: sessionId }] }));
    await new Promise((resolve) => setImmediate(resolve));
    await work.snapshotNow();
    if (outcome === "live") {
      expect(voice.getState().reviewText, "recover pending voice review after hello").toBe(
        reviewText,
      );
      expect(snapshot, "a snapshot must preserve the deferred context").toMatchObject(stored);
      expect(work.restore.getState()).toMatchObject({
        selection: { draftId, start: 2, end: 5 },
        focusId: "composer",
        scroll: { sessionId, ...scroll },
      });
      expect(
        work.restore
          .getState()
          .uploads?.map((u) => u.draftId)
          .sort(),
      ).toEqual([draftId, "sail"]);
      expect(data.get(SCOPE + "/context")).toMatchObject({ reviewText });
    } else {
      expect(voice.getState().reviewText).toBe(outcome === "navigated" ? "A different course" : "");
      expect(work.restore.getState().selection).toBeNull();
      expect(work.restore.getState().scroll).toBeNull();
      expect(work.restore.getState().focusId).toBeNull();
      if (outcome === "retired")
        expect(JSON.stringify(data.get(SCOPE + "/context"))).not.toContain(reviewText);
    }
  });

// The save of an accepted first message reached the host before its bind did,
// so only this device knows which chat the draft now belongs to.
test.each(["kept", "deleted"] as const)(
  "the host's unbound copy waits for the device copy whose chat is being checked: %s",
  async (outcome) => {
    const draftId = "d-ithaca";
    const sessionId = "ithaca";
    const remote = {
      draftId,
      sessionId: null,
      text: "The harbour fees",
      revision: 2,
      updatedAt: 2,
      attachments: [],
    };
    const check = Promise.withResolvers<Response>();
    const saved: string[] = [];
    let lists = 0;
    const r = createBrainUiRoot({
      storage: null,
      request: async (url, init) => {
        if (url.includes("/sessions?")) return check.promise;
        if (url.includes("/drafts") && (!init?.method || init.method === "GET")) {
          lists++;
          const { text, attachments: _none, ...summary } = remote;
          return Response.json({
            drafts: [{ ...summary, preview: text, attachmentCount: 0 }],
            draftCount: 1,
            bodies: [remote],
            omittedDraftIds: [],
          });
        }
        if (init?.method === "PUT") saved.push(url);
        return new Response(null, { status: 503 });
      },
    });
    roots.push(r);
    r.stores.connection.setState({ accountKey: "odysseus" });
    const { partitions } = partitionsDouble({
      [draftKey(draftId)]: {
        v: 1,
        sessionId,
        draftId,
        text: "The harbour fees",
        attachments: [],
        editedAt: 2,
        host: { revision: 1, updatedAt: 1, clean: false },
        bind: { sessionId, requestId: "r-harbour" },
        deviceRevision: 1,
      },
    });
    r.localWork = createLocalWork({
      stores: r.stores,
      partitions,
      scope: SCOPE,
      tracks: () => [],
      watchTracks: () => () => {},
    });
    const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
    const held = () => r.stores.drafts.getState().drafts[draftId];
    try {
      await r.localWork.restoring();
      r.stores.connection.setState({ wsStatus: "connected" });
      r.connection.handleServerMessage({
        type: "server_hello",
        protocolRev: 5,
        principalKey: "odysseus",
        capabilities: { chatDeletion: true, sessionDrafts: true },
      });
      await settled();
      expect(lists, "the host's copy was read").toBe(1);
      expect(held(), "HOST_COPY_WAITS").toBeUndefined();
      if (outcome === "kept") {
        check.resolve(Response.json({ sessions: [{ id: sessionId }] }));
        await settled();
        expect(held(), "OWED_BIND_KEPT").toMatchObject({ sessionId, bind: { sessionId } });
        expect(Object.keys(r.stores.drafts.getState().drafts)).toEqual([draftId]);
        return;
      }
      r.connection.handleServerMessage({
        type: "chat_retired",
        sessionId,
        historyOwnerIds: [],
        generation: 2,
      });
      await settled();
      // The host never tied this copy to the chat, so its words stay.
      expect(held(), "HOST_COPY_RETURNS").toMatchObject({
        sessionId: null,
        text: "The harbour fees",
      });
      r.stores.drafts.getState().edit(draftId, null, { text: "The harbour fees at dawn" });
      await until(() => saved.length > 0, "SAVED_AGAIN");
    } finally {
      check.resolve(Response.json({ sessions: [] }));
    }
  },
);

test.each([
  ["read on its own", "read"],
  ["sent with the list", "list"],
  ["sent with the list before the check answers", "early"],
] as const)(
  "the host's older draft cannot overtake the device read released by validation: %s",
  async (_name, sent) => {
    const draftId = "d-ithaca";
    const sessionId = "ithaca";
    const remote = {
      draftId,
      sessionId,
      text: "The old course",
      revision: 1,
      updatedAt: 1,
      attachments: [],
    };
    const hostRead = Promise.withResolvers<Response>();
    const check = Promise.withResolvers<Response>();
    const device = Promise.withResolvers<void>();
    let readingHost = false;
    let readingDevice = false;
    const r = createBrainUiRoot({
      storage: null,
      request: async (url, init) => {
        if (url.includes("/sessions?")) return check.promise;
        if (url.endsWith("/drafts?include=body")) {
          const drafts = [
            {
              draftId,
              sessionId,
              preview: remote.text,
              revision: 1,
              updatedAt: 1,
              attachmentCount: 0,
            },
          ];
          if (sent === "read")
            return Response.json({ drafts, draftCount: 1, bodies: [], omittedDraftIds: [draftId] });
          readingHost = true;
          if (sent === "list") await hostRead.promise;
          return Response.json({ drafts, draftCount: 1, bodies: [remote], omittedDraftIds: [] });
        }
        if (url.endsWith("/drafts/" + draftId) && (!init?.method || init.method === "GET")) {
          readingHost = true;
          return hostRead.promise;
        }
        return new Response(null, { status: 503 });
      },
    });
    roots.push(r);
    r.stores.connection.setState({ accountKey: "odysseus" });
    r.stores.chat.getState().setActiveSession(sessionId);
    const { partitions } = partitionsDouble({
      [draftKey(draftId)]: {
        v: 1,
        sessionId,
        draftId,
        text: "A new course",
        attachments: [],
        editedAt: 2,
        host: { revision: 1, updatedAt: 1, clean: false },
        deviceRevision: 1,
      },
    });
    const partition = partitions.open("account:odysseus");
    const get = partition.get.bind(partition);
    partition.get = async (key) => {
      if (key === draftKey(draftId)) {
        readingDevice = true;
        await device.promise;
      }
      return get(key);
    };
    r.localWork = createLocalWork({
      stores: r.stores,
      partitions,
      scope: SCOPE,
      tracks: () => [],
      watchTracks: () => () => {},
    });
    try {
      await r.localWork.restoring();
      r.stores.connection.setState({ wsStatus: "connected" });
      r.connection.handleServerMessage({
        type: "server_hello",
        protocolRev: 5,
        principalKey: "odysseus",
        capabilities: { chatDeletion: true, sessionDrafts: true },
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(readingHost).toBe(true);
      expect(r.stores.drafts.getState().drafts[draftId], "wait for the check").toBeUndefined();
      check.resolve(Response.json({ sessions: [{ id: sessionId }] }));
      await new Promise((resolve) => setImmediate(resolve));
      expect(readingDevice).toBe(true);
      hostRead.resolve(Response.json(remote));
      await new Promise((resolve) => setImmediate(resolve));
      expect(
        r.stores.drafts.getState().drafts[draftId],
        "wait for the validated device read",
      ).toBeUndefined();
      device.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      expect(r.stores.drafts.getState().drafts[draftId]?.text).toBe("A new course");
    } finally {
      device.resolve();
      hostRead.resolve(Response.json(remote));
      check.resolve(Response.json({ sessions: [] }));
    }
  },
);

describe("a login change before its account is known", () => {
  const texts = (data: Map<string, unknown>) =>
    [...data]
      .filter(([k]) => k.startsWith(`${SCOPE}/draft/`))
      .map(([, v]) => (v as { text: string }).text)
      .sort();
  async function change() {
    const h = await harness();
    const drafts = () => h.r.stores.drafts.getState();
    const mine = drafts().fresh;
    drafts().edit(mine, null, { text: "Wax for" });
    await h.work.snapshotNow();
    // Typed while the socket was away: the debounced write has not run.
    drafts().edit(mine, null, { text: "Wax for the crew" });
    h.work.loginChanged?.();
    drafts().switchLogin("odysseus", "penelope", { account: "odysseus" });
    drafts().edit(drafts().fresh, null, { text: "Unpick the shroud" });
    return { ...h, drafts, mine };
  }

  test("keeps the first login's last words and never writes the next one's beside them", async () => {
    const { work, data } = await change();
    await expect(work.snapshotNow()).rejects.toBeInstanceOf(PartitionRefusedError);
    expect(texts(data)).toEqual(["Wax for the crew"]);
    expect(JSON.stringify([...data.values()])).not.toContain("shroud");
  });

  test("writes both once it is the same account", async () => {
    const { work, data, drafts } = await change();
    drafts().accountVerified("odysseus");
    await work.snapshotNow();
    expect(texts(data)).toEqual(["Unpick the shroud", "Wax for the crew"]);
  });
});

describe("photos the page closed on (#6585)", () => {
  beforeEach(() => {
    chats = ["odysseus-ithaca", "odysseus-aeaea"];
  });
  afterEach(() => {
    chats = [];
  });
  const LOST = { draftId: "draft-harbour", sessionId: "odysseus-ithaca", numbers: [13, 14] };

  test("their numbers are written while only this page has them, and not after", async () => {
    let photos = [LOST];
    const { work, data } = await harness({}, { photos: () => photos });
    const context = () => data.get(`${SCOPE}/context`) as { photos?: unknown } | undefined;
    await work.snapshotNow();
    expect(context()!.photos).toEqual([LOST]);
    photos = [];
    await work.snapshotNow();
    expect(context()!.photos).toBeUndefined();
  });

  test("a new one is written at once, so a page that goes right after the press can still name it", async () => {
    let photos: (typeof LOST)[] = [];
    let photosChanged = () => {};
    const { work, data, calls } = await harness(
      {},
      {
        photos: () => photos,
        watchPhotos: (fn) => {
          photosChanged = fn;
          return () => {};
        },
      },
    );
    await work.snapshotNow();
    /** Everything but a timer. */
    const settled = async () => {
      for (let i = 0; i < 50; i++) await Promise.resolve();
      return data.get(`${SCOPE}/context`);
    };
    photos = [{ ...LOST, numbers: [13] }];
    photosChanged();
    expect(await settled()).toMatchObject({ photos: [{ numbers: [13] }] });
    photos = [LOST];
    photosChanged();
    expect(await settled()).toMatchObject({ photos: [LOST] });
    // Its progress and its end can wait: the next page asks the host which ones it has.
    const written = calls.write + calls.mutate.length;
    photosChanged();
    photos = [];
    photosChanged();
    await settled();
    expect(calls.write + calls.mutate.length).toBe(written);
    expect(work.status.getState().pending).toBe(true);
  });

  test("the next page hands them to their draft, once", async () => {
    const first = await harness({}, { photos: () => [LOST] });
    await first.work.snapshotNow();
    const { work } = await harness(Object.fromEntries(first.data));
    expect(takeLostPhotos(work, "draft-aeaea", "odysseus-aeaea")).toBeUndefined();
    expect(takeLostPhotos(work, "draft-harbour", "odysseus-ithaca")).toEqual([13, 14]);
    expect(takeLostPhotos(work, "draft-harbour", "odysseus-ithaca")).toBeUndefined();
  });

  test("a chat that was deleted since then is not named", async () => {
    const first = await harness({}, { photos: () => [LOST] });
    await first.work.snapshotNow();
    chats = ["odysseus-aeaea"];
    const { r, work, data } = await harness(Object.fromEntries(first.data));
    expect(work.restore.getState().photos, "the host does not list the chat").toBeUndefined();
    r.stores.deletions.retire({ sessionId: LOST.sessionId, historyOwnerIds: [] });
    r.stores.voice.getState().setReviewText("Count the pigs.");
    await work.snapshotNow();
    expect(data.get(`${SCOPE}/context`), "nor written again").toMatchObject({
      reviewText: "Count the pigs.",
      photos: [],
    });
  });

  test("deleting the chat takes a note away that is on screen", async () => {
    const first = await harness({}, { photos: () => [LOST] });
    await first.work.snapshotNow();
    const { r, work } = await harness(Object.fromEntries(first.data));
    r.localWork = work;
    expect(work.restore.getState().photos).toEqual([LOST]);
    r.stores.deletions.retire({ sessionId: LOST.sessionId, historyOwnerIds: [] });
    expect(work.restore.getState().photos).toEqual([]);
  });

  test("a sign-in after an account lock names them as well", async () => {
    const { work } = await harness({}, { photos: () => [LOST] });
    await work.snapshotNow();
    work.lock();
    expect(work.restore.getState().photos).toEqual([]);
    expect(await work.resume()).toBe(true);
    expect(takeLostPhotos(work, "draft-harbour", "odysseus-ithaca")).toEqual([13, 14]);
  });

  test("a chat nobody has opened since still names them after another reload, until they were read", async () => {
    let page = await harness({}, { photos: () => [LOST] });
    await page.work.snapshotNow();
    for (let reload = 1; reload <= 2; reload++) {
      page = await harness(Object.fromEntries(page.data));
      page.r.stores.voice.getState().setReviewText(`Reload ${reload}`);
      await page.work.snapshotNow();
      expect(page.work.restore.getState().photos).toEqual([LOST]);
    }
    page = await harness(Object.fromEntries(page.data));
    await page.work.snapshotNow();
    expect(takeLostPhotos(page.work, "draft-harbour", "odysseus-ithaca")).toEqual([13, 14]);
    expect(page.work.status.getState().pending, "that they were read is written").toBe(true);
    await page.work.snapshotNow();
    const { work } = await harness(Object.fromEntries(page.data));
    expect(work.restore.getState().photos ?? []).toEqual([]);
  });

  test("the note goes with the message it was about, sent without them", async () => {
    const first = await harness({}, { photos: () => [LOST] });
    await first.work.snapshotNow();
    const { r, work, data } = await harness(Object.fromEntries(first.data));
    r.localWork = work;
    const { drafts } = r.stores;
    const send = (sessionId: string) => {
      const draftId = drafts.getState().idFor(sessionId);
      drafts.getState().edit(draftId, sessionId, { text: "The harbour is full." });
      createOutgoing(r, draftId, sessionId, { at: 0, source: "typed" });
    };
    send("odysseus-aeaea");
    expect(work.restore.getState().photos, "another chat's message").toEqual([LOST]);
    send("odysseus-ithaca");
    await work.snapshotNow();
    expect((data.get(`${SCOPE}/context`) as { photos?: unknown }).photos).toBeUndefined();
  });

  describe("of a new chat that was never stored", () => {
    const FIRST = { draftId: "draft-olive", sessionId: null, numbers: [1] };
    /** The first page: a new chat with its first photo on its way, and the chat on screen when it closes. */
    async function closed(onScreen: string | null = null) {
      const first = await harness({}, { photos: () => [FIRST] });
      first.r.stores.drafts.getState().openUnbound(FIRST.draftId);
      first.r.stores.chat.getState().setActiveSession(onScreen);
      await first.work.snapshotNow();
      return Object.fromEntries(first.data);
    }
    /** What the new-chat view names. */
    const named = ({ r, work }: Awaited<ReturnType<typeof harness>>) =>
      lostPhotos(work.restore.getState().photos, r.stores.drafts.getState().idFor(null), null);

    test("the next page's new chat goes on as that one and names them", async () => {
      const page = await harness(await closed());
      expect(page.r.stores.drafts.getState().idFor(null)).toBe(FIRST.draftId);
      expect(named(page)).toEqual([1]);
    });

    test("another login's new chat does not name them, and its own does once it is back", async () => {
      const page = await harness(await closed());
      const { r } = page;
      r.localWork = page.work;
      const hello = (principalKey: string) =>
        r.connection.handleServerMessage({
          type: "server_hello",
          protocolRev: 5,
          principalKey,
          capabilities: { chatDeletion: true },
        });
      hello("penelope");
      r.stores.drafts.getState().newChat();
      expect(named(page)).toBeUndefined();
      expect(page.work.restore.getState().photos, "they wait").toHaveLength(1);
      hello("odysseus");
      expect(named(page)).toEqual([1]);
    });

    test("New chat names them as well when the page closed on another chat", async () => {
      const page = await harness(await closed("odysseus-ithaca"));
      page.r.stores.chat.getState().clearMessages();
      expect(page.r.stores.drafts.getState().idFor(null)).not.toBe(FIRST.draftId);
      expect(named(page)).toEqual([1]);
      await page.work.snapshotNow();
      expect(named(await harness(Object.fromEntries(page.data)))).toEqual([1]);
    });

    test("they stay with the draft it became, and go when that is deleted", async () => {
      const page = await harness(await closed());
      const drafts = page.r.stores.drafts.getState();
      drafts.edit(FIRST.draftId, null, { text: "Which jars are cracked?" });
      drafts.newChat();
      expect(named(page), "another new chat").toBeUndefined();
      drafts.openUnbound(FIRST.draftId);
      expect(named(page)).toEqual([1]);
      drafts.newChat();
      drafts.edit(FIRST.draftId, null, { text: "" });
      expect(page.r.stores.drafts.getState().drafts[FIRST.draftId]).toBeUndefined();
      expect(page.work.restore.getState().photos).toEqual([]);
    });

    test("a new chat that is being written keeps its own draft", async () => {
      let written = "";
      const page = await harness(await closed("odysseus-ithaca"), {}, (r) => {
        const drafts = r.stores.drafts.getState();
        written = drafts.idFor(null);
        drafts.edit(written, null, { text: "The pigs are back." });
      });
      expect(page.r.stores.drafts.getState().idFor(null)).toBe(written);
      expect(named(page)).toBeUndefined();
      page.r.stores.drafts.getState().newChat();
      expect(named(page)).toEqual([1]);
    });

    test("a stored draft names them itself, and New chat stays empty", async () => {
      const page = await harness({
        ...(await closed("odysseus-ithaca")),
        [draftKey(FIRST.draftId)]: {
          v: 1,
          draftId: FIRST.draftId,
          sessionId: null,
          text: "Which jars are cracked?",
          attachments: [],
          editedAt: 1,
        },
      });
      expect(page.r.stores.drafts.getState().idFor(null)).not.toBe(FIRST.draftId);
      expect(named(page)).toBeUndefined();
      page.r.stores.drafts.getState().openUnbound(FIRST.draftId);
      expect(named(page)).toEqual([1]);
    });
  });

  test("a record that is not of photo numbers is left out", async () => {
    const first = await harness({}, { photos: () => [LOST] });
    await first.work.snapshotNow();
    const context = first.data.get(`${SCOPE}/context`) as object;
    const { work } = await harness({
      [`${SCOPE}/context`]: {
        ...context,
        photos: [null, { ...LOST, draftId: 7 }, { ...LOST, numbers: ["13", -1, 0.5, 15] }],
      },
    });
    expect(work.restore.getState().photos).toEqual([{ ...LOST, numbers: [15] }]);
  });
});

describe("files the page closed on (#3155)", () => {
  beforeEach(() => {
    chats = ["odysseus-ithaca", "odysseus-aeaea"];
  });
  afterEach(() => {
    vi.useRealTimers();
    chats = [];
  });
  type Notes = NonNullable<ReturnType<LocalWork["restore"]["getState"]>["uploads"]>;
  type Page = Awaited<ReturnType<typeof harness>>;
  const ITHACA = { draftId: "draft-harbour", sessionId: "odysseus-ithaca", names: ["permit.pdf"] };
  const AEAEA = { draftId: "draft-pigs", sessionId: "odysseus-aeaea", names: ["herd.csv"] };
  const RAFT = { draftId: "draft-raft", sessionId: null, names: ["raft.pdf"] };
  const context = (sessionId: string | null, draftId: string, uploading: Notes) => ({
    [`${SCOPE}/context`]: {
      v: 1,
      sessionId,
      draftId,
      selectionStart: null,
      selectionEnd: null,
      focusId: null,
      scroll: null,
      reviewText: "",
      tracks: [],
      uploading,
    },
  });
  const stored = (draftId: string, text: string, more: object = {}) => ({
    [draftKey(draftId)]: {
      v: 1,
      draftId,
      sessionId: null,
      text,
      attachments: [],
      editedAt: 1,
      host: null,
      ...more,
    },
  });
  const notes = ({ work }: Page) => work.restore.getState().uploads ?? [];
  const saved = ({ data }: Page) =>
    (data.get(`${SCOPE}/context`) as { uploading?: Notes }).uploading ?? [];
  const reopen = (page: Page) => harness(Object.fromEntries(page.data));
  /** Only the page's own scheduled write, in controlled time: the test asks for none. */
  const ownWrite = async () => {
    vi.advanceTimersByTime(2_000);
    for (let i = 0; i < 50; i++) await Promise.resolve();
  };
  /** What the composer's Dismiss does. */
  const dismiss = ({ work }: Page, note: Notes[number]) =>
    work.restore.setState((s) => ({
      uploads: s.uploads!.filter((u) => u.draftId !== note.draftId),
    }));

  test("a dismissed note is written by itself, and no later page shows it; other drafts keep theirs", async () => {
    vi.useFakeTimers();
    let page = await harness(context("odysseus-ithaca", ITHACA.draftId, [ITHACA, AEAEA]));
    // Restored again and again, it stays until it is dismissed, and is never doubled.
    for (let reload = 0; reload < 3; reload++) {
      expect(notes(page)).toEqual([ITHACA, AEAEA]);
      await ownWrite();
      expect(page.work.status.getState().pending).toBe(false);
      expect(saved(page)).toEqual([ITHACA, AEAEA]);
      page = await reopen(page);
    }
    await ownWrite();
    expect(page.work.status.getState().pending, "nothing else is about to be written").toBe(false);
    dismiss(page, ITHACA);
    await ownWrite();
    expect(saved(page), "DISMISSAL_IS_WRITTEN").toEqual([AEAEA]);
    for (let reload = 0; reload < 2; reload++) {
      page = await reopen(page);
      expect(notes(page)).toEqual([AEAEA]);
      await ownWrite();
    }
    dismiss(page, AEAEA);
    await ownWrite();
    expect(saved(page)).toEqual([]);
    expect(notes(await reopen(page))).toEqual([]);
  });

  test("a note dismissed just before the login changes is written with that login's work", async () => {
    vi.useFakeTimers();
    const page = await harness(context("odysseus-ithaca", ITHACA.draftId, [ITHACA, AEAEA]));
    await ownWrite();
    dismiss(page, ITHACA);
    page.work.loginChanged!();
    page.r.stores.drafts.getState().switchLogin("odysseus", "penelope", { account: "odysseus" });
    await ownWrite();
    expect(saved(page)).toEqual([AEAEA]);
  });

  test("a note dismissed while the account is unverified is written once it is known", async () => {
    vi.useFakeTimers();
    const page = await harness(context("odysseus-ithaca", ITHACA.draftId, [ITHACA, AEAEA]));
    await ownWrite();
    const drafts = page.r.stores.drafts.getState();
    page.work.loginChanged!();
    drafts.switchLogin("odysseus", "penelope", { account: "odysseus" });
    dismiss(page, ITHACA);
    await ownWrite();
    expect(saved(page), "nobody's yet").toEqual([ITHACA, AEAEA]);
    drafts.accountVerified("odysseus");
    await ownWrite();
    expect(saved(page)).toEqual([AEAEA]);
  });

  test("two closings of one draft are one note that names every file", async () => {
    const again = { ...ITHACA, names: ["tides.pdf", "permit.pdf"] };
    const page = await harness(context("odysseus-ithaca", ITHACA.draftId, [again, AEAEA, ITHACA]));
    expect(notes(page)).toEqual([again, AEAEA]);
    const other = { ...ITHACA, names: ["wine.pdf"] };
    const next = await harness(context("odysseus-ithaca", ITHACA.draftId, [other, ITHACA]));
    expect(notes(next)).toEqual([{ ...ITHACA, names: ["wine.pdf", "permit.pdf"] }]);
  });

  describe("of a new chat", () => {
    test("its note goes when its draft is sent or deleted, and is not written again", async () => {
      const page = await harness({
        ...stored(RAFT.draftId, "Will it float?"),
        ...context(null, RAFT.draftId, [RAFT, AEAEA]),
      });
      expect(notes(page)).toEqual([RAFT, AEAEA]);
      const drafts = page.r.stores.drafts.getState();
      drafts.newChat();
      expect(notes(page), "another new chat").toEqual([RAFT, AEAEA]);
      drafts.edit(RAFT.draftId, null, { text: "" });
      expect(page.r.stores.drafts.getState().drafts[RAFT.draftId]).toBeUndefined();
      expect(notes(page), "ENDS_WITH_ITS_DRAFT").toEqual([AEAEA]);
      await page.work.snapshotNow();
      expect(saved(page)).toEqual([AEAEA]);
    });

    test("with no stored draft the new-chat view goes on as that one and shows it", async () => {
      const page = await harness(context(null, RAFT.draftId, [RAFT]));
      expect(page.r.stores.drafts.getState().idFor(null)).toBe(RAFT.draftId);
      expect(notes(page)).toEqual([RAFT]);
    });

    test("a draft of the previous login keeps its note while it is out of view", async () => {
      const page = await harness({
        ...stored(RAFT.draftId, "Will it float?"),
        ...context(null, RAFT.draftId, [RAFT]),
      });
      const drafts = page.r.stores.drafts.getState();
      drafts.switchLogin("odysseus", "penelope", { account: "odysseus" });
      expect(notes(page)).toEqual([RAFT]);
      drafts.accountVerified("odysseus");
      expect(notes(page)).toEqual([RAFT]);
      expect(page.r.stores.drafts.getState().drafts[RAFT.draftId]).toBeDefined();
    });

    test("there and back between two logins, a note waits with its own login's draft", async () => {
      vi.useFakeTimers();
      const page = await harness({
        ...stored(RAFT.draftId, "Will it float?"),
        ...context(null, RAFT.draftId, [RAFT]),
      });
      const { drafts } = page.r.stores;
      for (let turn = 0; turn < 3; turn++) {
        page.work.loginChanged!();
        drafts.getState().switchLogin("odysseus", "penelope", { account: "odysseus" });
        drafts.getState().edit(drafts.getState().fresh, null, { text: "Weave the shroud." });
        await ownWrite();
        expect(saved(page), "WAITS_WITH_ITS_LOGIN").toEqual([RAFT]);
        page.work.loginChanged!();
        drafts.getState().switchLogin("penelope", "odysseus", { account: null });
        await ownWrite();
        expect(drafts.getState().drafts[RAFT.draftId]?.text).toBe("Will it float?");
        expect(notes(page)).toEqual([RAFT]);
        expect(saved(page), "WAITS_WITH_ITS_LOGIN").toEqual([RAFT]);
      }
      expect(notes(await reopen(page))).toEqual([RAFT]);
    });

    // Only this device knows that the chat took the draft: its bind has not reached the host.
    for (const outcome of ["kept", "deleted", "sent in another tab"] as const)
      test(`notes of a draft that waits for the check of its chat stay out of the new chat: ${outcome}`, async () => {
        const list = Promise.withResolvers<Response>();
        const r = createBrainUiRoot({ storage: null, request: async () => list.promise });
        roots.push(r);
        r.stores.connection.setState({ accountKey: "odysseus" });
        const photo = { draftId: RAFT.draftId, sessionId: null, numbers: [3] };
        const seed = context("odysseus-aeaea", AEAEA.draftId, [RAFT]);
        const { data, partitions } = partitionsDouble({
          ...stored(RAFT.draftId, "Will it float?", {
            bind: { sessionId: "odysseus-ithaca", requestId: "launch" },
          }),
          [`${SCOPE}/context`]: { ...seed[`${SCOPE}/context`], photos: [photo] },
        });
        const work = createLocalWork({
          stores: r.stores,
          partitions,
          scope: SCOPE,
          tracks: () => [],
          watchTracks: () => () => {},
        });
        works.push(work);
        r.localWork = work;
        await work.restoring();
        expect(work.deferred!(RAFT.draftId)).toEqual(["odysseus-ithaca"]);
        const lost = () => {
          const { uploads, photos } = work.restore.getState();
          return { uploads: uploads ?? [], photos: photos ?? [] };
        };
        const both = { uploads: [RAFT], photos: [photo] };
        expect(r.stores.drafts.getState().fresh, "NOT_THE_NEW_CHAT").not.toBe(RAFT.draftId);
        expect(lost(), "NOT_THE_NEW_CHAT").toEqual(both);
        if (outcome === "deleted") {
          r.stores.deletions.retire({ sessionId: "odysseus-ithaca", historyOwnerIds: [] });
          expect(lost(), "ENDS_WITH_ITS_CHAT").toEqual({ uploads: [], photos: [] });
          await work.snapshotNow();
          expect(JSON.stringify([...data.values()])).not.toContain("raft.pdf");
          return;
        }
        r.stores.deletions.hello({
          type: "server_hello",
          protocolRev: 5,
          principalKey: "odysseus",
          capabilities: { chatDeletion: true },
        });
        if (outcome !== "kept") data.delete(draftKey(RAFT.draftId));
        list.resolve(Response.json({ sessions: [{ id: "odysseus-ithaca" }] }));
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
        if (outcome !== "kept") {
          expect(lost(), "ENDS_WITH_ITS_DRAFT").toEqual({ uploads: [], photos: [] });
          return;
        }
        expect(r.stores.drafts.getState().drafts[RAFT.draftId]?.text).toBe("Will it float?");
        expect(lost()).toEqual(both);
      });
  });

  describe("of a new chat's draft that another device put in a chat, deleted since", () => {
    const ITHACA_ID = "odysseus-ithaca";
    const PYRE = { draftId: "draft-pyre", sessionId: null, names: ["pyre.pdf"] };
    const photos = [RAFT, PYRE].map(({ draftId }, i) => ({
      draftId,
      sessionId: null,
      numbers: [i + 3],
    }));
    const bothOf = ({ work }: Page) => {
      const r = work.restore.getState();
      return { uploads: r.uploads ?? [], photos: r.photos ?? [] };
    };
    const KEPT = { uploads: [PYRE, AEAEA], photos: [photos[1]!] };
    const hostCopy = (sessionId: string, text = "Row, do not float.") => ({
      draftId: RAFT.draftId,
      sessionId,
      text,
      attachments: [],
      files: [],
      revision: 1,
      updatedAt: 1,
    });
    const seed = (more: object = {}) => ({
      ...stored(RAFT.draftId, "Will it float?", more),
      ...stored(PYRE.draftId, "Bury Elpenor."),
      [`${SCOPE}/context`]: {
        ...context(null, RAFT.draftId, [RAFT, PYRE, AEAEA])[`${SCOPE}/context`],
        photos,
      },
      // The other tab has not followed the draft: its view is as it was written.
      [`${SCOPE}/context/telemachus`]: {
        ...context(null, "", [RAFT, PYRE, AEAEA])[`${SCOPE}/context`],
        photos,
      },
    });
    const ended = async (page: Page) => {
      expect(bothOf(page), "ENDS_WITH_ITS_CHAT").toEqual(KEPT);
      const { drafts, fresh } = page.r.stores.drafts.getState();
      expect(drafts[RAFT.draftId]).toBeUndefined();
      expect(drafts[PYRE.draftId]?.text, "unrelated work stays").toBe("Bury Elpenor.");
      expect(fresh, "NO_DEAD_ID").not.toBe(RAFT.draftId);
      await until(() => !page.data.has(draftKey(RAFT.draftId)));
      await page.work.snapshotNow();
      expect(JSON.stringify([...page.data.values()]), "ON_DISK").not.toContain(RAFT.draftId);
      expect(JSON.stringify([...page.data.values()])).not.toContain("raft.pdf");
      const next = await reopen(page);
      expect(bothOf(next), "AFTER_RELOAD").toEqual(KEPT);
      expect(next.r.stores.drafts.getState().drafts[PYRE.draftId]?.text).toBe("Bury Elpenor.");
    };
    const remove = (page: Page) => {
      page.r.localWork = page.work;
      page.r.stores.deletions.retire({ sessionId: ITHACA_ID, historyOwnerIds: [] });
    };

    for (const open of [true, false])
      test(`${open ? "open" : "left"}: its notes go with it, and the others stay`, async () => {
        const page = await harness(seed());
        const drafts = () => page.r.stores.drafts.getState();
        if (!open) drafts().newChat();
        drafts().restore(hostCopy(ITHACA_ID));
        expect(drafts().drafts[RAFT.draftId]!.conflict?.other.sessionId).toBe(ITHACA_ID);
        expect(drafts().fresh === RAFT.draftId).toBe(open);
        remove(page);
        await ended(page);
      });

    test("under the ids it had before, in another tab's view", async () => {
      const page = await harness(seed());
      const drafts = () => page.r.stores.drafts.getState();
      // Its id is used up on the host, twice: the words go on under another one.
      drafts().hostGone(RAFT.draftId);
      const between = drafts().fresh;
      drafts().hostGone(between);
      const moved = drafts().fresh;
      expect(notes(page)[0]!.draftId, "the note follows").toBe(moved);
      await page.work.snapshotNow();
      drafts().restore({ ...hostCopy(ITHACA_ID), draftId: moved });
      expect(drafts().drafts[moved]!.conflict).not.toBeNull();
      remove(page);
      for (const id of [RAFT.draftId, between, moved])
        drafts().edit(id, null, { text: "A late transcript." });
      expect(JSON.stringify(drafts().drafts), "LATE_WORK").not.toContain("A late transcript.");
      await ended(page);
    });

    test("deleted while its login was away", async () => {
      const page = await harness(seed());
      const drafts = () => page.r.stores.drafts.getState();
      drafts().restore(hostCopy(ITHACA_ID));
      drafts().switchLogin("odysseus", "penelope", { account: "odysseus", all: true });
      remove(page);
      expect(bothOf(page), "ENDS_WITH_ITS_CHAT").toEqual(KEPT);
      drafts().switchLogin("penelope", "odysseus", { account: null });
      await ended(page);
    });

    test("deleted before this page could read what is stored", async () => {
      const page = await harness(
        seed({ bind: { sessionId: ITHACA_ID, requestId: "launch" } }),
        {},
        (r) => r.stores.deletions.retire({ sessionId: ITHACA_ID, historyOwnerIds: [] }),
      );
      await ended(page);
    });

    test("nothing that was still being made for it lands in the new chat", async () => {
      const page = await harness(seed());
      const drafts = () => page.r.stores.drafts.getState();
      drafts().restore(hostCopy(ITHACA_ID));
      remove(page);
      drafts().edit(RAFT.draftId, null, { text: "A late transcript." });
      expect(JSON.stringify(drafts().drafts), "LATE_WORK").not.toContain("A late transcript.");
      drafts().edit(drafts().fresh, null, { text: "Ask Circe." });
      expect(drafts().drafts[drafts().fresh]?.text, "the new chat works on").toBe("Ask Circe.");
      await ended(page);
    });

    test("a version another tab wrote meanwhile is not taken with it", async () => {
      const page = await harness(seed());
      page.r.stores.drafts.getState().restore(hostCopy(ITHACA_ID));
      const theirs = {
        ...(page.data.get(draftKey(RAFT.draftId)) as object),
        text: "Telemachus wrote this.",
        deviceRevision: 7,
      };
      page.data.set(draftKey(RAFT.draftId), theirs);
      remove(page);
      await page.work.snapshotNow();
      expect(JSON.stringify([...page.data.values()])).toContain("Telemachus wrote this.");
      expect(bothOf(page)).toEqual(KEPT);
    });

    test("a conflict in another chat changes nothing", async () => {
      const page = await harness(seed());
      const { drafts } = page.r.stores;
      drafts.getState().restore(hostCopy("odysseus-aeaea"));
      remove(page);
      await page.work.snapshotNow();
      expect(bothOf(page)).toEqual({ uploads: [RAFT, PYRE, AEAEA], photos });
      expect(drafts.getState().drafts[RAFT.draftId]?.text).toBe("Will it float?");
      expect(drafts.getState().fresh).toBe(RAFT.draftId);
    });
  });

  test("a new chat's note does not move to the next new chat when its message is accepted", async () => {
    const page = await harness({
      ...stored(RAFT.draftId, "Will it float?"),
      ...context(null, RAFT.draftId, [RAFT, AEAEA]),
    });
    const drafts = page.r.stores.drafts.getState();
    drafts.beginSend(
      {
        requestId: "launch",
        draftId: RAFT.draftId,
        sessionId: null,
        text: "Will it float?",
        attachments: [],
      } as unknown as Parameters<typeof drafts.beginSend>[0],
      "Will it float?",
    );
    drafts.accepted("launch", "odysseus-ithaca");
    drafts.newChat();
    expect(page.r.stores.drafts.getState().drafts).toEqual({});
    expect(notes(page), "ENDS_WITH_ITS_DRAFT").toEqual([AEAEA]);
  });

  test("deleting a chat takes the notes of its unsent draft from another tab's saved view", async () => {
    const page = await harness({
      ...stored(RAFT.draftId, "Will it float?", {
        bind: { sessionId: "odysseus-ithaca", requestId: "launch" },
      }),
      [`${SCOPE}/context/telemachus`]: {
        ...context(null, "", [RAFT, AEAEA])[`${SCOPE}/context`],
        photos: [{ draftId: RAFT.draftId, sessionId: null, numbers: [3] }],
      },
    });
    page.r.localWork = page.work;
    page.r.stores.deletions.retire({ sessionId: "odysseus-ithaca", historyOwnerIds: [] });
    await until(() => !page.data.has(draftKey(RAFT.draftId)));
    const view = page.data.get(`${SCOPE}/context/telemachus`) as { uploading: Notes };
    expect(view.uploading, "OTHER_TAB").toEqual([AEAEA]);
    expect(JSON.stringify(view)).not.toContain(RAFT.draftId);
  });
});
