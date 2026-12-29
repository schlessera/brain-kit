import { endDictation } from "../src/voice/dictation-capture.js";
import { expect, test } from "bun:test";
import { createBrainUiRoot } from "../src/root.js";
import { createMemoryAnswerStorage } from "../src/lib/answer-delivery/storage.js";
import { createAnswerDelivery } from "../src/lib/answer-delivery/manager.js";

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

const capable = {
  type: "server_hello" as const,
  protocolRev: 5,
  principalKey: "odysseus",
  capabilities: { chatDeletion: true, askReceipts: true },
};
const settle = () => new Promise((resolve) => setImmediate(resolve));
async function storedAnswer() {
  const storage = createMemoryAnswerStorage();
  await storage.setPrincipalKey("odysseus");
  await storage.put({
    v: 1,
    submissionId: crypto.randomUUID(),
    sessionId: target,
    turnId: "voyage",
    principalKey: "odysseus",
    requestId: "sail",
    payload: { kind: "ask_user", answers: { course: marker } },
    sent: false,
    submittedAt: Date.now(),
  });
  return storage;
}

const page = { backendUrl: "https://ithaca-harbour.example" };
/** A page with no account probe, whose socket does not open: it restores what this device saved. */
function offlinePage(root: ReturnType<typeof createBrainUiRoot>) {
  const native = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  globalThis.WebSocket = class {
    readyState = 0;
    send() {}
    close() {}
  } as unknown as typeof WebSocket;
  try {
    root.connection.connect();
  } finally {
    Object.defineProperty(globalThis, "WebSocket", native);
  }
}

for (const outcome of ["upgrade", "live", "retired", "gone elsewhere"] as const) {
  test("a queued answer waits for proof and follows its later verdict: " + outcome, async () => {
    const answers = await storedAnswer();
    let listed = false;
    const root = createBrainUiRoot({
      storage: null,
      answerStorage: answers,
      config: page,
      request: async (url) => {
        if (url.includes("/sessions?"))
          return Response.json({ sessions: listed ? [{ id: target }] : [] });
        if (outcome === "upgrade")
          return Response.json({ error: "SESSION_NOT_FOUND" }, { status: 404 });
        return Response.json({ id: target, messages: [] });
      },
    });
    try {
      const { chat, deletions } = root.stores;
      const seen: string[] = [];
      const off = chat.subscribe((s) => {
        if (s.deliveries.sail) seen.push(s.deliveries.sail.state);
      });
      if (outcome !== "upgrade") root.connection.handleServerMessage(capable);
      offlinePage(root);
      await root.connection.answers.start();
      expect(answers.records.size).toBe(1);
      expect(seen, "no saved answer before the first capable hello or a conclusive read").toEqual(
        [],
      );
      if (outcome === "upgrade") root.connection.handleServerMessage(capable);
      else if (outcome === "retired")
        root.connection.handleServerMessage({ ...retired, historyOwnerIds: [] });
      else {
        if (outcome === "gone elsewhere") await answers.clear();
        listed = true;
        await deletions.validate([target]);
      }
      await settle();
      off();
      if (outcome === "live") {
        expect(
          chat.getState().deliveries.sail?.payload,
          "verified deferred answer is restored",
        ).toEqual({ kind: "ask_user", answers: { course: marker } });
        expect(root.connection.answers.held()).toHaveLength(1);
      } else {
        expect(seen).toEqual([]);
        expect(answers.records.size, "a retired pending answer leaves storage").toBe(0);
      }
    } finally {
      root.dispose();
    }
  });
}
function deviceStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    key: (i) => [...data.keys()][i] ?? null,
    clear: () => data.clear(),
    setItem: (k, v) => {
      data.set(k, v);
    },
    removeItem: (k) => {
      data.delete(k);
    },
    getItem: (k) => data.get(k) ?? null,
  };
}
const reviewed = {
  owner: "Odysseus",
  login: "owner",
  principal: capable.principalKey,
  expected: { backendId: "fixture", generation: 1 },
  session: {
    id: target,
    title: marker,
    backendId: "fixture",
    createdAt: 1,
    lastActiveAt: 2,
    numTurns: 1,
    totalCostUsd: 0,
  },
};
test("before hello an unanswered source stays out of destination links in both stores", async () => {
  const storage = deviceStorage();
  const options = {
    storage,
    storagePrefix: "ithaca",
    request: async (url: string) =>
      url.includes("/sessions?")
        ? Response.json({
            sessions: [
              reviewed.session,
              {
                ...reviewed.session,
                id: control,
                title: "Pylos",
                handoffFrom: { sessionId: target, title: marker },
              },
            ],
          })
        : new Response(null, { status: 503 }),
  };
  const first = createBrainUiRoot(options);
  first.connection.handleServerMessage(capable);
  await first.stores.deletions.submit(reviewed);
  first.dispose();
  const peer = createBrainUiRoot(options);
  try {
    await peer.stores.sessions.getState().refresh();
    const { sessions, handoff } = peer.stores;
    expect(sessions.getState().sessions.map((s) => s.id)).toEqual([control]);
    expect(
      sessions.getState().sessions[0]?.handoffFrom,
      "a pending source cannot publish through a surviving row",
    ).toBeUndefined();
    expect(handoff.getState().from[control]).toBeUndefined();
    expect(handoff.getState().forward[target]).toBeUndefined();
  } finally {
    peer.dispose();
  }
});

test("reconnecting during another tab's POST preserves the device draft until a refusal lifts the fence", async () => {
  const storage = deviceStorage();
  const reply = Promise.withResolvers<Response>();
  let refused = false;
  const options = {
    storage,
    storagePrefix: "ithaca",
    request: async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") return reply.promise;
      if (url.includes("/chat-deletions/") && refused)
        return Response.json(
          { error: "CHAT_DELETION_NOT_ADMITTED", reason: "not_admitted" },
          { status: 404 },
        );
      if (url.includes("/sessions?")) return Response.json({ sessions: [reviewed.session] });
      return new Response(null, { status: 503 });
    },
  };
  const first = createBrainUiRoot(options);
  const peer = createBrainUiRoot(options);
  try {
    const { chat, drafts, deletions, sessions } = peer.stores;
    first.connection.handleServerMessage(capable);
    peer.connection.handleServerMessage(capable);
    chat.getState().setActiveSession(target);
    const draft = drafts.getState().idFor(target);
    drafts.getState().edit(draft, target, { text: marker });
    await sessions.getState().refresh();
    const post = first.stores.deletions.submit(reviewed);
    peer.connection.handleServerMessage(capable);
    await settle();
    expect(deletions.blocked(target)).toBe(true);
    expect(sessions.getState().sessions).toHaveLength(0);
    expect(chat.getState().activeSessionId).not.toBe(target);
    refused = true;
    reply.resolve(
      Response.json({ error: "CHAT_DELETION_REFUSED", reason: "busy" }, { status: 409 }),
    );
    expect(await post).toBe("busy");
    const op = deletions.getState().operations[0]!;
    await deletions.check(op);
    await settle();
    expect(deletions.blocked(target)).toBe(false);
    expect(sessions.getState().sessions[0]?.id).toBe(target);
    expect(
      drafts.getState().drafts[draft]?.text,
      "busy in another tab cannot erase unsaved work",
    ).toBe(marker);
  } finally {
    first.dispose();
    peer.dispose();
  }
});

test("Keep both cannot turn another device's retired host conflict into fresh text", () => {
  const root = createBrainUiRoot({ storage: null });
  const { drafts } = root.stores;
  try {
    const id = drafts.getState().idFor(null);
    const live = drafts.getState().idFor(control);
    drafts.getState().edit(id, null, { text: "Pack the oars" });
    drafts.getState().edit(live, control, { text: "Penelope waits" });
    const other = {
      draftId: id,
      sessionId: target,
      revision: 2,
      updatedAt: 2,
      text: marker,
      attachments: [],
    };
    drafts.getState().restore(other);
    expect(drafts.getState().drafts[id]?.conflict?.other.text).toBe(marker);
    root.connection.handleServerMessage({ ...retired, historyOwnerIds: [] });
    drafts.getState().resolve(id, "both");
    expect(
      Object.values(drafts.getState().drafts).map((d) => d.text),
      "the conflicting host copy cannot become a fresh draft",
    ).not.toContain(marker);
    expect(drafts.getState().drafts[live]?.text).toBe("Penelope waits");
    drafts.getState().conflictWith(live, other, false);
    expect(
      drafts.getState().drafts[live]?.conflict,
      "late conflict cannot attach the retired copy",
    ).toBeNull();
  } finally {
    root.dispose();
  }
});

test("expired records from a prior login cannot exhaust admission for another chat", async () => {
  const answers = createMemoryAnswerStorage();
  await answers.setPrincipalKey("odysseus");
  for (let i = 0; i < 16; i++)
    await answers.put({
      v: 1,
      submissionId: crypto.randomUUID(),
      sessionId: target,
      turnId: "voyage",
      principalKey: "penelope",
      requestId: "sail-" + i,
      payload: { kind: "ask_user", answers: { course: marker } },
      sent: false,
      submittedAt: Date.now() - 24 * 60 * 60 * 1000,
    });
  const root = createBrainUiRoot({ storage: null, answerStorage: answers, config: page });
  const seen: string[] = [];
  const off = root.stores.chat.subscribe((s) => {
    if (JSON.stringify(s.deliveries).includes(marker)) seen.push("prior login");
  });
  try {
    root.connection.handleServerMessage(capable);
    offlinePage(root);
    const queue = root.connection.answers;
    await queue.start();
    expect(queue.held()).toEqual([]);
    const outcome = await queue.submit({
      sessionId: control,
      requestId: "harbour",
      turnId: "return",
      payload: { kind: "ask_user", answers: { course: "Pylos" } },
    });
    expect(seen).toEqual([]);
    expect(outcome, "expired foreign records cannot consume the admission budget").toBe("admitted");
    expect([...answers.records.values()]).toEqual([
      expect.objectContaining({ requestId: "harbour" }),
    ]);
  } finally {
    off();
    root.dispose();
  }
});

test("offline admission leaves another login's unexpired queue untouched", async () => {
  const answers = await storedAnswer();
  const prior = [...answers.records];
  await answers.setPrincipalKey("penelope");
  const root = createBrainUiRoot({ storage: null, answerStorage: answers, config: page });
  try {
    offlinePage(root);
    await root.connection.answers.start();
    expect(root.stores.chat.getState().deliveries.sail).toBeUndefined();
    expect(
      await root.connection.answers.submit({
        sessionId: control,
        requestId: "return",
        payload: { kind: "ask_user", answers: { course: "Pylos" } },
      }),
    ).toBe("admitted");
    expect([...answers.records]).toEqual([
      ...prior,
      [expect.any(String), expect.objectContaining({ principalKey: "penelope" })],
    ]);
  } finally {
    root.dispose();
  }
});

for (const stage of ["probe", "check", "verify", "retry"] as const)
  test(
    "a deadline also bounds an uncooperative " + stage + " body and bars late effects",
    async () => {
      const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, "timeout")!;
      const deadline = new AbortController();
      const held = Promise.withResolvers<void>();
      let holding = false;
      let verify = false;
      let posts = 0;
      const root = createBrainUiRoot({
        storage: deviceStorage(),
        storagePrefix: "ithaca",
        request: async (url, init) => {
          if (init?.method === "POST") posts++;
          const history = url.endsWith("/sessions/" + target);
          const firstPost = init?.method === "POST" && posts === 1;
          if (firstPost || (history && stage !== "probe" && !(stage === "verify" && verify)))
            return new Response(null, { status: 503 });
          const response = Response.json(
            history
              ? { error: "SESSION_NOT_FOUND" }
              : { error: "CHAT_DELETION_NOT_ADMITTED", reason: "not_admitted" },
            { status: 404 },
          );
          const read = response.json.bind(response);
          response.json = async () => {
            holding = true;
            await held.promise;
            return read();
          };
          return response;
        },
      });
      try {
        const { deletions } = root.stores;
        root.connection.handleServerMessage(capable);
        AbortSignal.timeout = () => deadline.signal;
        await deletions.submit(reviewed);
        await settle();
        if (stage === "verify") {
          // This device knows of closure, but has no proof for this login.
          const op = deletions.getState().operations[0]!;
          deletions.setState({ operations: [{ ...op, closed: Date.now() }] });
          verify = true;
        }
        if (stage === "retry")
          root.connection.handleServerMessage({ ...retired, historyOwnerIds: [] });
        const op = deletions.getState().operations[0]!;
        const work =
          stage === "check" ? deletions.check(op) : stage === "probe" ? null : deletions.retry(op);
        await settle();
        expect(holding).toBe(true);
        deadline.abort();
        await settle();
        expect(
          deletions.getState().operations[0]?.asking,
          "a stalled body must release the operation",
        ).toBe(false);
        held.resolve();
        await work;
        await settle();
        expect(deletions.getState().operations).toHaveLength(1);
        expect(deletions.known(target), "a late probe cannot authorize retry").toBe(
          stage === "retry",
        );
        expect(posts, "a late history body cannot authorize a POST").toBe(
          stage === "retry" ? 2 : 1,
        );
      } finally {
        Object.defineProperty(AbortSignal, "timeout", descriptor);
        held.resolve();
        root.dispose();
      }
    },
  );

test("the first hello overtaking another login's unresolved restore still checks the owner's answer", async () => {
  const storage = deviceStorage();
  storage.setItem("harbour:chat-deletion-supported", "1");
  const answers = await storedAnswer();
  await answers.setPrincipalKey("penelope");
  await answers.put({
    v: 1,
    submissionId: crypto.randomUUID(),
    sessionId: control,
    principalKey: "penelope",
    requestId: "wait",
    turnId: "harbour",
    payload: { kind: "ask_user", answers: { course: "Wait for the crew" } },
    submittedAt: Date.now(),
    sent: false,
  });
  const held = Promise.withResolvers<Response>();
  let ready = false;
  const root = createBrainUiRoot({
    storage,
    storagePrefix: "harbour",
    answerStorage: null,
    request: async () => (ready ? Response.json({ sessions: [reviewed.session] }) : held.promise),
  });
  const sent: string[] = [];
  const { chat, deletions } = root.stores;
  const queue = createAnswerDelivery({
    chat,
    deletions,
    storage: answers,
    tabs: null,
    activePrincipal: () => (ready ? capable.principalKey : undefined),
    transport: {
      principalKey: () => (ready ? capable.principalKey : null),
      ready: () => ready,
      supportsReceipts: () => ready,
      send(frame) {
        sent.push(frame.type);
        return true;
      },
      checkLiveness() {},
    },
  });
  try {
    const starting = queue.start();
    await settle();
    expect(deletions.getState().validating.has(control)).toBe(true);
    expect(chat.getState().deliveries).toEqual({});
    ready = true;
    deletions.hello(capable);
    queue.connected();
    held.resolve(Response.json({ sessions: [{ id: control }] }));
    await starting;
    await settle();
    expect(sent, "the earlier restore cannot strand the new login's answer").toEqual([
      "ask_answer_status",
    ]);
    expect(queue.held().map((item) => item.requestId)).toEqual(["sail"]);
    expect(chat.getState().deliveries.wait).toBeUndefined();
    expect(answers.records.size).toBe(1);
  } finally {
    held.resolve(Response.json({ sessions: [] }));
    queue.dispose();
    root.dispose();
  }
});

for (const active of [false, true])
  test("a released deletion must reload the transcript, active " + active, async () => {
    let posts = 0;
    const root = createBrainUiRoot({
      storage: deviceStorage(),
      storagePrefix: "ithaca",
      request: async (url, init) => {
        if (init?.method === "POST") posts++;
        if (url.includes("/chat-deletions/"))
          return Response.json(
            { error: "CHAT_DELETION_NOT_ADMITTED", reason: "not_admitted" },
            { status: 404 },
          );
        if (url.includes("/sessions?")) return Response.json({ sessions: [reviewed.session] });
        return new Response(null, { status: 503 });
      },
    });
    try {
      root.connection.handleServerMessage(capable);
      const { chat, deletions } = root.stores;
      const history = (content: string) =>
        root.connection.handleServerMessage({
          type: "session_history",
          sessionId: target,
          messages: [{ role: "user", content, toolCalls: [] }],
        });
      chat.getState().setActiveSession(target);
      history(marker);
      expect(chat.getState().buffers[target]?.historyConfirmed).toBe(true);
      if (!active) chat.getState().setActiveSession(control);
      const before = chat.getState().buffers[control];
      await deletions.submit(reviewed);
      expect(deletions.blocked(target)).toBe(true);
      history("Discarded during closure");
      await deletions.check(deletions.getState().operations[0]!);
      await settle();
      expect(deletions.getState().validating.has(target)).toBe(false);
      chat.getState().setActiveSession(target);
      expect(
        chat.getState().buffers[target]?.messages,
        "old history cannot return after not_admitted",
      ).toEqual([]);
      expect(chat.getState().buffers[target]?.historyConfirmed).toBeFalsy();
      history("Penelope sees the sail");
      expect(chat.getState().buffers[target]?.messages.map((m) => m.content)).toEqual([
        "Penelope sees the sail",
      ]);
      expect(chat.getState().buffers[control]).toBe(before);
      expect(posts).toBe(1);
    } finally {
      root.dispose();
    }
  });

test("Working survives unrelated writes and peer adoption while deletion is unconfirmed", async () => {
  const storage = deviceStorage();
  const options = {
    storage,
    storagePrefix: "odyssey",
    request: async (url: string) => {
      if (url.includes("/chat-deletions/"))
        return Response.json(
          { error: "CHAT_DELETION_NOT_ADMITTED", reason: "not_admitted" },
          { status: 404 },
        );
      if (url.includes("/sessions?")) return Response.json({ sessions: [reviewed.session] });
      return new Response(null, { status: 503 });
    },
  };
  const root = createBrainUiRoot(options);
  const peer = createBrainUiRoot(options);
  try {
    root.connection.handleServerMessage(capable);
    peer.connection.handleServerMessage(capable);
    const { deletions, trackers } = root.stores;
    trackers.getState().track(target);
    const record = trackers.getState().records[target];
    expect(record).toBeDefined();
    const before = trackers.getState().evidence[target];
    expect(trackers.getState().beginRead(target)).toBe(true);
    await deletions.submit(reviewed);
    expect(deletions.blocked(target)).toBe(true);
    trackers.getState().track(control);
    const saved = () => storage.getItem("odyssey:trackers:v1");
    expect(saved(), "temporary fences must not delete Working on disk").toContain(target);
    peer.stores.trackers.getState().track("sparta");
    trackers.getState().syncFromStorage("odyssey:trackers:v1");
    trackers
      .getState()
      .endRead(target, { ok: false, reason: "session_not_found" }, trackers.getState().epoch);
    expect(trackers.getState().evidence[target], "ignore stale Working reads while closed").toEqual(
      before,
    );
    trackers.getState().acknowledge(target);
    expect(saved(), "a late acknowledgment cannot erase hidden work").toContain(target);
    await deletions.check(deletions.getState().operations[0]!);
    await settle();
    expect(deletions.blocked(target)).toBe(false);
    expect(trackers.getState().records[target], "recover the original Working identity").toEqual(
      record,
    );
    expect(Object.keys(trackers.getState().records).sort()).toEqual([target, control, "sparta"]);
    root.connection.handleServerMessage({ ...retired, historyOwnerIds: [] });
    expect(trackers.getState().records[target]).toBeUndefined();
    expect(saved()).not.toContain(target);
    expect(saved()).toContain(control);
  } finally {
    peer.dispose();
    root.dispose();
  }
});

test("release refreshes Working before a delayed old recovery can settle it", async () => {
  let reads = 0;
  const old = Promise.withResolvers<Response>();
  const root = createBrainUiRoot({
    storage: deviceStorage(),
    storagePrefix: "ithaca",
    request: async (url) => {
      if (url.includes("/chat-deletions/"))
        return Response.json(
          { error: "CHAT_DELETION_NOT_ADMITTED", reason: "not_admitted" },
          { status: 404 },
        );
      if (url.includes("/sessions?")) return Response.json({ sessions: [reviewed.session] });
      if (url.endsWith("/recovery")) {
        if (++reads === 1) return old.promise;
        return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 503 });
    },
  });
  try {
    const { deletions, trackers, connection } = root.stores;
    connection.getState().setWsStatus("connected");
    trackers.getState().track(target);
    root.connection.handleServerMessage({
      ...capable,
      capabilities: { ...capable.capabilities, sessionRecovery: true },
    });
    await settle();
    expect(reads).toBe(1);
    await deletions.submit(reviewed);
    expect(deletions.blocked(target)).toBe(true);
    await deletions.check(deletions.getState().operations[0]!);
    await settle();
    expect(reads, "request current Working evidence on release").toBe(2);
    const fresh = trackers.getState().evidence[target];
    expect(fresh?.unavailable).toBe("host_unreachable");
    old.resolve(Response.json({ error: "SESSION_NOT_FOUND" }, { status: 404 }));
    await settle();
    expect(trackers.getState().evidence[target]).toEqual(fresh);
    expect(trackers.getState().records[target]).toBeDefined();
  } finally {
    old.resolve(new Response(null, { status: 503 }));
    root.dispose();
  }
});

for (const timing of ["refused", "replaced", "disconnected"] as const)
  test("a socket that closes during an offline answer read – " + timing, async () => {
    const storage = deviceStorage();
    storage.setItem("harbour:chat-deletion-supported", "1");
    const answers = await storedAnswer();
    const held = Promise.withResolvers<Response>();
    let reads = 0;
    const root = createBrainUiRoot({
      storage,
      storagePrefix: "harbour",
      answerStorage: answers,
      config: page,
      request: async (url) => {
        if (url.includes("/sessions?") && ++reads === 1) return held.promise;
        return Response.json({ sessions: [], messages: [] });
      },
    });
    try {
      const { deletions, chat } = root.stores;
      if (timing === "disconnected") root.connection.handleServerMessage(capable);
      offlinePage(root);
      const starting = root.connection.answers.start();
      await settle();
      expect(reads).toBe(1);
      expect(deletions.getState().validating.has(target)).toBe(true);
      deletions.socketDown();
      if (timing === "replaced") root.connection.handleServerMessage(capable);
      held.resolve(Response.json({ sessions: [reviewed.session] }));
      await starting;
      await settle();
      if (timing === "refused") {
        expect(
          chat.getState().deliveries.sail?.state,
          "a failed connection attempt must not cancel the authenticated restore",
        ).toBe("queued");
        expect(root.connection.answers.held()).toHaveLength(1);
      } else {
        expect(chat.getState().deliveries.sail, "a superseded read cannot publish").toBeUndefined();
        expect(deletions.getState().validating.has(target)).toBe(true);
      }
      expect(answers.records.size).toBe(1);
    } finally {
      held.resolve(Response.json({ sessions: [] }));
      root.dispose();
    }
  });

test("the active capture loses both transcript buffers before a late Done", () => {
  const root = createBrainUiRoot({ storage: null });
  const { chat, voice } = root.stores;
  try {
    chat.getState().setActiveSession(target);
    voice.setState({
      mode: "dictate",
      draining: true,
      finalText: marker,
      partial: "The sail",
      audioLevel: 0.5,
      local: "recording",
      dictationNotice: { phase: "ended", reason: "network", retained: true, kept: marker },
    });
    root.connection.handleServerMessage({ ...retired, historyOwnerIds: [] });
    endDictation(voice, true, { draining: false });
    expect(voice.getState().reviewText, "Done after retirement has no words to restore").toBe("");
    expect(voice.getState().dictationNotice).toBeNull();
    expect(voice.getState().local, "independent local recording continues").toBe("recording");
    expect(voice.getState().audioLevel).toBe(0);
  } finally {
    root.dispose();
  }
});

for (const prefix of [undefined, "", "odyssey"])
  test(
    "only a stable storage prefix admits deletion and restores its operation – " + String(prefix),
    async () => {
      const storage = deviceStorage();
      let posts = 0;
      const options = {
        storage,
        storagePrefix: prefix,
        request: async (url: string, init?: RequestInit) => {
          if (init?.method === "POST") posts++;
          if (url.includes("/sessions?")) return Response.json({ sessions: [reviewed.session] });
          return new Response(null, { status: 503 });
        },
      };
      const first = createBrainUiRoot(options);
      try {
        first.connection.handleServerMessage(capable);
        const status = await first.stores.deletions.submit(reviewed);
        expect(posts, "ephemeral requests must stop before POST").toBe(
          Number(prefix !== undefined),
        );
        expect(status).toBe(prefix === undefined ? "offline" : "checking");
      } finally {
        first.dispose();
      }
      const next = createBrainUiRoot(options);
      try {
        next.connection.handleServerMessage(capable);
        await next.stores.sessions.getState().refresh();
        expect(next.stores.deletions.blocked(target)).toBe(prefix !== undefined);
        expect(next.stores.deletions.getState().operations.length).toBe(
          Number(prefix !== undefined),
        );
        expect(next.stores.sessions.getState().sessions.length).toBe(Number(prefix === undefined));
        expect(posts).toBe(Number(prefix !== undefined));
      } finally {
        next.dispose();
      }
    },
  );

test("admission checks that the recovery record was actually stored", async () => {
  const storage = deviceStorage();
  storage.setItem = () => {};
  let posts = 0;
  const root = createBrainUiRoot({
    storage,
    storagePrefix: "ithaca",
    request: async (_url, init) => {
      if (init?.method === "POST") posts++;
      return new Response(null, { status: 503 });
    },
  });
  try {
    root.connection.handleServerMessage(capable);
    expect(await root.stores.deletions.submit(reviewed)).toBe("offline");
    expect(posts, "a silent storage failure cannot admit a deletion").toBe(0);
    expect(root.stores.deletions.getState().operations).toEqual([]);
  } finally {
    root.dispose();
  }
});

test("a peer retirement cannot write stale metadata over a concurrent receipt", async () => {
  const storage = deviceStorage();
  const post = Promise.withResolvers<Response>();
  const request = async (_url: string, init?: RequestInit) =>
    init?.method === "POST" ? post.promise : new Response(null, { status: 503 });
  const options = { storage, storagePrefix: "harbour", request };
  const first = createBrainUiRoot(options);
  let peer: ReturnType<typeof createBrainUiRoot> | undefined;
  try {
    first.connection.handleServerMessage(capable);
    const sending = first.stores.deletions.submit(reviewed);
    const op = first.stores.deletions.getState().operations[0]!;
    const key =
      "harbour:chat-deletions:v1:" + encodeURIComponent(reviewed.principal) + ":" + op.operationId;
    peer = createBrainUiRoot(options);
    peer.connection.handleServerMessage(capable);
    await settle();
    expect(peer.stores.deletions.getState().operations[0]?.operationId).toBe(op.operationId);
    const outcome = {
      operationId: op.operationId,
      status: "partial",
      generation: 2,
      stores: {
        native: "partial",
        dialogue: "removed",
        drafts: "removed",
        tasks: "removed",
        projections: "removed",
      },
      retained: [
        "independent_content",
        "effects_and_audit",
        "provider_copies",
        "backups",
        "offline_devices",
      ],
    };
    const write = storage.setItem;
    let arrived = false;
    const commit = () => {
      if (arrived) return;
      arrived = true;
      write(
        key,
        JSON.stringify({ ...op, asking: undefined, closed: Date.now(), receipt: outcome }),
      );
    };
    // Place the submitting tab's receipt in the gap between the last read
    // and a stale writer's setItem. A peer observing closure need not write.
    storage.setItem = (name, value) => {
      if (name === key) commit();
      write(name, value);
    };
    peer.connection.handleServerMessage({ ...retired, historyOwnerIds: [] });
    commit();
    expect(
      JSON.parse(storage.getItem(key)!).receipt?.status,
      "a peer must never overwrite a simultaneous receipt",
    ).toBe("partial");
    expect(peer.stores.deletions.getState().operations[0]?.closed).toBeDefined();
    post.resolve(Response.json(outcome));
    expect(await sending).toBe("settled");
  } finally {
    post.resolve(new Response(null, { status: 503 }));
    peer?.dispose();
    first.dispose();
  }
});
