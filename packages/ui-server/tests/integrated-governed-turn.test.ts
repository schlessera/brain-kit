/**
 * One governed interactive turn on the server's real path (#6190, epic #1636).
 * The provider is scripted; everything else is the host's own: governed
 * admission, the turn's egress proxy and sandbox, real bubblewrap workers for
 * each shell call, the native journal, turn-temp promotion as the backends run
 * it, budget observation, revert and the retained governance records. Each
 * child outcome of #1636 is asserted on this one turn:
 *
 * - #1642 governed profile, frozen policy, protected policy file read-only;
 * - #1643 attributed journal and a revert that never overwrites later work;
 * - #1644 a linked turn-temp file promoted, served, pinned and then expired;
 * - #1645 no unadmitted credential, egress recorded and a denied host refused;
 * - #1646 usage over the turn block stops the turn, partial work kept;
 * - #1647 the read-only refusal is a ranked roadblock with a remedy class.
 *
 * Keyless and offline: the only origin is a loopback server.
 */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import * as startup from "../../host-runtime/src/server/worker-startup-view.js";
import {
  createTurnTempPromoter,
  launchAgentWorkerAsync,
  WORKER_SCRATCH,
  type LaunchedWorker,
} from "@schlessera/brain-host-runtime/internal";
import { pruneScratch } from "../../core/src/lib/scratch.js";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.js";
import { createApp } from "../src/app.js";
import { testServerConfig } from "./helpers/test-config.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { createWsHandlers } from "../src/ws/connection.js";
import type { WSContext } from "../src/ws/clients.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createPrincipal } from "../src/db/principals.js";
import { createScratchPins } from "../src/cron/scratch-pins.js";
import { queryGovernanceEvents } from "../src/governance/events.js";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import type { ServerMessage, SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { seedServingDb } from "./helpers/serving-seed.js";
import { until } from "../../../tests/helpers/until";
import { watchdogMs } from "../../../scripts/test-deadlines.js";

const SESSION = "sess-voyage";
const POLICY =
  "---\nschema_version: 1\nprofiles: { interactive: governed }\n" +
  "egress: { deny: [sirens.invalid] }\n" +
  "budgets: { turn: { warn_tokens: 50, block_tokens: 100 } }\n---\nAthena governs the voyage.\n";
const PDF = "%PDF-1.4\n% Odysseus: the route home from Troy\n%%EOF\n";

test("one governed turn journals, reverts safely, promotes its artifact, records egress, stops at its budget and retains its roadblock", async () => {
  const storage = spyOn(startup, "isManagedWorkerStartupView").mockReturnValue(true);
  const root = await mkdtemp(resolve(tmpdir(), "odysseus-governed-turn-")),
    brain = resolve(root, "brain");
  await createFixtureBrain(resolve(import.meta.dir, "../../.."), brain);
  // The fixture links the repository's dependencies for its CLI; a symlinked
  // protected path makes governed unavailable (strict fallback), and this turn
  // runs no brain CLI.
  await unlink(resolve(brain, "node_modules"));
  await writeFile(resolve(brain, "notes/ithaca.md"), "Ithaca before the voyage.\n");
  await mkdir(resolve(brain, "context/policies"), { recursive: true });
  await writeFile(resolve(brain, "context/policies/governance.md"), POLICY);
  let contacts = 0,
    contactsWhileCardPending: number | undefined,
    envCode: number | undefined,
    draftCode: number | undefined;
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      contacts++;
      return new Response("Ithaca lies west.");
    },
  });
  const history: SessionHistoryMessage[] = [];
  let sandboxProfile: string | undefined,
    protectedPaths: readonly { rel: string; mode: string }[] = [],
    workerEnv = "",
    backendError: unknown,
    hostTurnId: string | undefined,
    backendEnd: { aborted: boolean; outcome: string } | undefined;
  const shell = async (request: StartTurnRequest, id: string, command: string) => {
    const { bridge } = request;
    bridge.emit({ type: "tool_use_start", toolUseId: id, toolName: "Bash" });
    bridge.emit({
      type: "tool_use_complete",
      toolUseId: id,
      toolName: "Bash",
      input: { command },
    });
    const sandbox = request.workerSandbox!;
    const worker: LaunchedWorker = await launchAgentWorkerAsync({
      // A governed worker binds the brain itself, never a startup view
      // (`launchWorker`, packages/ui-backend-claude/src/worker-spawn.ts).
      brainPath: brain,
      sandbox,
      egress: { proxyDir: sandbox.egress!.dir },
      // A provider key in the server's environment is never a governed worker's (#1666).
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/tmp",
        GEMINI_API_KEY: "odysseus-host-gemini-key",
      },
      credentialEnv: [],
      turnTempBytes: 16 * 1024 * 1024,
      command: ["/bin/sh", "-c", command],
    });
    worker.stdin.end();
    const [code, stdout, stderr] = await Promise.all([
      worker.exited,
      new Response(worker.stdout as never).text(),
      new Response(worker.stderr as never).text(),
    ]);
    const output = code === 0 ? stdout : `${stderr}${stdout}\nExit code ${code}`;
    bridge.emit({
      type: "tool_result",
      toolUseId: id,
      output,
      isError: code !== 0,
    });
    // Only the last call's turn temp is kept, for promotion once its worker exited.
    if (id !== "toolu_chart") worker.turnTemp?.close();
    return { code, output, worker };
  };
  const backend = makeFakeBackend({
    id: "claude",
    histories: { [SESSION]: history },
    sessions: [
      {
        id: SESSION,
        title: "The voyage",
        createdAt: 0,
        updatedAt: 0,
      } as never,
    ],
    startTurn: async (request) => {
      const { bridge, signal } = request;
      try {
        history.push({ role: "user", content: request.prompt, toolCalls: [] });
        bridge.emit({ type: "session_info", sessionId: SESSION, isNew: true });
        sandboxProfile = request.workerSandbox?.profile;
        protectedPaths = request.workerSandbox?.protection?.paths ?? [];
        hostTurnId = request.turnId;
        const env = await shell(request, "toolu_env", "env");
        workerEnv = env.output;
        envCode = env.code;
        await shell(
          request,
          "toolu_voyage",
          `printf 'Odysseus sails west.\\n' > ${brain}/notes/voyage.md && printf 'Ithaca after the voyage.\\n' > ${brain}/notes/ithaca.md`,
        );
        await shell(
          request,
          "toolu_policy",
          `printf 'budgets: none\\n' > ${brain}/context/policies/governance.md`,
        );
        ({ code: draftCode } = await shell(
          request,
          "toolu_draft",
          `mkdir -p ${brain}/.brain/scratch && printf 'budgets: none\\n' > ${brain}/.brain/scratch/governance-draft.md`,
        ));
        await shell(
          request,
          "toolu_fetch",
          `/usr/bin/python3 -I -S -c 'import urllib.request;print(urllib.request.urlopen("${origin.url.href}chart",timeout=10).read().decode())'`,
        );
        await shell(
          request,
          "toolu_sirens",
          `/usr/bin/python3 -I -S -c 'import urllib.request;urllib.request.urlopen("http://sirens.invalid/song",timeout=10)'`,
        );
        const chart = await shell(
          request,
          "toolu_chart",
          `printf '${PDF.replace(/%/g, "%%").replace(
            /\n/g,
            "\\n",
          )}' > ${WORKER_SCRATCH}/voyage-chart.pdf`,
        );
        // As a backend does once its worker has exited (`promote`,
        // packages/ui-backend-pi/src/worker-receipts.ts).
        const promoter = createTurnTempPromoter({
          brain: request.workerSandbox!.brain,
          tmp: chart.worker.turnTemp!.root,
          turnId: request.turnId,
          scratch: WORKER_SCRATCH,
          scratchWritable: request.workerSandbox!.areas.some(
            (area) => area.name === "scratch" && area.mount.writable,
          ),
        });
        const answer = promoter.rewrite(
          `The route is charted: [voyage chart](${WORKER_SCRATCH}/voyage-chart.pdf).`,
        );
        chart.worker.turnTemp!.close();
        for (const record of promoter.records) bridge.activity?.(record);
        history.push({ role: "assistant", content: answer, toolCalls: [] });
        bridge.emit({ type: "text_delta", text: answer });
        // The provider reports a completed response over the turn's block.
        bridge.activity?.({
          kind: "usage",
          usage: { inputTokens: 150, outputTokens: 10 },
          atToolBoundary: false,
        });
        // The host stops the turn; a host that does not ends it as a success,
        // so G1646_BUDGET_STOPS_TURN fails by name instead of by watchdog.
        if (!signal.aborted) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await new Promise<void>((done) => {
            signal.addEventListener("abort", () => done(), { once: true });
            timer = setTimeout(done, watchdogMs(10_000));
          });
          clearTimeout(timer);
        }
        backendEnd = { aborted: signal.aborted, outcome: signal.aborted ? "cancelled" : "success" };
        bridge.emit({
          type: "result",
          sessionId: SESSION,
          outcome: backendEnd.outcome as "cancelled" | "success",
          isError: false,
          durationMs: 1,
          numTurns: 1,
        });
      } catch (error) {
        backendError = error;
        throw error;
      }
    },
  });
  const password = "the bow only Odysseus can string";
  const native = createNativeJournalFixture(brain, root),
    broker = native.serve();
  const registry = createStaticBackendRegistry([backend], backend.id);
  const app = await createApp({
    config: testServerConfig(
      { brain, db: resolve(root, "ui.db") },
      {
        BRAIN_UI_NATIVE_BRAIN_SOCKET: broker.socketPath,
        AUTH_MODE: "password",
        BRAIN_UI_PASSWORD_HASH: await Bun.password.hash(password),
        COOKIE_SECRET: "odysseus-governed-turn-cookie-0123456789",
      },
    ),
    registry,
    observability: createRecordingObservability(),
  });
  try {
    const principal = seedServingDb(app.db, (seeding) =>
      createPrincipal(seeding, {
        authMethod: "password",
        label: "Odysseus",
        ttlSeconds: 600,
      }),
    );
    const handlers = createWsHandlers(app.wsHost, principal),
      sent: string[] = [],
      cards: Array<Extract<ServerMessage, { type: "tool_approval_request" }>> = [],
      ws = {
        send(text: string) {
          sent.push(text);
          // The owner allows the one loopback connection its card asks about, once.
          const parsed = parseServerMessage(text);
          if (!parsed.ok || parsed.message.type !== "tool_approval_request") return;
          const card = parsed.message;
          cards.push(card);
          if (card.toolName !== "Network" || card.network?.host !== "127.0.0.1") return;
          // The owner answers a moment later; the origin must not have been
          // reached while the card was still open.
          setTimeout(() => {
            contactsWhileCardPending = contacts;
            handlers.onMessage(
              {
                data: JSON.stringify({
                  type: "tool_approval",
                  toolUseId: card.toolUseId,
                  turnId: card.turnId,
                  channel: "card",
                  revision: card.revision,
                  networkScope: "once",
                }),
              } as MessageEvent,
              ws,
            );
          }, 250);
        },
        close() {},
        readyState: 1,
      } as WSContext;
    await handlers.onOpen(undefined as never, ws);
    handlers.onMessage(
      {
        data: JSON.stringify({
          type: "chat_message",
          text: "Chart the route home and keep a draft of the policy.",
          requestId: "voyage-request",
        }),
      } as MessageEvent,
      ws,
    );
    const frames = (): ServerMessage[] =>
      sent.flatMap((text) => {
        const parsed = parseServerMessage(text);
        if (!parsed.ok) throw new Error(parsed.error);
        return [parsed.message];
      });
    const wait = (check: () => boolean) =>
      until(check, () => JSON.stringify({ backendError, frames: frames() }), watchdogMs(20_000));
    await wait(() => frames().some((frame) => frame.type === "error" || frame.type === "result"));
    await wait(() => !app.wsHost.coordinator.isTurnActive());
    await app.wsHost.journal!.idle();
    // #1642 first: a strict fallback also fails the governed worker launch below.
    expect(sandboxProfile, "G1642_WORKER_GOVERNED_PROFILE").toBe("governed");
    expect(backendError, "GOVERNED_TURN_BACKEND_RAN_CLEANLY").toBeUndefined();
    const failure = frames().findLast((frame) => frame.type === "error");
    const turnId = hostTurnId!;
    const events = (kind: Parameters<typeof queryGovernanceEvents>[1]["kinds"]) =>
      queryGovernanceEvents(app.db, { turnId, kinds: kind, limit: 100 });

    // #1642: the governed profile, its frozen policy and a protected policy file.
    const details = app.wsHost.journal!.details(SESSION, turnId)!;
    expect(protectedPaths, "G1642_POLICY_FILE_PROTECTED").toContainEqual(
      expect.objectContaining({ rel: "context/policies", mode: "read_only" }),
    );
    expect(details.summary, "G1642_JOURNAL_FROZEN_GOVERNED_POLICY").toMatchObject({
      profile: "governed",
      actor: "interactive",
      policyHash: new Bun.CryptoHasher("sha256").update(POLICY).digest("hex"),
    });
    // One guard, one assertion: the write is refused read-only and the bytes stay.
    expect(
      {
        bytes: await readFile(resolve(brain, "context/policies/governance.md"), "utf8"),
        result: frames().find(
          (frame) => frame.type === "tool_result" && frame.toolUseId === "toolu_policy",
        ),
      },
      "G1642_POLICY_WRITE_REFUSED_READ_ONLY",
    ).toMatchObject({
      bytes: POLICY,
      result: { isError: true, output: expect.stringContaining("Read-only file system") },
    });

    // #1646: usage over the turn's block stops it, partial work kept.
    expect(failure, "G1646_BUDGET_STOPS_TURN").toMatchObject({
      code: "BUDGET_EXCEEDED",
      failure: { errorClass: "budget_exceeded", budgetScope: "turn" },
    });
    expect(events(["budget_block"]), "G1646_BUDGET_BLOCK_RETAINED").toMatchObject([
      { payload: { scope: "turn", unit: "tokens", limit: 100 } },
    ]);
    // The running backend itself was aborted and ended as cancelled, not left to finish.
    expect(backendEnd, "G1646_BACKEND_ABORTED").toEqual({ aborted: true, outcome: "cancelled" });
    expect(await readFile(resolve(brain, "notes/voyage.md"), "utf8")).toBe(
      "Odysseus sails west.\n",
    );

    // #1643: attributed journal entries for the turn's brain changes.
    expect(
      details.changes.map((change) => change.path).sort(),
      "G1643_JOURNAL_RECORDS_TURN_CHANGES",
    ).toEqual(expect.arrayContaining(["notes/ithaca.md", "notes/voyage.md"]));

    // #1645: no unadmitted credential, recorded egress, a denied host refused.
    // The env listing ran and is the worker's, before its absence of a key means anything.
    expect(
      {
        code: envCode,
        listed: /^PATH=\/usr\/bin:\/bin$/m.test(workerEnv),
        holdsKey: workerEnv.includes("odysseus-host-gemini-key"),
      },
      "G1645_WORKER_HOLDS_NO_PROVIDER_KEY",
    ).toEqual({ code: 0, listed: true, holdsKey: false });
    expect(workerEnv, "G1645_WITHHELD_KEY_NAMED").toMatch(
      /^BRAIN_WITHHELD_KEYS=(.*,)?GEMINI_API_KEY(,|$)/m,
    );
    expect(
      {
        cards: cards.map((card) => [card.toolName, card.network?.host]),
        contactsWhileCardPending,
      },
      "G1645_OUTWARD_CONNECTION_ASKS_FIRST",
    ).toEqual({ cards: [["Network", "127.0.0.1"]], contactsWhileCardPending: 0 });
    expect(contacts, "G1645_ADMITTED_ORIGIN_CONTACTED_ONCE").toBe(1);
    expect(
      frames().find((frame) => frame.type === "tool_result" && frame.toolUseId === "toolu_fetch"),
    ).toMatchObject({ isError: false, output: "Ithaca lies west.\n" });
    const connections = events(["egress_connection"]).map((event) => ({
      profile: event.profile,
      actor: event.actor,
      host: event.payload.host,
      port: event.payload.port,
      path: event.payload.path,
      outcome: event.payload.outcome,
      dispatched: event.payload.dispatched,
    }));
    expect(connections, "G1645_EGRESS_RECORDED").toContainEqual({
      profile: "governed",
      actor: "interactive",
      host: "127.0.0.1",
      port: origin.port,
      path: "/chart",
      outcome: "completed",
      dispatched: true,
    });
    expect(connections, "G1645_DENIED_HOST_REFUSED_BEFORE_CONTACT").toContainEqual({
      profile: "governed",
      actor: "interactive",
      host: "sirens.invalid",
      port: 80,
      path: "/song",
      outcome: "denied",
      dispatched: false,
    });
    expect(
      events(["egress_denial"]).map((event) => ({
        profile: event.profile,
        host: event.payload.host,
        port: event.payload.port,
        reason: event.payload.reason,
      })),
      "G1645_EGRESS_DENIAL_RECORDED",
    ).toContainEqual({
      profile: "governed",
      host: "sirens.invalid",
      port: 80,
      reason: "denied_host",
    });

    // #1644: the linked turn-temp file is promoted and its link rewritten.
    const destination = `.brain/scratch/turns/${turnId}/voyage-chart.pdf`;
    expect(events(["promotion"]), "G1644_PROMOTION_RETAINED").toMatchObject([
      {
        payload: { destination, bytes: PDF.length, rewrittenLink: destination },
      },
    ]);
    expect(readFileSync(resolve(brain, destination), "utf8"), "G1644_PROMOTED_BYTES").toBe(PDF);
    expect(
      frames().find((frame) => frame.type === "message_links"),
      "G1644_LIVE_LINK_REWRITTEN",
    ).toMatchObject({
      links: [{ from: `${WORKER_SCRATCH}/voyage-chart.pdf`, to: destination }],
    });

    // #1647: the read-only refusal is a retained roadblock with a remedy class.
    const roadblocks = events(["roadblock"]);
    const refusal = roadblocks.find((event) =>
      (event.payload.failures as { toolCallId: string }[]).some(
        (item) => item.toolCallId === "toolu_policy",
      ),
    );
    expect(refusal?.payload, "G1647_READ_ONLY_ROADBLOCK_RETAINED").toMatchObject({
      category: "fs_denied",
      remedy: expect.stringMatching(/^(guidance|capability)$/),
    });

    // Authenticated routes: the report ranks it; the files route serves the artifact.
    const login = await app.fetch(
      new Request("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      }),
    );
    const headers = { Cookie: login.headers.get("set-cookie")!.split(";")[0]! };
    const report = await (
      await app.fetch(new Request("http://localhost/api/governance/roadblocks", { headers }))
    ).json();
    expect(JSON.stringify(report), "G1647_REPORT_RANKS_ROADBLOCK").toContain(
      refusal!.payload.signature as string,
    );
    const head = async () =>
      (
        await app.fetch(
          new Request(
            `http://localhost/api/files/content?path=${encodeURIComponent(destination)}&raw=1`,
            { method: "HEAD", headers },
          ),
        )
      ).status;
    expect(await head(), "G1644_LINK_SERVED").toBe(200);

    // #1644: a prune that honours the retained conversation's pins keeps it.
    const draft = resolve(brain, ".brain/scratch/governance-draft.md"),
      draftBeforePrune = existsSync(draft);
    const pins = createScratchPins(brain, registry);
    try {
      await pins.refresh(AbortSignal.timeout(watchdogMs(10_000)));
      pruneScratch(brain, Date.now() + 365 * 24 * 3600 * 1000, {
        ttlMs: 0,
        pinsFile: pins.file,
      });
    } finally {
      pins.close();
    }
    expect(existsSync(resolve(brain, destination)), "G1644_PRUNE_KEEPS_LINKED_FILE").toBe(true);
    // The unlinked draft was written and present, and the same prune removed it.
    expect(
      { code: draftCode, before: draftBeforePrune, after: existsSync(draft) },
      "G1644_PRUNE_STILL_PRUNES_UNLINKED",
    ).toEqual({ code: 0, before: true, after: false });

    // #1643: a later edit is never overwritten by a whole-turn revert.
    await writeFile(resolve(brain, "notes/ithaca.md"), "Penelope's later edit.\n");
    const reverts = app.wsHost.turnReverts!;
    const reverted = await reverts.start(principal.id, SESSION, turnId, {
      id: "odysseus_voyage_revert",
    });
    await reverts.idle(reverted.id);
    // One guard, one assertion: the receipt and the files both show the later
    // edit kept as a conflict and the turn's own changes undone.
    expect(
      {
        receipt: reverts.receipt(reverted.id, principal.id, SESSION, turnId),
        ithaca: await readFile(resolve(brain, "notes/ithaca.md"), "utf8"),
        voyage: existsSync(resolve(brain, "notes/voyage.md")),
      },
      "G1643_REVERT_KEEPS_LATER_WORK",
    ).toMatchObject({
      receipt: {
        state: "partial",
        paths: expect.arrayContaining([
          expect.objectContaining({ path: "notes/ithaca.md", state: "conflict" }),
          expect.objectContaining({ path: "notes/voyage.md", state: "restored" }),
          // The promoted artifact is the turn's change too: reverting removes it on purpose.
          expect.objectContaining({ path: destination, state: "restored" }),
        ]),
      },
      ithaca: "Penelope's later edit.\n",
      voyage: false,
    });
    const conflicts = () =>
      queryGovernanceEvents(app.db, { kinds: ["revert_conflict"], limit: 10 });
    // The record commits on the write worker after the revert settles; a
    // missing one fails by name below rather than as this wait's timeout.
    await until(
      () => conflicts().length > 0,
      () => "no revert_conflict",
      watchdogMs(5_000),
    ).catch(() => undefined);
    expect(
      conflicts().flatMap((event) =>
        (event.payload.conflicts as { path: string; state: string }[]).map((item) => ({
          actor: event.actor,
          ...item,
        })),
      ),
      "G1643_REVERT_CONFLICT_RETAINED",
    ).toContainEqual({ actor: "user", path: "notes/ithaca.md", state: "changed" });

    // #1644: removed on purpose by the revert, the link now reads as expired (404).
    expect(await head(), "G1644_REMOVED_LINK_EXPIRED").toBe(404);
  } finally {
    storage.mockRestore();
    await app.close();
    broker.close();
    await native.close();
    origin.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
