import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STALE_SAFETY_ADMISSION } from "@schlessera/brain-ui-sdk/internal";
import { createKeyedLock, type BackendBridge } from "@schlessera/brain-ui-sdk/server";
import { createActivityStore } from "../src/activity/store.js";
import { createActivityStream } from "../src/activity/stream.js";
import { createUiDb } from "../src/db/client.js";
import { WsHost } from "../src/ws/host.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { makeBridge } from "../src/ws/bridge.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { until } from "./helpers/pending-follow-ups.js";
import type { RunningTurn } from "../src/ws/turns.js";

async function fixture(voice = false, backendId = "claude") {
  const root = mkdtempSync(join(tmpdir(), "claude-parent-effects-"));
  const db = createUiDb(":memory:");
  let authorized = true,
    sends = 0;
  const store = createActivityStore(db, { writer: "claude-parent-test" });
  const stream = createActivityStream(store);
  const host = new WsHost({
    brainPath: root,
    registry: createStaticBackendRegistry([makeFakeBackend({ id: backendId })], backendId),
    catalog: createSessionCatalog(() => db),
    activity: {
      store,
      stream,
      query: () => {
        sends++;
        return {};
      },
    },
    isPrincipalAuthorized: () => authorized,
    scratchPrune: async () => {
      sends++;
    },
  });
  host.clients.add(
    {
      send: (text) => {
        sends++;
        const frame = JSON.parse(text);
        for (const pending of [
          host.coordinator.pendingAskUserList,
          host.coordinator.pendingAskUserRank,
          host.coordinator.pendingAskUserForm,
        ])
          pending.get(frame.requestId)?.resolve({ status: "closed", reason: "cancelled" } as never);
      },
    },
    "odysseus",
  );
  const authorization = host.coordinator.openAuthorization({
    principalId: "odysseus",
    valid: true,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  const turn = {
    turnId: "raft-turn",
    principalId: "odysseus",
    authorization,
    startedAt: 1,
    abortController: new AbortController(),
    ...(voice ? { work: { posture: "voice" } } : {}),
  } as RunningTurn;
  const bridge = await makeBridge(host, turn, {
    promptText: "Odysseus",
    backendId,
    bridgeToolPrefix: backendId === "claude" ? "mcp__brain-ui__" : "",
    applicationPolicy: { lock: createKeyedLock(), available: ["write"], autoAllowed: ["write"] },
  });
  return {
    bridge,
    turn,
    revoke: () => {
      authorized = false;
    },
    sent: () => sends,
    /** How an effect answers the worker, or that it reached the browser first. */
    async outcome(name: keyof BackendBridge, args: unknown[]) {
      const before = sends;
      let answer: string | undefined;
      void (bridge[name] as (...args: unknown[]) => Promise<unknown>)(...args).then(
        () => (answer = "ran"),
        (error) => (answer = String(error)),
      );
      await until(() => answer !== undefined || sends > before, `${name} to answer`);
      return sends > before ? "reached the browser" : answer;
    },
    card: (toolUseId: string) => host.coordinator.pendingApprovals.get(toolUseId),
    cleanup() {
      authorization.release();
      host.close();
      stream.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
/**
 * The shipped backends and one the host does not know (#2538): these limits
 * follow from the turn, never from the backend's name.
 */
const BACKENDS = ["claude", "pi", "odyssey"] as const;
const EFFECTS = [
  "requestPermission",
  "askUser",
  "askUserList",
  "askUserRank",
  "askUserForm",
  "getLocation",
  "queryActivity",
  "requestMask",
  "requestImageMarkup",
  "pruneScratch",
] as const;
/** What the host offers only to the shipped backends. */
const SHIPPED_ONLY: readonly string[] = ["requestImageMarkup"];
const offered = (backendId: string, name: string) =>
  backendId === "odyssey" ? !SHIPPED_ONLY.includes(name) : name !== "pruneScratch";

test.each(
  BACKENDS.flatMap((id) => EFFECTS.map((name): [string, (typeof EFFECTS)[number]] => [id, name])),
)(
  "%s parent %s rechecks server authority even when the worker skipped permission hooks",
  async (backendId, name) => {
    const f = await fixture(false, backendId);
    try {
      if (!offered(backendId, name)) {
        expect(f.bridge[name], "NOT_OFFERED").toBeUndefined();
        return;
      }
      f.revoke();
      const args =
        name === "requestPermission"
          ? [{ toolUseId: "raft", toolName: "Write", input: {} }]
          : name === "requestMask"
            ? ["assets/raft.png"]
            : name === "requestImageMarkup"
              ? [{ imagePath: "assets/raft.png" }]
              : ["raft", []];
      expect(await f.outcome(name, args)).toContain("current principal authority");
      expect(f.sent(), "refused parent effect never sends or prunes").toBe(0);
    } finally {
      f.cleanup();
    }
  },
);
test.each([...BACKENDS])(
  "%s voice parent executors refuse visual cards and masks without widening membership",
  async (backendId) => {
    const f = await fixture(true, backendId);
    try {
      for (const name of [
        "askUserList",
        "askUserRank",
        "askUserForm",
        "requestMask",
        "requestImageMarkup",
        "pruneScratch",
      ] as const) {
        if (!offered(backendId, name)) {
          expect(f.bridge[name], `NOT_OFFERED ${name}`).toBeUndefined();
          continue;
        }
        expect(await f.outcome(name, ["raft", []]), name).toContain("outside the voice membership");
      }
      expect(
        await f.bridge.requestPermission({ toolUseId: "raft", toolName: "Write", input: {} }),
      ).toEqual({ behavior: "deny", message: "Voice cannot grant tools." });
      expect(f.sent()).toBe(0);
    } finally {
      f.cleanup();
    }
  },
);
test.each([...BACKENDS])(
  "%s: a card raised before revocation can no longer be granted",
  async (id) => {
    const f = await fixture(false, id);
    try {
      const decision = f.bridge.requestPermission({
        toolUseId: "raft",
        toolName: "Bash",
        input: {},
      });
      await until(() => f.card("raft") !== undefined, "the approval card");
      // What the host asks before it applies an answer.
      expect(f.card("raft")!.revalidate!(), "CURRENT").toBeNull();
      f.revoke();
      expect(f.card("raft")!.revalidate!(), "REVOKED").toBe(STALE_SAFETY_ADMISSION);
      f.card("raft")!.resolve({ behavior: "deny", message: "cleanup" });
      await decision;
    } finally {
      f.cleanup();
    }
  },
);
test("a mask application needs the exact browser submission from this live turn", async () => {
  const f = await fixture();
  try {
    expect(
      (
        await f.bridge.applyImageMask!({
          imagePath: "assets/raft.png",
          maskPath: "assets/raft-mask.png",
          png: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        })
      ).code,
    ).toBe("permission_denied");
    expect(f.sent()).toBe(0);
  } finally {
    f.cleanup();
  }
});

test("pi PNG application requires a matching browser submission", async () => {
  const f = await fixture(false, "pi");
  try {
    expect(f.bridge.applyImageMask, "the host installs Pi's shared PNG route").toBeDefined();
    expect(
      (
        await f.bridge.applyImageMask!({
          imagePath: "assets/raft.png",
          maskPath: "assets/raft.mask.png",
          png: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        })
      ).code,
    ).toBe("permission_denied");
    expect(f.sent()).toBe(0);
  } finally {
    f.cleanup();
  }
});
