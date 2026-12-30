/**
 * A Google read card's allowing answer that never left (#5604 item 9): the
 * turn's own Google surface (`googleTurnOf`) tells the host's real approval
 * coordinator, which marks the card's granted outcome and sends its
 * `tool_resolution` again, marked, to every connection that asked for host
 * outcomes, so the card's line says it never left, as the audit does.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { PermissionDecision } from "@schlessera/brain-ui-sdk/server";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";
import type { GoogleToolsHost } from "../src/google/host";
import { googleTurnOf, makeBridge } from "../src/ws/bridge";
import { WsHost } from "../src/ws/host";
import { createSessionCatalog } from "../src/ws/session-catalog";
import type { RunningTurn } from "../src/ws/turns";
import { makeFakeBackend } from "./helpers/fake-backend";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** One thread read's card, as the read approval raises it. */
const READ = {
  request: "read",
  operation: "gmail.thread.get",
  tool: "get_thread",
  arguments: { threadId: "ithaca-loom-thread" },
  choices: ["ALLOW_ONCE", "DENY_ONCE"],
  sessionGrant: false,
};

async function harness() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-card-withheld-")),
    db = createUiDb(join(root, "ui.db"));
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  // A backend the host gives Google tools to (`applyExternalServices`).
  const backend = makeFakeBackend({ id: "claude" });
  const host = new WsHost({
    brainPath: root,
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog: createSessionCatalog(() => db),
    isPrincipalAuthorized: (id) => id === principal.id,
    // The turn's Google surface only: no call is made here.
    googleTools: {} as GoogleToolsHost,
  });
  cleanups.push(() => {
    host.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const authorization = host.coordinator.openAuthorization({
    principalId: principal.id,
    valid: true,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  const turn = {
    turnId: "voyage",
    sessionId: "session-ithaca",
    principalId: principal.id,
    authorization,
    startedAt: 1,
    abortController: new AbortController(),
    queue: [],
  } as unknown as RunningTurn;
  const frames: ServerMessage[] = [];
  const ws = {
    send(text: string) {
      frames.push(JSON.parse(text) as ServerMessage);
    },
  };
  host.clients.add(ws, principal.id);
  host.clients.setCapabilities(ws as never, { toolResolution: true });
  const bridge = await makeBridge(host, turn, {
    promptText: "Return to Ithaca",
    backendId: backend.id,
    bridgeToolPrefix: backend.id === "claude" ? "mcp__brain-ui__" : "",
  });
  const google = googleTurnOf(bridge)!("ithaca-search");
  const resolutions = () =>
    frames.filter(
      (frame): frame is Extract<ServerMessage, { type: "tool_resolution" }> =>
        frame.type === "tool_resolution",
    );
  /** Raises the read card and answers it Allow once from the owner's screen. */
  const answered = async (toolUseId: string): Promise<PermissionDecision> => {
    const decision = google.requestPermission!({
      kind: "google",
      toolUseId,
      toolName: "brain_google_gmail_read",
      input: READ,
    });
    while (!host.coordinator.pendingApprovals.has(toolUseId)) await Bun.sleep(1);
    const claimed = host.coordinator.claimApproval(toolUseId)!;
    host.coordinator.settleApproval(
      toolUseId,
      claimed,
      { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } },
      { principalId: principal.id, channel: "card" },
    );
    return decision;
  };
  return { host, google, frames, resolutions, answered };
}

test("a read card's answer that never left is told again, marked, under the card's id (#5604 item 9)", async () => {
  const h = await harness();
  expect(await h.answered("google-read-loom"), "the owner allowed the read").toMatchObject({
    behavior: "allow",
  });
  expect(h.resolutions(), "CARD_GRANTED_FRAME").toEqual([
    {
      type: "tool_resolution",
      toolUseId: "google-read-loom",
      outcome: "granted",
      sessionId: "session-ithaca",
      turnId: "voyage",
      channel: "card",
    },
  ]);
  h.google.cardAnswerWithheld?.("google-read-loom", { reason: "recipient_restricted" });
  expect(h.resolutions()[1], "CARD_WITHHELD_FRAME").toEqual({
    type: "tool_resolution",
    toolUseId: "google-read-loom",
    outcome: "granted",
    sessionId: "session-ithaca",
    turnId: "voyage",
    channel: "card",
    withheld: { reason: "recipient_restricted" },
  });
  // Told once: a second notice, or one for a card this turn never raised, sends nothing.
  h.google.cardAnswerWithheld?.("google-read-loom", { reason: "recipient_restricted" });
  h.google.cardAnswerWithheld?.("google-read-penelope", { reason: "recipient_restricted" });
  expect(h.resolutions(), "CARD_WITHHELD_TOLD_ONCE").toHaveLength(2);
});
