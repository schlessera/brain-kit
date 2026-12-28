import { expect, test } from "bun:test";
import { createBrainUiRoot } from "../src/root.js";

const target = "ithaca";
const control = "pylos";
const marker = "Odysseus ties the mast";
const retired = {
  type: "chat_retired",
  sessionId: target,
  historyOwnerIds: ["sail"],
  generation: 2,
} as const;

test("retirement removes the Working tracker, bound drafts and chat even while a list read is outstanding", async () => {
  const list = Promise.withResolvers<Response>();
  const root = createBrainUiRoot({ storage: null, request: () => list.promise });
  const { chat, trackers, drafts, sessions } = root.stores;
  try {
    const refresh = sessions.getState().refresh();
    for (const id of [target, control]) {
      chat.getState().setActiveSession(id);
      chat.getState().addUserMessage(id, id === target ? marker : "Telemachus");
      drafts
        .getState()
        .edit(drafts.getState().idFor(id), id, { text: id === target ? marker : "Telemachus" });
      trackers.getState().track(id);
    }
    const before = chat.getState().buffers[control];
    expect(trackers.getState().records[target]).toBeDefined();
    root.connection.handleServerMessage({ ...retired, historyOwnerIds: ["sail"] });
    expect(trackers.getState().records[target]).toBeUndefined();
    expect(trackers.getState().records[control]).toBeDefined();
    expect(chat.getState().activeSessionId).toBe(control);
    expect(chat.getState().buffers[control]).toBe(before);
    expect(chat.getState().buffers[target]).toBeUndefined();
    expect(Object.values(drafts.getState().drafts).map((d) => d.text)).toEqual(["Telemachus"]);
    list.resolve(
      Response.json({
        sessions: [
          { id: target, title: marker },
          { id: control, handoffFrom: { sessionId: target, title: marker } },
        ],
        retainedConversations: [{ id: "sail", created_at: 1 }],
      }),
    );
    await refresh;
    expect(sessions.getState().sessions.map((s) => s.id)).toEqual([control]);
    expect(JSON.stringify(root.stores.handoff.getState())).not.toContain(marker);
  } finally {
    root.dispose();
  }
});

test("late history and run frames cannot publish a retired session even transiently", () => {
  const root = createBrainUiRoot({ storage: null });
  const { chat, trackers } = root.stores;
  try {
    root.connection.handleServerMessage({ ...retired, historyOwnerIds: ["sail"] });
    const seen: string[] = [];
    const off = chat.subscribe((state) => {
      if (state.buffers[target] || state.runStates[target]) seen.push(target);
    });
    root.connection.handleServerMessage({
      type: "session_history",
      sessionId: target,
      messages: [{ role: "user", content: marker, toolCalls: [] }],
    });
    root.connection.handleServerMessage({ type: "status", sessionId: target, status: "thinking" });
    off();
    expect(seen).toEqual([]);
    expect(trackers.getState().records[target]).toBeUndefined();
  } finally {
    root.dispose();
  }
});

test("the first capable hello rechecks Working rows from before the upgrade", async () => {
  const inspected: string[] = [];
  const root = createBrainUiRoot({
    storage: null,
    request: async (url) => {
      const path = new URL(url, "https://example.test").pathname;
      if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: control }] });
      if (path.endsWith("/sessions/" + target)) inspected.push(target);
      return Response.json({ error: "SESSION_NOT_FOUND" }, { status: 404 });
    },
  });
  try {
    const { trackers, deletions } = root.stores;
    for (const id of [target, control]) trackers.getState().track(id);
    await deletions.validate([target, control]);
    expect(inspected).toEqual([]);
    root.connection.handleServerMessage({
      type: "server_hello",
      protocolRev: 5,
      principalKey: "odysseus",
      capabilities: { chatDeletion: true },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(inspected, "first capable hello must check the missing tracker").toEqual([target]);
    expect(trackers.getState().records[target]).toBeUndefined();
    expect(trackers.getState().records[control]).toBeDefined();
    expect(deletions.known(target)).toBe(true);
  } finally {
    root.dispose();
  }
});

test("the list deadline applies across cursor pages even when the transport ignores abort", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, "timeout")!;
  const deadline = new AbortController();
  const signals: Array<AbortSignal | null | undefined> = [];
  const stalled = Promise.withResolvers<Response>();
  const root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const path = new URL(url, "https://example.test");
      if (path.pathname.endsWith("/sessions")) {
        signals.push(init?.signal);
        if (!path.searchParams.has("retainedAfter"))
          return Response.json({ sessions: [], retainedAfter: "oar" });
        return stalled.promise;
      }
      if (path.pathname.endsWith("/sessions/" + target))
        return Response.json({ id: target, messages: [{ role: "user", content: marker }] });
      return Response.json({ id: control, messages: [] });
    },
  });
  try {
    const { deletions } = root.stores;
    deletions.hello({
      type: "server_hello",
      protocolRev: 5,
      principalKey: "odysseus",
      capabilities: { chatDeletion: true },
    });
    const deadlines: number[] = [];
    AbortSignal.timeout = (ms) => {
      deadlines.push(ms);
      return deadline.signal;
    };
    const validating = deletions.validate([target, control]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(deadlines).toEqual([10_000]);
    expect(signals).toHaveLength(2);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).toBe(signals[0]);
    Object.defineProperty(AbortSignal, "timeout", descriptor);
    deadline.abort();
    await new Promise((resolve) => setImmediate(resolve));
    expect(signals[0]?.aborted).toBe(true);
    expect(deletions.getState().validating.has(target), "nonempty owned history recovered").toBe(
      false,
    );
    expect(deletions.getState().validating.has(control)).toBe(true);
    stalled.resolve(Response.json({ sessions: [{ id: control }] }));
    await validating;
    expect(deletions.getState().validating.has(control)).toBe(true);
    expect(deletions.known(control)).toBe(false);
  } finally {
    Object.defineProperty(AbortSignal, "timeout", descriptor);
    stalled.resolve(Response.json({ sessions: [] }));
    root.dispose();
  }
});
