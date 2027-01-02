/**
 * `request_secret` through the host (#5703): the bridge asks only a client of
 * the turn's principal that can show the card, the owner's value goes over
 * the secret request route straight into the real host store, and the tool
 * result the host composes holds the name and the outcome, never the value.
 * No frame sent to any client carries it. Only the human owner stores; a
 * decline, a drained turn and a refused value store nothing.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import { handleRequestSecret, type BackendBridge } from "@schlessera/brain-ui-sdk/server";
import {
  REQUEST_SECRET_PLACEMENTS,
  type RequestSecretCall,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { SECRET_CAPTURE_CAPABILITY } from "@schlessera/brain-ui-sdk/protocol";
import { SECRET_PLACEMENT_NAMES } from "@schlessera/brain-host-runtime/internal";

import type { AppEnv } from "../src/app-env.js";
import { createUiDb } from "../src/db/client.js";
import { WsHost } from "../src/ws/host.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { makeBridge } from "../src/ws/bridge.js";
import { createWsHandlers } from "../src/ws/connection.js";
import { until } from "../../../tests/helpers/until";
import type { WSContext } from "../src/ws/clients.js";
import { createSecretRequestRoutes } from "../src/routes/secret-requests.js";
import { secretsWorkerMasks } from "../src/secrets/home.js";
import {
  createHostSecretStore,
  SECRET_VALUE_MAX,
  type HostSecretStore,
} from "../src/secrets/store.js";
import type { GoogleHomeLayout } from "../src/google/home.js";
import type { RunningTurn } from "../src/ws/turns.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { hostBrain } from "./helpers/host-brain.js";

const ROOT = resolve(import.meta.dir, "../../..");
const KEY = "odysseus-secrets-key-0123456789abcdefghij";
const SENTINEL = "odysseus-sentinel-capture-3b9e61d2";
const NAME = "ITHACA_HARBOUR";
const ORIGIN = "https://api.ithaca.invalid";
const CALL: RequestSecretCall = {
  name: NAME,
  purpose: "The harbour-schedule skill reads tomorrow's berths.",
  origins: [ORIGIN],
  placement: "bearer",
};

/** Who the route sees: the turn's principal, as the human owner or as a delegated agent. */
type Caller = "owner" | "agent" | "stranger";
let server: ReturnType<typeof Bun.serve>;
let current: { host: WsHost; store: HostSecretStore } | undefined;
beforeAll(() => {
  const app = new Hono<AppEnv>()
    .use("*", async (c, next) => {
      const caller = (c.req.header("x-odysseus-caller") ?? "owner") as Caller;
      c.set(
        "principal",
        (caller === "owner"
          ? { id: "odysseus", kind: "owner", authMethod: "password" }
          : caller === "agent"
            ? { id: "odysseus", kind: "agent", authMethod: "delegated" }
            : { id: "athena", kind: "owner", authMethod: "password" }) as never,
      );
      await next();
    })
    .route(
      "/api",
      createSecretRequestRoutes(
        {
          peekSecret: (...a) => current!.host.coordinator.peekSecret(...a),
          claimSecret: (...a) => current!.host.coordinator.claimSecret(...a),
        },
        { put: (...a) => current!.store.put(...a) },
        false,
        // The host's owner rule: an owner login, never a delegated agent.
        (principal) => principal.kind === "owner" && principal.authMethod !== "delegated",
      ),
    );
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
});
afterAll(() => server.stop(true));

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A real host store in a home under the repository's own tmp directory, outside every temp area. */
function realStore(options: { home?: boolean } = {}): HostSecretStore {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-secret-capture-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const brain = join(root, "brain"),
    state = join(root, "state"),
    serverHome = join(root, "server-home"),
    temp = join(root, "temp"),
    home = join(root, "secrets-home");
  for (const path of [brain, state, serverHome, temp]) mkdirSync(path, { recursive: true });
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  const layout: GoogleHomeLayout = {
    brainPath: brain,
    dbPath: join(state, "ui.db"),
    workerMounts: [serverHome],
    tempAreas: [temp],
  };
  const chosen = options.home === false ? undefined : home;
  const masks = secretsWorkerMasks(chosen, layout, { hold: true });
  cleanups.push(() => masks.close());
  return createHostSecretStore({ home: chosen, key: KEY, layout, mask: masks.home });
}

type Answer =
  | { kind: "submit"; values: string[]; caller?: Caller; turnId?: string }
  | { kind: "decline"; caller?: Caller }
  | { kind: "nothing" };

/** POST to the secret request route as the browser does, with its exact Origin. */
function post(path: string, turnId: string, caller: Caller, body?: unknown) {
  return fetch(`http://127.0.0.1:${server.port}/api${path}?turnId=${encodeURIComponent(turnId)}`, {
    method: "POST",
    headers: {
      origin: `http://127.0.0.1:${server.port}`,
      "x-odysseus-caller": caller,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function fixture(
  options: {
    backendId?: "claude" | "pi";
    answer?: Answer;
    capable?: boolean;
    voice?: boolean;
    store?: HostSecretStore;
    /** Whether the turn's principal is the host's owner. Default true. */
    owner?: boolean;
  } = {},
) {
  const backendId = options.backendId ?? "claude";
  const store = options.store ?? realStore();
  const db = createUiDb(":memory:");
  const host = new WsHost({
    brainPath: hostBrain(),
    registry: createStaticBackendRegistry([makeFakeBackend({ id: backendId })], backendId),
    catalog: createSessionCatalog(() => db),
    isPrincipalAuthorized: () => true,
    secretStore: store,
    secretRelay: {
      store,
      allowRanges: () => [],
      owner: (principalId) => (options.owner ?? true) && principalId === "odysseus",
    },
  });
  current = { host, store };
  /** Every frame any client was sent, as the bytes that went out. */
  const sent: string[] = [];
  const responses: Array<Promise<{ status: number; text: string }>> = [];
  const answer = options.answer ?? { kind: "submit", values: [SENTINEL] };
  const ws = {
    send(text: string) {
      sent.push(text);
      const frame = JSON.parse(text) as Record<string, unknown>;
      if (frame.type !== "secret_request") return;
      const turnId = frame.turnId as string;
      if (answer.kind === "decline")
        responses.push(
          post(frame.declinePath as string, turnId, answer.caller ?? "owner").then(async (r) => ({
            status: r.status,
            text: await r.text(),
          })),
        );
      else if (answer.kind === "submit")
        // One after the other, as an owner retries after a refusal.
        responses.push(
          (async () => {
            let last = { status: 0, text: "" };
            for (const value of answer.values) {
              const r = await post(
                frame.submitPath as string,
                answer.turnId ?? turnId,
                answer.caller ?? "owner",
                { value },
              );
              last = { status: r.status, text: await r.text() };
              (answered as { status: number; text: string }[]).push(last);
            }
            return last;
          })(),
        );
    },
  };
  const answered: { status: number; text: string }[] = [];
  host.clients.add(ws, "odysseus");
  if (options.capable ?? true)
    host.clients.setCapabilities(ws, { [SECRET_CAPTURE_CAPABILITY]: true });
  // A client of another account never sees the card.
  const stranger = {
    sent: [] as string[],
    send(text: string) {
      stranger.sent.push(text);
    },
  };
  host.clients.add(stranger, "athena");
  host.clients.setCapabilities(stranger, { [SECRET_CAPTURE_CAPABILITY]: true });
  const live = host.coordinator.openAuthorization({
    principalId: "odysseus",
    valid: true,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  const turn = {
    turnId: "harbour-turn",
    principalId: "odysseus",
    authorization: live,
    startedAt: 1,
    abortController: new AbortController(),
    queue: [],
    pendingCancellationPrincipalIds: [],
    ...(options.voice ? { work: { posture: "voice" } } : {}),
  } as unknown as RunningTurn;
  const bridge = (await makeBridge(host, turn, {
    promptText: "Odysseus wires the harbour skill",
    backendId,
    bridgeToolPrefix: backendId === "claude" ? "mcp__brain-ui__" : "",
  })) as BackendBridge;
  cleanups.push(() => {
    live.release();
    host.close();
    db.close();
  });
  const frames = () => sent.map((text) => JSON.parse(text) as Record<string, unknown>);
  return { host, store, bridge, turn, sent, frames, stranger, responses, answered, ws };
}

describe("request_secret", () => {
  test("the host's placements are the tool's placements", () => {
    expect([...REQUEST_SECRET_PLACEMENTS]).toEqual([...SECRET_PLACEMENT_NAMES]);
  });

  test.each(["claude", "pi"] as const)(
    "%s: the owner's value reaches the store, and neither the tool result nor any frame holds it",
    async (backendId) => {
      const f = await fixture({ backendId });
      expect(
        f.bridge.requestSecret,
        "both interactive backends get the host operation",
      ).toBeDefined();
      const result = await f.bridge.requestSecret!(CALL);
      // Asserted first, so a result that holds the value fails by this name.
      expect(JSON.stringify(result), "CAPTURE_RESULT_HOLDS_NO_VALUE").not.toContain(SENTINEL);
      expect(result).toEqual({ name: NAME, stored: true });
      // What the model reads, as the backend's handler builds it from the host's answer.
      const handled = await handleRequestSecret(
        { name: NAME, purpose: CALL.purpose, origins: [ORIGIN] },
        { requestSecret: () => f.bridge.requestSecret!(CALL) },
      );
      expect(handled.isError).toBe(false);
      expect(handled.text, "CAPTURE_RESULT_HOLDS_NO_VALUE").not.toContain(SENTINEL);
      expect(JSON.parse(handled.text)).toEqual({ name: NAME, stored: true });
      // The value is in the store, bound as the call asked.
      expect(await f.store.relaySecret(NAME)).toEqual({
        value: SENTINEL,
        origins: [ORIGIN],
        placement: "bearer",
      });
      // The card named the secret, its purpose and destinations, and nothing it replaced.
      const request = f.frames().find((frame) => frame.type === "secret_request")!;
      expect(request).toMatchObject({
        name: NAME,
        purpose: CALL.purpose,
        origins: [ORIGIN],
        placement: "bearer",
        existing: null,
        turnId: "harbour-turn",
      });
      expect(request.submitPath).toBe(`/secret-requests/${request.requestId}`);
      expect(request.declinePath).toBe(`/secret-requests/${request.requestId}/decline`);
      expect(request.requestId).toMatch(/^secret-[0-9a-f-]{36}$/);
      expect(
        f.frames().filter((frame) => frame.type === "secret_request_closed"),
        "every card closes as stored",
      ).toEqual([
        expect.objectContaining({ requestId: request.requestId, outcome: "stored" }),
        expect.objectContaining({ outcome: "stored" }),
      ]);
      for (const text of [...f.sent, ...f.stranger.sent])
        expect(text, "CAPTURE_FRAME_HOLDS_NO_VALUE").not.toContain(SENTINEL);
      expect(f.stranger.sent, "another account's client never sees the card").toEqual([]);
      for (const response of await Promise.all(f.responses)) {
        expect(response.status).toBe(200);
        expect(response.text, "CAPTURE_RESPONSE_HOLDS_NO_VALUE").not.toContain(SENTINEL);
      }
    },
  );

  test("a delegated agent principal is refused and nothing is stored", async () => {
    const f = await fixture({ answer: { kind: "submit", values: [SENTINEL], caller: "agent" } });
    const pending = f.bridge.requestSecret!(CALL);
    pending.catch(() => {});
    while (f.answered.length === 0) await Bun.sleep(5);
    expect(f.answered[0]!.status, "DELEGATED_PRINCIPAL_REFUSED").toBe(403);
    expect(JSON.parse(f.answered[0]!.text).error).toBe("Owner access required");
    expect(await f.store.relaySecret(NAME), "NOTHING_STORED_FOR_DELEGATE").toBeUndefined();
    // The request is still open for the owner; the turn's end withdraws it.
    const request = f.frames().find((frame) => frame.type === "secret_request")!;
    expect(f.host.coordinator.peekSecret(request.requestId as string)).toBeDefined();
    f.host.coordinator.drainPendingForTurn(f.turn, "The turn ended.");
    await expect(pending).rejects.toThrow("The turn ended.");
  });

  test("another account or another turn finds no request to answer", async () => {
    const f = await fixture({ answer: { kind: "nothing" } });
    const pending = f.bridge.requestSecret!(CALL);
    pending.catch(() => {});
    while (!f.frames().some((frame) => frame.type === "secret_request")) await Bun.sleep(5);
    const request = f.frames().find((frame) => frame.type === "secret_request")!;
    const submit = request.submitPath as string;
    expect((await post(submit, "harbour-turn", "stranger", { value: SENTINEL })).status).toBe(404);
    expect((await post(submit, "other-turn", "owner", { value: SENTINEL })).status).toBe(404);
    expect((await post(request.declinePath as string, "other-turn", "owner")).status).toBe(404);
    const crossSite = await fetch(
      `http://127.0.0.1:${server.port}/api${submit}?turnId=harbour-turn`,
      {
        method: "POST",
        headers: { origin: "https://suitors.invalid", "content-type": "application/json" },
        body: JSON.stringify({ value: SENTINEL }),
      },
    );
    expect(crossSite.status, "a write needs the exact Origin").toBe(403);
    expect(await f.store.relaySecret(NAME)).toBeUndefined();
    f.host.coordinator.claimSecret(request.requestId as string)!.reject(new Error("closed"));
    await expect(pending).rejects.toThrow("closed");
  });

  test("a decline answers stored:false and stores nothing", async () => {
    const f = await fixture({ answer: { kind: "decline" } });
    const result = await f.bridge.requestSecret!(CALL);
    expect(result).toEqual({ name: NAME, stored: false, reason: "declined" });
    expect(await f.store.relaySecret(NAME)).toBeUndefined();
    expect(f.frames().find((frame) => frame.type === "secret_request_closed")).toMatchObject({
      outcome: "declined",
    });
  });

  test("a drained turn withdraws the card, and a late value finds nothing to answer", async () => {
    const f = await fixture({ answer: { kind: "nothing" } });
    const pending = f.bridge.requestSecret!(CALL);
    pending.catch(() => {});
    while (!f.frames().some((frame) => frame.type === "secret_request")) await Bun.sleep(5);
    const request = f.frames().find((frame) => frame.type === "secret_request")!;
    f.host.coordinator.cancelTurn(f.turn, "The owner stopped the turn.");
    await expect(pending).rejects.toThrow("The owner stopped the turn.");
    expect(f.frames().find((frame) => frame.type === "secret_request_closed")).toMatchObject({
      requestId: request.requestId,
      outcome: "withdrawn",
    });
    const late = await post(request.submitPath as string, "harbour-turn", "owner", {
      value: SENTINEL,
    });
    expect(late.status).toBe(404);
    expect(await f.store.relaySecret(NAME)).toBeUndefined();
    // A request raised after the drain never opens a card.
    await expect(f.bridge.requestSecret!(CALL)).rejects.toThrow();
    expect(f.frames().filter((frame) => frame.type === "secret_request")).toHaveLength(1);
  });

  test("a line break or an over-long value is refused at capture, and the card stays for a good one", async () => {
    const f = await fixture({
      answer: {
        kind: "submit",
        values: [`odysseus\r\nx-injected: 1`, "o".repeat(SECRET_VALUE_MAX + 1), SENTINEL],
      },
    });
    const result = await f.bridge.requestSecret!(CALL);
    expect(result).toEqual({ name: NAME, stored: true });
    await Promise.all(f.responses);
    expect(f.answered.map((a) => a.status)).toEqual([400, 400, 200]);
    expect(JSON.parse(f.answered[0]!.text).reason, "CAPTURE_REFUSES_LINE_BREAK").toBe(
      "value_line_break",
    );
    expect(JSON.parse(f.answered[1]!.text).reason, "CAPTURE_REFUSES_OVER_LONG").toBe(
      "value_too_long",
    );
    expect((await f.store.relaySecret(NAME))!.value).toBe(SENTINEL);
  });

  test("the card names what a stored secret of the name is bound to now", async () => {
    const store = realStore();
    expect(
      (
        await store.put(NAME, {
          value: "odysseus-old-value",
          binding: { origins: [ORIGIN], placement: "x-api-key" },
        })
      ).ok,
    ).toBe(true);
    const f = await fixture({ store });
    const widened = { ...CALL, origins: [ORIGIN, "https://berths.ithaca.invalid"] };
    expect(await f.bridge.requestSecret!(widened)).toEqual({ name: NAME, stored: true });
    const request = f.frames().find((frame) => frame.type === "secret_request")!;
    expect(request.existing).toMatchObject({ origins: [ORIGIN], placement: "x-api-key" });
    expect(JSON.stringify(request)).not.toContain("odysseus-old-value");
    // Widening re-entered the value, so the new binding holds.
    expect(await store.relaySecret(NAME)).toEqual({
      value: SENTINEL,
      origins: widened.origins,
      placement: "bearer",
    });
  });

  test("an unavailable store refuses with its reason before any card", async () => {
    const f = await fixture({ store: realStore({ home: false }) });
    await expect(f.bridge.requestSecret!(CALL)).rejects.toThrow(
      "Host secrets are unavailable on this host (home_unset): BRAIN_UI_SECRETS_HOME is not set.",
    );
    expect(f.frames().filter((frame) => frame.type === "secret_request")).toEqual([]);
  });

  test("a turn without a capable client, or a voice turn, opens no card", async () => {
    const incapable = await fixture({ capable: false });
    await expect(incapable.bridge.requestSecret!(CALL)).rejects.toThrow("can show the secret card");
    const voice = await fixture({ voice: true });
    await expect(voice.bridge.requestSecret!(CALL)).rejects.toThrow("outside the voice membership");
    for (const f of [incapable, voice])
      expect(f.frames().filter((frame) => frame.type === "secret_request")).toEqual([]);
  });

  test("a card survives its client's disconnect and is shown again to a capable client that reconnects", async () => {
    const f = await fixture({ answer: { kind: "nothing" } });
    const pending = f.bridge.requestSecret!(CALL);
    const settled = pending.then(
      (value) => value,
      (error: unknown) => error,
    );
    await until(() => f.frames().some((frame) => frame.type === "secret_request"));
    const first = f.frames().find((frame) => frame.type === "secret_request")!;
    // The phone's socket drops with the screen: the only capable client is gone.
    f.host.clients.remove(f.ws as never);
    const principal = { id: "odysseus", kind: "owner", authMethod: "password" } as never;
    const connect = async () => {
      const sent: string[] = [];
      const ws = {
        send: (text: string) => void sent.push(text),
        close() {},
        readyState: 1,
      } as WSContext;
      const handlers = createWsHandlers(f.host, principal);
      await handlers.onOpen(undefined as never, ws);
      handlers.onMessage(
        {
          data: JSON.stringify({
            type: "client_hello",
            protocolRev: 5,
            capabilities: { secretCapture: true },
          }),
        } as MessageEvent,
        ws,
      );
      return { handlers, ws, sent };
    };
    // A connection that opens and closes again, with no capable client left, withdraws nothing.
    const brief = await connect();
    brief.handlers.onClose({ code: 1001 } as never, brief.ws);
    expect(
      f.host.coordinator.peekSecret(first.requestId as string),
      "CARD_SURVIVES_DISCONNECT",
    ).toBeDefined();
    const back = await connect();
    const resent = back.sent
      .map((text) => JSON.parse(text) as Record<string, unknown>)
      .filter((frame) => frame.type === "secret_request");
    expect(resent, "CARD_RESENT_ON_RECONNECT").toEqual([first]);
    const answer = await post(first.submitPath as string, first.turnId as string, "owner", {
      value: SENTINEL,
    });
    expect(answer.status).toBe(200);
    expect(await settled).toEqual({ name: NAME, stored: true });
  });

  test("a turn that is not the owner's opens no card and learns nothing of a stored binding", async () => {
    const store = realStore();
    await store.put(NAME, { value: SENTINEL, binding: { origins: [ORIGIN], placement: "bearer" } });
    const stranger = await fixture({ owner: false, store });
    await expect(stranger.bridge.requestSecret!(CALL), "NON_OWNER_TURN_REFUSED").rejects.toThrow(
      "Only the host's owner can store a host secret",
    );
    expect(
      stranger.frames().filter((frame) => frame.type === "secret_request"),
      "NO_CARD_FOR_NON_OWNER",
    ).toEqual([]);
  });
});
