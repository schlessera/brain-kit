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
