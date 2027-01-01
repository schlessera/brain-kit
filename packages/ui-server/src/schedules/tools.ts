/**
 * The chat's schedule tools on the host (#916): one adapter from a running
 * turn to the schedule service the CLI and the HTTP routes use.
 *
 * The turn supplies who asked and the device's zone; a verified answer to the
 * host's own card supplies who approved. The call supplies neither: its parsed
 * input has no field for an approval, an actor or an execution policy.
 *
 * Contract: docs/integration-contract/mcp.md#schedule-tools.
 */
import type { Database } from "bun:sqlite";
import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import type {
  ScheduleToolCall,
  ScheduleToolErrorCode,
  ScheduleToolResult,
} from "@schlessera/brain-ui-sdk/tool-contracts";

import { resolvePrincipal, type Principal } from "../db/principals.js";
import type { ApprovalAnswer } from "../ws/approval-answer.js";
import { canonicalJson } from "./canonical.js";
import { ScheduleError } from "./errors.js";
import type { createScheduleService } from "./service.js";
import { canonicalTimeZone } from "./time.js";

/** The contract's bound on a refusal's message, in characters. */
export const MAX_SCHEDULE_MESSAGE = 1024;
/** A cancellation changes nothing in these states, so there is nothing to confirm. */
const ENDED = new Set(["cancelled", "completed", "failed", "expired"]);

/** The running turn as the schedule tools see it. */
interface ScheduleToolsTurn {
  principalId: string;
  voice: boolean;
  /** The zone the device reported with this turn's message; unvalidated. */
  clientTimeZone: string | undefined;
  /** The tool's name as the approval card shows it. */
  toolName(name: string): string;
  requestPermission(request: PermissionRequest): Promise<PermissionDecision>;
  /** Who answered a card with an approval; undefined for any decision no person made. */
  answered(decision: PermissionDecision): ApprovalAnswer | undefined;
  /** Resolves while the turn still holds its authority, waiting out a brief hold; rejects otherwise. */
  confirmAuthority(): Promise<void>;
}

export interface ScheduleTools {
  call(turn: ScheduleToolsTurn, call: ScheduleToolCall): Promise<ScheduleToolResult>;
}

/** A refusal's message within the contract's bound. */
function boundedScheduleMessage(message: string): string {
  return message.length <= MAX_SCHEDULE_MESSAGE
    ? message
    : `${message.slice(0, MAX_SCHEDULE_MESSAGE - 3)}...`;
}

function refusal(code: ScheduleToolErrorCode, message: string): ScheduleToolResult {
  return {
    ok: false,
    error: {
      code,
      message: boundedScheduleMessage(message),
    },
  };
}

export function createScheduleTools(
  db: Database,
  service: Pick<
    ReturnType<typeof createScheduleService>,
    "propose" | "approve" | "publish" | "list" | "cancel"
  >,
): ScheduleTools {
  function principal(id: string): Principal {
    const current = resolvePrincipal(db, id);
    if (!current)
      throw new ScheduleError("unauthorized", "This credential is no longer usable.", 401);
    return current;
  }

  /**
   * Ask the operator on a host card and return who approved. Only an answer a
   * person gave on a card counts: a remembered grant, an expiry or a spoken
   * answer is no approval, and an edited card is a different request.
   */
  async function approver(
    turn: ScheduleToolsTurn,
    tool: ScheduleToolCall["tool"],
    input: Record<string, unknown>,
    description: string,
    declined: string,
  ): Promise<Principal> {
    const decision = await turn.requestPermission({
      toolUseId: `schedule-${crypto.randomUUID()}`,
      toolName: turn.toolName(tool),
      kind: "command",
      input,
      description,
    });
    if (decision.behavior !== "allow") throw new ScheduleError("approval_required", declined);
    if (
      decision.updatedInput !== undefined &&
      canonicalJson(decision.updatedInput) !== canonicalJson(input)
    )
      throw new ScheduleError(
        "definition_conflict",
        "The approval changed what the card showed, so nothing was done. Call the tool again with the content you want.",
      );
    const answer = turn.answered(decision);
    if (!answer || answer.channel === "voice")
      throw new ScheduleError(
        "unauthorized",
        "Only the operator's own answer on the approval card approves this; nothing was done.",
      );
    try {
      await turn.confirmAuthority();
    } catch {
      throw new ScheduleError(
        "unauthorized",
        "The turn ended before the approval was used; nothing was done.",
      );
    }
    return principal(answer.principalId);
  }

  async function create(
    turn: ScheduleToolsTurn,
    { key, definition }: Extract<ScheduleToolCall, { tool: "schedule_task" }>["input"],
  ): Promise<ScheduleToolResult> {
    const creator = principal(turn.principalId);
    // An unreadable device zone is no zone: the store then uses UTC and says so.
    const deviceTimeZone = canonicalTimeZone(turn.clientTimeZone) ?? undefined;
    const { proposal } = await service.propose(creator, { key, definition }, { deviceTimeZone });
    // A retry of an approved request finishes it: its operator already decided.
    if (proposal.approvalState === "pending") {
      const { prompt, when, scope, limits, notifyOnSuccess } = proposal.definition;
      const { zoneSource, executionPolicy, fingerprint, expiresAt } = proposal;
      const operator = await approver(
        turn,
        "schedule_task",
        {
          prompt,
          when,
          zoneSource,
          scope,
          limits,
          notifyOnSuccess,
          executionPolicy,
          proposal: { id: proposal.id, fingerprint, expiresAt },
        },
        `Schedule this task exactly as shown: ${
          when.kind === "at"
            ? `once, at ${when.at}`
            : `repeatedly, at cron ${when.cron}${when.endAt ? ` until ${when.endAt}` : ""}`
        } (${when.timeZone}${
          {
            explicit: "",
            client: ", from the device that asked",
            utc_fallback: ", no zone was given",
          }[zoneSource]
        }). Approving stores it for unattended runs; it runs nothing now.`,
        `The operator did not approve this schedule, so no task was created. The proposal ${proposal.id} stays unapproved until it expires.`,
      );
      // `approver` took a person's answer to the host's card, so that is the channel on record.
      await service.approve(operator, proposal.id, { fingerprint, decision: "approve" }, "card");
    }
    const { created, task } = await service.publish(creator, { proposalId: proposal.id });
    return { ok: true, created, task };
  }

  async function cancel(
    turn: ScheduleToolsTurn,
    { id, key }: Extract<ScheduleToolCall, { tool: "cancel_scheduled_task" }>["input"],
  ): Promise<ScheduleToolResult> {
    const actor = principal(turn.principalId);
    const task = (await service.list(actor, { id })).tasks[0];
    if (!task) throw new ScheduleError("not_found", "No such scheduled task.");
    if (!ENDED.has(task.state)) {
      const { definition, state, nextDueAt, creatorPrincipalId } = task;
      await approver(
        turn,
        "cancel_scheduled_task",
        { task: { id, state, nextDueAt, creatorPrincipalId, ...definition } },
        "Cancel this task's future runs. A run that already started is not stopped, and nothing it did is undone.",
        "The operator did not confirm the cancellation, so the task is unchanged.",
      );
    }
    return service.cancel(actor, id, { key });
  }

  return {
    async call(turn, call) {
      if (turn.voice)
        return refusal(
          "unauthorized",
          "Voice cannot use scheduled tasks; ask for it in a typed conversation.",
        );
      try {
        if (call.tool === "schedule_task") return await create(turn, call.input);
        if (call.tool === "cancel_scheduled_task") return await cancel(turn, call.input);
        const { limit, ...query } = call.input;
        return await service.list(principal(turn.principalId), {
          ...query,
          ...(limit === undefined ? {} : { limit: String(limit) }),
        });
      } catch (error) {
        if (error instanceof ScheduleError) return refusal(error.code, error.message);
        return refusal(
          "server_unavailable",
          "Schedule storage is unavailable; retry with the same key.",
        );
      }
    },
  };
}
