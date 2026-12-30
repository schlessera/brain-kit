/**
 * An agent backend as someone outside this repo writes it (#1345): its own id
 * and bridge-tool prefix, and nothing but the SDK's public `/server` entry. It
 * is typechecked here and, by `check-dist-types.ts`, against the packed
 * declarations. Its runtime is scripted; everything around it is the real
 * public toolkit.
 */
import {
  assertTurnPosture,
  BackendBusyError,
  BackendRequestError,
  bashCommand,
  checkEditedApproval,
  compileConfirmPatterns,
  createToolPermissionRequest,
  decideToolPermission,
  defineBackendModule,
  requestToolPermission,
  type AgentBackend,
  type BackendModule,
  type BackendProfileDeclaration,
  type StartTurnRequest,
} from "@schlessera/brain-ui-sdk/server";

/** What the scripted runtime does in a turn. */
export interface Voyage {
  sessionId: string;
  textDeltas?: readonly string[];
  /** One tool call; `run` is the tool's body. */
  tool?: { id: string; name: string; input: Record<string, unknown>; run(): void };
  /** Wait for the host to stop the turn. */
  drift?: boolean;
  /** Fail after the session exists. */
  wreck?: string;
}

const allowedTools = new Set(["shell"]);
const confirmPatterns = compileConfirmPatterns(
  [{ pattern: "^scuttle ", effect: "sink a ship" }],
  () => {},
);

/** Asks the host where needed, then runs the tool or reports the refusal. */
async function runTool(req: StartTurnRequest, tool: NonNullable<Voyage["tool"]>, sessionId: string) {
  const options = {
    toolName: tool.name,
    shellToolName: "shell",
    updateToolName: "update",
    input: tool.input,
    allowedTools,
    confirmPatterns,
  };
  const approval = decideToolPermission(options);
  let refusal: string | undefined;
  if (approval) {
    const decision = await requestToolPermission(
      req.bridge,
      createToolPermissionRequest({
        toolUseId: tool.id,
        toolName: tool.name,
        input: tool.input,
        description: approval.reason,
        approval,
        outsideEnforcedAllowlist: req.enforceAllowedTools && !allowedTools.has(tool.name),
      }),
      { noGrantSurface: req.noGrantSurface },
    );
    if (decision.behavior === "deny") refusal = decision.message;
    else if (decision.updatedInput !== undefined)
      refusal =
        checkEditedApproval({
          ...options,
          originalInput: tool.input,
          editedInput: decision.updatedInput,
        }) ?? undefined;
  }
  if (refusal === undefined) tool.run();
  req.bridge.emit({
    type: "tool_result",
    sessionId,
    toolUseId: tool.id,
    output: refusal ?? `ran ${bashCommand(tool.input) ?? tool.name}`,
    isError: refusal !== undefined,
  });
}

export function createOdysseyBackend(options: {
  profiles?: readonly BackendProfileDeclaration[];
  /** Called once per turn, when the runtime starts. */
  embark(): Voyage;
}): AgentBackend {
  const running = new Set<string>();
  const profiles = options.profiles ?? [{ id: "black-ship", label: "Black ship" }];
  return {
    id: "odyssey",
    bridgeToolPrefix: "odyssey_",
    capabilities: {
      resume: true,
      permissions: true,
      thinking: false,
      attachments: false,
      askUser: false,
      costReporting: false,
      concurrentSessions: true,
      followUp: false,
    },
    listProfiles: () => profiles.map(({ id, label }) => ({ id, label })),
    listSessions: async () => [],
    getHistory: async () => [],
    async startTurn(req) {
      assertTurnPosture(req);
      if (req.autonomous) throw new BackendRequestError("This backend runs no autonomous turns.");
      if (req.profileId !== undefined && !profiles.some(({ id }) => id === req.profileId))
        throw new BackendRequestError(`Unknown profile "${req.profileId}".`);
      if (req.sessionId !== undefined && running.has(req.sessionId))
        throw new BackendBusyError("odyssey", req.sessionId);

      const voyage = options.embark();
      const sessionId = req.sessionId ?? voyage.sessionId;
      const startedAt = Date.now();
      const { emit } = req.bridge;
      const end = (outcome: "success" | "cancelled" | "error") =>
        emit({
          type: "result",
          sessionId,
          outcome,
          isError: outcome === "error",
          durationMs: Date.now() - startedAt,
          numTurns: 1,
        });
      running.add(sessionId);
      try {
        emit({ type: "session_info", sessionId, isNew: req.sessionId === undefined });
        for (const text of voyage.textDeltas ?? []) emit({ type: "text_delta", sessionId, text });
        if (voyage.tool) await runTool(req, voyage.tool, sessionId);
        if (voyage.drift && !req.signal.aborted)
          await new Promise<void>((resolve) =>
            req.signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        if (req.signal.aborted) {
          emit({ type: "status", sessionId, status: "cancelled" });
          return end("cancelled");
        }
        if (voyage.wreck === undefined) return end("success");
        emit({ type: "error", sessionId, code: "agent_error", message: voyage.wreck });
        end("error");
      } finally {
        running.delete(sessionId);
      }
    },
  };
}

type Profiles = ReturnType<BackendModule["profileSchema"]["parse"]>;

export const odysseyModule = defineBackendModule({
  id: "odyssey",
  settingsHooks: {},
  profileSchema: {
    source: "ODYSSEY_PROFILES",
    parse(raw, { occupiedProfiles }): Profiles {
      let profiles: BackendProfileDeclaration[];
      try {
        profiles = JSON.parse(raw ?? "[]");
      } catch {
        return { ok: false, errors: [{ code: "invalid_json", message: "Not valid JSON." }] };
      }
      const taken = profiles.filter(({ id }) => occupiedProfiles.some((other) => other.id === id));
      return taken.length === 0
        ? { ok: true, profiles }
        : {
            ok: false,
            errors: taken.map(({ id }) => ({ code: "duplicate_id", message: `"${id}" is taken.` })),
          };
    },
  },
  resolveFromEnv: ({ profiles }) => ({
    ok: true,
    value: {
      backend: createOdysseyBackend({ profiles, embark: () => ({ sessionId: "ithaca" }) }),
    },
  }),
});
