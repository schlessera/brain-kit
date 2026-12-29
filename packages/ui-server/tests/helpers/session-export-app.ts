/**
 * The real composition root around one session's exports (#2778): cookie
 * authentication, ownership, the HTTP routes and the agent's bridge on one
 * store. A scripted backend that only supplies the stored transcript; no
 * model, key or network.
 */
import { expect } from "bun:test";
import { generateSignedCookie } from "hono/cookie";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionExportStatus } from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend, BackendBridge } from "@schlessera/brain-ui-sdk/server";
import type {
  SessionExportFetchPayload,
  SessionExportPayload,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { until } from "../../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../../src/agent/backend.js";
import { createPrincipal } from "../../src/db/principals.js";
import { principalAccount } from "../../src/middleware/account-partition.js";
import { makeBridge } from "../../src/ws/bridge.js";
import type { RunningTurn } from "../../src/ws/turns.js";
import { EVIDENCE_SESSION } from "./evidence-fixture.js";
import { stateOf } from "./exports-fixture.js";
import { makeFakeBackend } from "./fake-backend.js";
import { httpContractApp, type HttpContractApp } from "./http-contract-app.js";
import { seedServingDb } from "./serving-seed.js";

const SECRET = "session-export-app-fixture-secret-0123456789";
export const EXPORTS_PATH = `/api/sessions/${EVIDENCE_SESSION}/exports`;
export type Send = (path: string, method?: string) => Promise<Response>;
export const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

export class SessionExportApp {
  private readonly cleanups: Array<() => void> = [];
  /** The running worker's `/tmp`, as the host reaches it. */
  readonly tmp = mkdtempSync(join(tmpdir(), "session-export-app-"));
  private constructor(
    readonly t: HttpContractApp,
    /** The owner's first login, another of the same account, and its delegated agent. */
    readonly owner: string,
    readonly tablet: string,
    readonly agent: string,
  ) {}

  static async start(
    source: Pick<AgentBackend, "id" | "openEvidence">,
    env: Record<string, string> = {},
  ): Promise<SessionExportApp> {
    const backend = {
      ...makeFakeBackend({
        id: source.id,
        capabilities: { historyRemoval: true },
        sessions: [
          {
            id: EVIDENCE_SESSION,
            title: null,
            createdAt: 1,
            lastActiveAt: 2,
            totalCostUsd: 0,
            numTurns: 1,
          },
        ],
      }),
      openEvidence: source.openEvidence,
      removeSessionHistory: async () => ({ outcome: "removed" as const }),
    };
    const t = await httpContractApp({
      registry: createStaticBackendRegistry([backend], backend.id),
      env: {
        AUTH_MODE: "password",
        BRAIN_UI_PASSWORD_HASH: "unused-fixture-hash",
        COOKIE_SECRET: SECRET,
        BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1",
        ...env,
      },
    });
    const app = seedServingDb(t.app.db, (db) => {
      const login = (label: string) =>
        createPrincipal(db, { authMethod: "password", label, ttlSeconds: 3600 }).id;
      const phone = login("Odysseus");
      const delegated = { authMethod: "delegated", label: "Mentor", createdBy: phone } as const;
      return new SessionExportApp(
        t,
        phone,
        login("Odysseus's tablet"),
        createPrincipal(db, { ...delegated, ttlSeconds: 3600 }).id,
      );
    });
    const { catalog } = t.app.wsHost;
    catalog.persistSessionStub(EVIDENCE_SESSION, "The fleet at Ithaca", null, source.id);
    await catalog.settled!();
    seedServingDb(t.app.db, (db) =>
      db.run(
        "INSERT INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES (?,?,?,1)",
        [EVIDENCE_SESSION, app.owner, principalAccount(db, app.owner)],
      ),
    );
    return app;
  }

  async close(): Promise<void> {
    for (const cleanup of this.cleanups.splice(0).reverse()) cleanup();
    await this.t.close();
    rmSync(this.tmp, { recursive: true, force: true });
  }

  async cookie(principalId: string): Promise<string> {
    return (await generateSignedCookie("brain_ui_session", principalId, SECRET)).split(";")[0]!;
  }
  async as(principalId: string): Promise<Send> {
    const headers = {
      cookie: await this.cookie(principalId),
      origin: "http://localhost",
      host: "localhost",
    };
    return async (path, method = "GET") => this.t.fetch(path, { method, headers });
  }
  /** The store's own row, for waits only: what is asserted comes over HTTP or the bridge. */
  stored(id: string, principalId = this.owner): SessionExportStatus | null {
    const requester = { surface: "api", principalId, sessionId: EVIDENCE_SESSION } as const;
    return stateOf(this.t.app.wsHost.sessionExports!, requester, id);
  }
  /** Prepares over HTTP and reads how it ended. */
  async prepared(send: Send): Promise<SessionExportStatus> {
    const started = await send(EXPORTS_PATH, "POST");
    expect(started.status, await started.clone().text()).toBe(202);
    const { id } = await json<SessionExportStatus>(started);
    await until(() => this.stored(id)?.state !== "preparing", "the export to end", 10_000);
    return json<SessionExportStatus>(await send(`${EXPORTS_PATH}/${id}`));
  }

  /** The bridge the host composes for a running turn of this session. */
  async bridgeOf(
    principalId: string,
    options: { sessionId?: string | null; voice?: boolean; backendId?: string } = {},
  ) {
    const host = this.t.app.wsHost;
    const authorization = host.coordinator.openAuthorization({
      principalId,
      valid: true,
      expiresAt: Number.MAX_SAFE_INTEGER,
    });
    const turn = {
      turnId: crypto.randomUUID(),
      principalId,
      authorization,
      startedAt: 1,
      sessionId: options.sessionId === undefined ? EVIDENCE_SESSION : options.sessionId,
      abortController: new AbortController(),
      queue: [],
      pendingCancellationPrincipalIds: [],
      ...(options.voice ? { work: { posture: "voice" } } : {}),
    } as unknown as RunningTurn;
    this.cleanups.push(() => authorization.release());
    const bridge = (await makeBridge(host, turn, {
      promptText: "Export what we said.",
      backendId: options.backendId ?? "claude",
    })) as BackendBridge;
    const turnTemp = {
      root: () => this.tmp,
      allowanceBytes: 1 << 26,
      scratch: "/tmp/brain-worker-scratch",
      exclude: [],
      keep: [],
      linkedText: () => "",
    };
    return {
      abort: turn.abortController,
      prepare: () => bridge.exportSession!() as Promise<SessionExportPayload>,
      fetch: (id: string) =>
        bridge.fetchSessionExport!(id, turnTemp) as Promise<SessionExportFetchPayload>,
      bridge,
    };
  }
}
