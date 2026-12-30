/**
 * The cast and host of the session-ownership tests (#5931, #5939). Odysseus signs in on the ship and again at Ithaca,
 * one account on two devices. Penelope reaches the host as a proxy user and Mentor as a delegated agent: each is its
 * own account. Every WebSocket connection is a real `WsHost` connection (`createWsHandlers`), and the HTTP session
 * routes are mounted over the same host and database as `createApp` mounts them, so what a socket or a request
 * received is what production sends it. Copied from `ws-session-ownership.test.ts` (#5931), whose own copy stays put.
 */
import { spyOn } from "bun:test";
import { Hono } from "hono";
import { workerHostBoundary } from "@schlessera/brain-host-runtime/internal";
import type { ServerMessage, SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type {
  AgentBackend,
  BackendBridge,
  StartTurnRequest,
} from "@schlessera/brain-ui-sdk/server";
import { until } from "../../../../tests/helpers/until";
import type { AppEnv } from "../../src/app-env";
import { createActivityStore } from "../../src/activity/store";
import { createActivityStream } from "../../src/activity/stream";
import { createStaticBackendRegistry } from "../../src/agent/backend";
import { createUiDb } from "../../src/db/client";
import type { AuthMode } from "../../src/middleware/auth";
import {
  createPrincipal,
  isUsablePrincipal,
  resolveAmbientPrincipal,
  resolvePrincipal,
  type Principal,
} from "../../src/db/principals";
import { createSessionRecoveryRoutes } from "../../src/routes/session-recovery";
import { createSessionRoutes } from "../../src/routes/sessions";
import type { WSContext } from "../../src/ws/clients";
import { createWsHandlers } from "../../src/ws/connection";
import { WsHost } from "../../src/ws/host";
import { supportsSessionRecovery } from "../../src/ws/recovery";
import { createSessionCatalog } from "../../src/ws/session-catalog";
import { mayActOnSession } from "../../src/ws/session-recovery";
import { fakeLiveProvider } from "./live-conversation";
import { hostBrain } from "./host-brain";

export const SESSION = "ithaca-voyage";
/** An id no catalog, coordinator or backend knows: what an unknown session is told is the reference. */
export const UNKNOWN = "voyage-never-sailed";
export const HISTORY: SessionHistoryMessage[] = [
  { role: "user", content: "Set sail for Ithaca", toolCalls: [] },
  { role: "assistant", content: "The suitors crowd the hall at Ithaca.", toolCalls: [] },
];
const SUMMARY = "Odysseus sails for Ithaca; the suitors wait in the hall.";

export type Frame = ServerMessage & Record<string, unknown>;

/**
 * `conversation`: the host offers a keyless live-conversation provider. `authMode`: the host's auth mode, which the
 * catalog places a chat with no ownership record by (#5940), as `createApp` gives it; absent, the catalog decides
 * nothing for such a chat. `activity`: the host keeps Activity over the same database, through a synchronous store.
 * Each call registers its teardown on `cleanups`, which the test file drains after every test.
 */
export async function ownershipFixture(
  cleanups: (() => unknown)[],
  options: { conversation?: boolean; authMode?: AuthMode; activity?: boolean } = {},
) {
  const db = createUiDb(":memory:");
  const ship = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus on the ship",
    ttlSeconds: 3600,
  });
  const home = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus at Ithaca",
    ttlSeconds: 3600,
  });
  const mentor = createPrincipal(db, {
    authMethod: "delegated",
    label: "Mentor",
    createdBy: ship.id,
    ttlSeconds: 3600,
  });
  const penelope = resolveAmbientPrincipal(db, "proxy", "penelope", "Penelope");
  /** The ids each new chat takes, in start order; a resumed chat keeps its own. */
  const names = [SESSION, "loom-of-penelope", "hall-of-aeolus", "isle-of-calypso"];
  /** Chats this backend holds a transcript for. */
  const held = new Set<string>();
  const starts: StartTurnRequest[] = [];
  /** Every session whose history the backend was asked for, in order. */
  const histories: string[] = [];
  const bridges: BackendBridge[] = [];
  /** Ends each started interactive turn, in start order, as its backend would on its own. */
  const finishers: (() => void)[] = [];
  /** While set, a new chat's turn runs before its backend names the session. */
  let announcing: Promise<void> | undefined;
  const backend: AgentBackend = {
    id: "fake",
    bridgeToolPrefix: "",
    capabilities: {
      resume: true,
      permissions: true,
      thinking: false,
      attachments: false,
      askUser: true,
      costReporting: false,
      concurrentSessions: true,
      followUp: true,
      autonomous: true,
    },
    async followUp() {},
    async listProfiles() {
      return [{ id: "default", label: "Default" }];
    },
    async startTurn(request: StartTurnRequest) {
      starts.push(request);
      const { bridge, signal } = request;
      if (request.autonomous) {
        bridge.emit({ type: "text_delta", text: SUMMARY });
        bridge.emit({
          type: "result",
          sessionId: "summary",
          isError: false,
          outcome: "success",
          durationMs: 1,
          numTurns: 1,
        });
        return;
      }
      if (request.sessionId === undefined) await announcing;
      const sessionId = request.sessionId ?? names.shift()!;
      held.add(sessionId);
      bridge.emit({
        type: "session_info",
        sessionId,
        isNew: request.sessionId === undefined,
        providerId: "default",
      });
      bridges.push(bridge);
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
        finishers.push(resolve);
      });
    },
    async listSessions() {
      return [...held].map((id, index) => ({
        id,
        title: `The ${id.replaceAll("-", " ")}`,
        createdAt: index + 1,
        lastActiveAt: index + 1,
        totalCostUsd: 0,
        numTurns: 1,
      }));
    },
    async getHistory(sessionId: string) {
      histories.push(sessionId);
      return held.has(sessionId) ? HISTORY : [];
    },
  };
  const live = options.conversation ? fakeLiveProvider() : undefined;
  const store = options.activity
    ? createActivityStore(db, { writer: "session-ownership", pricing: { resolve: () => null } })
    : undefined;
  const host = new WsHost({
    brainPath: hostBrain(),
    ...(store
      ? { activity: { store, stream: createActivityStream(store), governanceDb: db } }
      : {}),
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog: createSessionCatalog(
      () => db,
      undefined,
      undefined,
      undefined,
      options.authMode ? { authMode: options.authMode } : {},
    ),
    googleOwner: (principal) => principal.kind === "owner",
    // As `createApp` wires it: a typed request from a usable principal binds the chat it creates to it (#3337).
    isPrincipalAuthorized: (id) => {
      const current = resolvePrincipal(db, id);
      return current !== null && isUsablePrincipal(current, Date.now());
    },
    ...(live ? { conversationProvider: live.provider } : {}),
  });
  // The summary run's worker-host probe: no worker starts here.
  const probe = spyOn(workerHostBoundary, "probe").mockReturnValue({ ok: true } as never);
  cleanups.push(() => db.close());
  cleanups.push(() => host.close());
  cleanups.push(() => probe.mockRestore());

  /** The session routes over this host, mounted as `createApp` mounts them; the caller names itself by header. */
  const googleAsked: string[] = [];
  const http = new Hono<AppEnv>();
  http.use("*", async (c, next) => {
    const id = c.req.header("x-odysseus-principal");
    const principal = id ? resolvePrincipal(db, id) : null;
    if (principal) c.set("principal", principal);
    await next();
  });
  http.route(
    "/api",
    createSessionRoutes({
      registry: host.registry,
      db,
      // Not owner-filtered, unlike `createApp`'s: the route must not ask it about another account's chat at all.
      googleReadAnswers: (id) => {
        googleAsked.push(id);
        return [];
      },
      labels: host.labels !== null,
      prepareHistory: (id, messages) => host.prepareHistory(id, messages),
      settled: () => host.historySettled(),
      retired: (target) => host.catalog.chatRetired?.(target) === true,
      owns: (id, principalId) => mayActOnSession(host, id, principalId),
    }),
  );
  if (!supportsSessionRecovery(host)) throw new Error("the fixture catalog records accepted work");
  http.route("/api", createSessionRecoveryRoutes(host));

  const device = async (principal: Principal) => {
    const frames: Frame[] = [];
    const ws: WSContext = { send: (data: string) => frames.push(JSON.parse(data) as Frame) };
    const handlers = createWsHandlers(host, principal);
    await handlers.onOpen(undefined as never, ws);
    const send = (frame: Record<string, unknown>) =>
      handlers.onMessage(
        {
          data: JSON.stringify(
            frame.type === "conversation_start" && !("disclosed" in frame)
              ? { ...frame, disclosed: host.conversations?.profile(false) }
              : frame,
          ),
        } as MessageEvent,
        ws,
      );
    let probes = 0;
    /** Every frame this socket sent before now has reached its handler: a ping is answered after them. */
    const flush = async () => {
      const probeId = `probe-${++probes}`;
      send({ type: "ping", probeId });
      await until(
        () => frames.some((frame) => frame.type === "pong" && frame.probeId === probeId),
        `${principal.label}'s pong`,
      );
    };
    send({
      type: "client_hello",
      protocolRev: 5,
      capabilities: { toolResolution: true, followUpQueue: true },
    });
    await flush();
    /** What this socket received in answer to `frame`, once `settled` holds of it (and every pong dropped). */
    const answer = async (
      frame: Record<string, unknown>,
      settled: (frames: Frame[]) => boolean,
      what: string,
    ) => {
      const from = frames.length;
      send(frame);
      await until(
        () => settled(frames.slice(from)),
        () => ({ what, frames: frames.slice(from) }),
      );
      await flush();
      return frames.slice(from).filter((x) => x.type !== "pong");
    };
    return {
      principal,
      frames,
      send,
      flush,
      answer,
      of: <T extends ServerMessage["type"]>(type: T) =>
        frames.filter((frame) => frame.type === type) as (Frame & { type: T })[],
      /** An HTTP GET under `/api` as this principal, through the mounted session routes. */
      get: (path: string) =>
        http.request(`/api${path}`, { headers: { "x-odysseus-principal": principal.id } }),
    };
  };
  return {
    db,
    host,
    live,
    starts,
    histories,
    googleAsked,
    bridges,
    finishers,
    ship,
    home,
    mentor,
    penelope,
    held,
    device,
    holdAnnouncement() {
      let open!: () => void;
      announcing = new Promise<void>((resolve) => {
        open = resolve;
      });
      return () => {
        announcing = undefined;
        open();
      };
    },
  };
}

export type OwnershipFixture = Awaited<ReturnType<typeof ownershipFixture>>;
export type OwnershipDevice = Awaited<ReturnType<OwnershipFixture["device"]>>;

/** Two connections of one account in each auth mode the tests can set up (as #5931's mode tests). */
export function singleAccountPair(
  f: OwnershipFixture,
  mode: "none" | "tailscale" | "passkey",
): [Principal, Principal] {
  const [first, second] =
    mode === "passkey"
      ? [1, 2].map((n) =>
          createPrincipal(f.db, {
            authMethod: "passkey",
            label: `Odysseus ${n}`,
            ttlSeconds: 3600,
          }),
        )
      : [1, 2].map(() =>
          mode === "none"
            ? resolveAmbientPrincipal(f.db, "none", "No authentication", "No authentication")
            : resolveAmbientPrincipal(f.db, "tailscale", "100.64.0.7", "100.64.0.7"),
        );
  return [first!, second!];
}

/** `device` starts a chat; it resolves once the chat's session is named and its row and creator binding are stored. */
export async function startChat(f: OwnershipFixture, device: OwnershipDevice, text: string) {
  const before = device.of("session_info").length;
  const bridges = f.bridges.length;
  device.send({ type: "chat_message", text, requestId: `${text}-request` });
  await until(
    () => f.bridges.length === bridges + 1 && device.of("session_info").length === before + 1,
    "the turn",
  );
  await f.host.catalog.settled?.();
  return device.of("session_info").at(-1)!.sessionId as string;
}

/** `device` starts a chat and its turn ends: the chat is known and idle. */
export async function finishedChat(f: OwnershipFixture, device: OwnershipDevice, text: string) {
  const turns = f.finishers.length;
  const sessionId = await startChat(f, device, text);
  f.finishers[turns]!();
  await until(() => !f.host.coordinator.bySession.has(sessionId), "the turn to end");
  await f.host.catalog.settled?.();
  return sessionId;
}

/** `frames` with every mention of `from` read as `to`: what a session's answer is, said of another id. */
export const renamed = (frames: readonly unknown[], from: string, to: string) =>
  frames.map((frame) => JSON.stringify(frame).replaceAll(from, to));
