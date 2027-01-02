// An End of a Google read grant whose answer arrives while its chat may be deleted, or after the
// page's login changed (#3231). The answer decides nothing then, but a chat that stays must be able
// to end the grant: the row may not stay "ending". Keyless; every request is answered here.
import { afterEach, describe, expect, test } from "bun:test";
import { endGoogleReadGrant } from "../src/components/chat/google-read-grants-panel.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { watchdogMs } from "../../../scripts/test-deadlines.js";

const CHAT = "odysseus-ithaca";
const OTHER = "odysseus-pylos";
const row = (id: string) => ({
  id,
  title: "The loom in the hall",
  backendId: "fixture",
  createdAt: 1,
  lastActiveAt: 2,
  numTurns: 1,
  totalCostUsd: 0,
});
const grant = (id: string) => ({
  id,
  operation: "gmail.search" as const,
  grantedAt: Date.UTC(2026, 6, 12),
  expiresAt: Date.UTC(2126, 6, 12),
  answeredCount: 0,
  limit: 5,
});
const hello = (principalKey: string | null) =>
  ({
    type: "server_hello",
    protocolRev: 5,
    ...(principalKey ? { principalKey } : {}),
    capabilities: { chatDeletion: true },
  }) as never;

const roots: BrainUiRoot[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) root.dispose();
});
const turns = async () => {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));
};
async function until(done: () => boolean, what: string) {
  const end = Date.now() + watchdogMs(5_000);
  while (!done()) {
    if (Date.now() > end) throw new Error("Never happened: " + what);
    await turns();
  }
}

/** A page of one login with two chats, and a host that holds the first End's answer. */
async function page(login: string | null = "odysseus") {
  const kept = new Map<string, string>();
  const live = { [CHAT]: new Set(["oar", "sail"]), [OTHER]: new Set(["oar"]) } as Record<
    string,
    Set<string>
  >;
  const first = Promise.withResolvers<Response>();
  const ends: string[] = [];
  const lists: string[] = [];
  const root = createBrainUiRoot({
    storagePrefix: "odysseus",
    storage: {
      get length() {
        return kept.size;
      },
      key: (i) => [...kept.keys()][i] ?? null,
      clear: () => kept.clear(),
      getItem: (key) => kept.get(key) ?? null,
      setItem: (key, value) => void kept.set(key, value),
      removeItem: (key) => void kept.delete(key),
    },
    request: async (url, init) => {
      const path = new URL(url, "http://localhost").pathname;
      if (path.endsWith("/google/read-grants/end")) {
        const { id: grantId } = JSON.parse(String(init?.body)) as { id: string };
        ends.push(grantId);
        if (ends.length === 1) return first.promise;
        live[CHAT]!.delete(grantId);
        return Response.json({ ended: true });
      }
      if (path.endsWith("/google/read-grants")) {
        const chat = path.includes(OTHER) ? OTHER : CHAT;
        lists.push(chat);
        return Response.json({ grants: [...live[chat]!].map(grant) });
      }
      if (path.includes("/chat-deletions/"))
        return Response.json(
          { error: "CHAT_DELETION_NOT_ADMITTED", reason: "not_admitted" },
          { status: 404 },
        );
      if (path.endsWith("/sessions")) return Response.json({ sessions: [row(CHAT), row(OTHER)] });
      if (path.endsWith("/sessions/" + CHAT))
        return Response.json({ id: CHAT, messages: [{ role: "user", content: "Whose is it?" }] });
      return new Response(null, { status: 503 }); // A lost deletion reply, among others.
    },
  });
  roots.push(root);
  const { chat, deletions } = root.stores;
  const greet = async (name: string | null) => {
    root.connection.handleServerMessage(hello(name));
    await turns();
  };
  await greet(login);
  chat.getState().setActiveSession(CHAT);
  chat.getState().setGoogleReadGrants(CHAT, [grant("oar"), grant("sail")]);
  chat.getState().setGoogleReadGrants(OTHER, [grant("oar")]);
  const ending = endGoogleReadGrant(root, CHAT, "oar");
  await until(() => ends.length === 1, "the End's request");
  expect(chat.getState().googleReadGrants[CHAT]!.ending, "ITS_END_IS_ON_ITS_WAY").toEqual(["oar"]);
  return {
    root,
    chat,
    deletions,
    greet,
    ends,
    lists,
    live,
    view: () => chat.getState().googleReadGrants[CHAT],
    async answer(how: Answer) {
      if (how === "ended") live[CHAT]!.delete("oar");
      if (how === "lost") first.reject(new TypeError("Failed to fetch"));
      else first.resolve(Response.json({ ended: how === "ended" }, { status: STATUS[how] }));
      await ending;
      await turns();
    },
    /** The reply to the deletion is lost, so the page holds the chat until the host is asked. */
    async holdForDeletion() {
      await deletions.submit({
        owner: "Odysseus",
        login: "odysseus",
        principal: "odysseus",
        expected: { backendId: "fixture", generation: 1 },
        session: row(CHAT),
      });
      expect(deletions.blocked(CHAT), "THE_CHAT_MAY_BE_DELETED").toBe(true);
    },
    async notAdmitted() {
      await deletions.check(deletions.getState().operations[0]!);
      await until(
        () => !deletions.blocked(CHAT) && !deletions.getState().validating.has(CHAT),
        "the chat is back",
      );
    },
  };
}
const STATUS = { ended: 200, "refused 403": 403, "refused 401": 401, "failed 503": 503 };
type Answer = keyof typeof STATUS | "lost";
const ANSWERS = ["ended", "refused 403", "refused 401", "failed 503", "lost"] as const;

/** Ends the grant again, as the owner would, and waits for the list after it. */
async function endAgain(t: Awaited<ReturnType<typeof page>>) {
  const before = t.lists.length;
  await endGoogleReadGrant(t.root, CHAT, "oar");
  expect(t.ends, "THE_NEXT_PRESS_REACHES_THE_HOST").toEqual(["oar", "oar"]);
  await until(() => t.lists.length > before, "the list after the End");
  await turns();
  expect(t.view()!.ended.map((g) => g.id)).toEqual(["oar"]);
  expect(t.view()!.grants!.map((g) => g.id)).toEqual(["sail"]);
}

describe("an End answered while its chat may be deleted", () => {
  for (const how of ANSWERS)
    test(`${how}: the chat turns out not deleted, and the grant can be ended`, async () => {
      const t = await page();
      await t.holdForDeletion();
      const listed = t.lists.length;
      await t.answer(how);
      expect(t.view()!.ending, "NOTHING_IS_STILL_ENDING").toEqual([]);
      expect(t.view()!.verified, "ONLY_A_NEW_LIST_SAYS_WHERE_IT_STANDS").toBe(false);
      expect(t.view()!.ended, "A_HIDDEN_CHAT_SHOWS_NO_OUTCOME").toEqual([]);
      expect(t.lists.length, "A_HIDDEN_CHAT_READS_NOTHING").toBe(listed);
      await t.notAdmitted();
      if (how !== "ended") return endAgain(t);
      // The host did end it: a press ends the other one, and the list after it settles this one.
      await endGoogleReadGrant(t.root, CHAT, "sail");
      await turns();
      expect(
        t
          .view()!
          .ended.map((g) => g.id)
          .sort(),
        "A_KEPT_END_IS_SHOWN",
      ).toEqual(["oar", "sail"]);
      expect(t.view()!.grants).toEqual([]);
    });

  for (const how of ANSWERS)
    test(`${how}: a confirmed deletion leaves no view, and no answer brings one back`, async () => {
      const t = await page();
      await t.holdForDeletion();
      t.root.connection.handleServerMessage({
        type: "chat_retired",
        sessionId: CHAT,
        historyOwnerIds: [],
        generation: 2,
      });
      expect(t.deletions.known(CHAT)).toBe(true);
      expect(t.view()).toBeUndefined();
      const listed = t.lists.length;
      await t.answer(how);
      expect(t.view(), "A_RETIRED_CHAT_STAYS_GONE").toBeUndefined();
      expect(t.lists.length).toBe(listed);
      expect(t.chat.getState().googleReadGrants[OTHER]).toMatchObject({
        verified: true,
        ending: [],
        ended: [],
      });
    });

  test("a refused End that the grant outlives is not shown as the one that ended it", async () => {
    const t = await page();
    await t.holdForDeletion();
    await t.answer("refused 403");
    await t.notAdmitted();
    t.live[CHAT]!.delete("oar"); // It lapses, or another device ends it.
    await endGoogleReadGrant(t.root, CHAT, "sail");
    await turns();
    expect(t.view()!.grants).toEqual([]);
    expect(t.view()!.ended.map((g) => g.id)).toEqual(["sail"]);
  });

  test("an answer after the chat is back settles the grant as any other", async () => {
    const t = await page();
    await t.holdForDeletion();
    await t.notAdmitted();
    await t.answer("ended");
    expect(t.view()!.ended.map((g) => g.id)).toEqual(["oar"]);
    expect(t.view()!.ending).toEqual([]);
  });
});

describe("an End answered after the page's login changed", () => {
  for (const [change, from, to] of [
    ["another login", "odysseus", "telemachus"],
    ["the first named login", null, "odysseus"],
  ] as const)
    for (const how of ANSWERS)
      test(`${how}, ${change}: the host's list decides, and the grant can be ended`, async () => {
        const t = await page(from);
        await t.greet(to);
        await until(
          () => !t.deletions.getState().validating.has(CHAT) && !!t.view(),
          "the chat is checked",
        );
        const listed = t.lists.length;
        // What this login is told does not depend on the earlier login's answer.
        if (how === "ended") t.live[CHAT]!.add("anchor");
        await t.answer(how);
        await until(() => t.lists.length > listed && t.view()!.verified, "a new list");
        expect(t.lists.slice(listed), "ONE_LIST").toEqual([CHAT]);
        expect(t.view()!.ending, "NOTHING_IS_STILL_ENDING").toEqual([]);
        expect(t.view()!.ended, "ANOTHER_LOGINS_ANSWER_ENDS_NOTHING_HERE").toEqual([]);
        expect(t.view()!.grants!.map((g) => g.id)).toEqual(
          how === "ended" ? ["sail", "anchor"] : ["oar", "sail"],
        );
        expect(
          t.root.stores.connection.getState().lastError,
          "NO_ERROR_OF_ANOTHER_LOGIN",
        ).toBeNull();
        if (how !== "ended") await endAgain(t);
      });
});
