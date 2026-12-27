import { approvalSession } from "../../google/calendar-card.js";
import {
  GOOGLE_WRITE_APPROVAL_SCHEMA,
  GOOGLE_NOTE_BODY_ANSWER_SCHEMA,
  GOOGLE_NOTE_BODY_SCHEMA,
  GOOGLE_READ_APPROVAL_SCHEMA,
  GOOGLE_READ_ANSWER_SCHEMA,
  GOOGLE_TRAINING_ANSWER_SCHEMA,
  GOOGLE_TRAINING_WARNING_SCHEMA,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { safetyAdmissionRefusalCause } from "@schlessera/brain-ui-sdk/server";
import { redeliverApproval } from "../resend.js";
import { TrustSettingsError } from "../../brain/trust-settings.js";

import {
  inTurnAudience,
  turnIdMatches,
  type ClientMessageHandler,
  type HandlerContext,
} from "./context.js";
import type { PendingApproval } from "../turns.js";

/** What an owner's denial says when its own text would impersonate a host refusal (#5711). */
const OWNER_DENIAL_MESSAGE = "The owner denied this request.";

/** Arming window for revisionless replies after an in-place revision update (#4966). */
const REVISIONLESS_ARMING_WINDOW_MS = 500;

/**
 * Answer a permission reply that applied to nothing pending (#957): the host
 * says what actually happened instead of letting the sender assume. A reply
 * whose turn echo does not match the settled request learns `unknown` — it
 * was never about that request. A reply inside the durable expiry write window
 * receives a provisional `expired` with `sessionId` and no cause (#4966).
 */
function replyResolution(
  { host, ws, connection, requireEcho }: HandlerContext,
  toolUseId: string,
  echoed: string | undefined,
): void {
  if (connection.capabilities?.toolResolution !== true) return;
  // Another account's turn's outcome is unknown to this connection (#4594).
  const mine = (owner: { principalId: string }) =>
    inTurnAudience({ host, connection }, owner.principalId);
  const record = host.coordinator.resolvedApprovals.get(toolUseId);
  if (record && mine(record) && turnIdMatches(record, echoed, requireEcho)) {
    host.sendMessage(ws, {
      type: "tool_resolution",
      toolUseId,
      outcome: record.outcome,
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      turnId: record.turnId,
      ...(record.channel ? { channel: record.channel } : {}),
      ...(record.reason ? { reason: record.reason } : {}),
      ...(record.expiryCause ? { expiryCause: record.expiryCause } : {}),
      ...(record.networkScope ? { networkScope: record.networkScope } : {}),
      ...(record.grantedByGrant ? { grantedByGrant: true } : {}),
      ...(record.withheld ? { withheld: { reason: record.withheld.reason } } : {}),
    });
    return;
  }
  const expiring = host.coordinator.expiringApprovals.get(toolUseId);
  if (expiring && mine(expiring) && turnIdMatches(expiring, echoed, requireEcho)) {
    // Provisional expired with no cause while the durable write commits (#4966).
    host.sendMessage(ws, {
      type: "tool_resolution",
      toolUseId,
      outcome: "expired",
      ...(expiring.sessionId ? { sessionId: expiring.sessionId } : {}),
      turnId: expiring.turnId,
    });
    return;
  }
  host.sendMessage(ws, {
    type: "tool_resolution",
    toolUseId,
    outcome: "unknown",
    ...(echoed ? { turnId: echoed } : {}),
  });
}

/** True when a reply carries an outdated revision or a revisionless reply lands inside the arming window (#4966). */
function isStaleOrArmingReply(
  pending: { request: { revision?: string }; revisionUpdatedAt?: number },
  echoedRevision: string | undefined,
): boolean {
  const current = pending.request.revision;
  if (!current) return false;
  if (echoedRevision !== undefined) return echoedRevision !== current;
  return (
    pending.revisionUpdatedAt !== undefined &&
    Date.now() - pending.revisionUpdatedAt < REVISIONLESS_ARMING_WINDOW_MS
  );
}

/**
 * Why this connection may not answer a card, including a denial; null when it
 * may. Every card answers only to its turn's audience (#4594): the principal
 * that started the turn and the other logins of its account, by the rule
 * retained history follows. An answer from anyone else settles nothing and is
 * told what an unknown card is told, so it learns nothing of the turn.
 *
 * On top of that, only a currently authorized owner can answer a Google card.
 * A host built without `googleOwner` has no owner predicate, so the turn's own
 * principal answers every Google card, whatever its input parses as (#5479):
 * who may answer never depends on whether the payload is readable. What an
 * answer may be is `handleToolApproval`'s check below, which still refuses any
 * approval of a card that is neither shape.
 */
function answerRefusal(
  ctx: HandlerContext,
  pending: PendingApproval,
): "google_non_owner" | "outside_audience" | null {
  const principal = ctx.connection.principal;
  if (
    pending.request.kind === "google" &&
    !(ctx.host.googleOwner
      ? ctx.host.googleOwner(principal)
      : principal.id === pending.turn.principalId)
  )
    return "google_non_owner";
  if (!inTurnAudience(ctx, pending.turn.principalId)) return "outside_audience";
  return null;
}

const REFUSED_ANSWER = {
  google_non_owner: "google card answer from a non-owner ignored",
  outside_audience: "card answer from outside its turn's account ignored",
} as const;
const REFUSED_DENIAL = {
  google_non_owner: "google card denial from a non-owner ignored",
  outside_audience: "card denial from outside its turn's account ignored",
} as const;

export const handleToolApproval: ClientMessageHandler<"tool_approval"> = async (ctx, msg) => {
  const { host, connection, requireEcho } = ctx;
  const { coordinator } = host;
  const pending = coordinator.pendingApprovals.get(msg.toolUseId);
  if (!pending || !turnIdMatches(pending, msg.turnId, requireEcho)) {
    replyResolution(ctx, msg.toolUseId, msg.turnId);
    return;
  }
  const refused = answerRefusal(ctx, pending);
  if (refused) {
    host.log.emit({
      severityText: "WARN",
      body: REFUSED_ANSWER[refused],
      attributes: {
        "tool.name": pending.request.toolName,
        "toolUse.id": pending.request.toolUseId,
      },
    });
    replyResolution(ctx, msg.toolUseId, msg.turnId);
    return;
  }
  if (pending.request.kind === "google") {
    // The training warning (#5127) accepts only Proceed, never for a session or always; Don't send is a denial.
    // The note card (#5126) accepts only its one value, for this write alone; Don't write is a denial.
    const training = GOOGLE_TRAINING_WARNING_SCHEMA.safeParse(pending.request.input).success;
    const note = GOOGLE_NOTE_BODY_SCHEMA.safeParse(pending.request.input).success;
    const card = GOOGLE_READ_APPROVAL_SCHEMA.safeParse(pending.request.input);
    const answer = GOOGLE_READ_ANSWER_SCHEMA.safeParse(msg.updatedInput);
    const write = GOOGLE_WRITE_APPROVAL_SCHEMA.safeParse(pending.request.input);
    // Route from the host's pending shape; a client's answer cannot select a kind.
    const valid =
      training || note
        ? (training ? GOOGLE_TRAINING_ANSWER_SCHEMA : GOOGLE_NOTE_BODY_ANSWER_SCHEMA).safeParse(
            msg.updatedInput,
          ).success &&
          msg.forSession !== true &&
          msg.always !== true
        : card.success
          ? answer.success &&
            card.data.choices.includes(answer.data.choice) &&
            (!msg.forSession || (answer.data.choice === "ALLOW_ONCE" && card.data.sessionGrant))
          : write.success &&
            !answer.success &&
            (!write.data.operation.startsWith("calendar.") || msg.channel === "card");
    if (!valid) {
      replyResolution(ctx, msg.toolUseId, msg.turnId);
      redeliverApproval(ctx.host, ctx.ws, pending);
      return;
    }
  }
  // Voice may deny; it may never grant (docs/decisions/voice-permission.md).
  if (msg.channel === "voice") {
    host.log.emit({
      severityText: "WARN",
      body: "voice-attributed grant refused",
      attributes: {
        "tool.name": pending.request.toolName,
        "toolUse.id": pending.request.toolUseId,
      },
    });
    redeliverApproval(ctx.host, ctx.ws, pending);
    return;
  }
  // Stale revision echo, or revisionless reply during the arming window (#4966):
  // do not apply; keep card pending and re-deliver the current revision.
  if (isStaleOrArmingReply(pending, msg.revision)) {
    redeliverApproval(ctx.host, ctx.ws, pending);
    return;
  }
  // Unadvertised networkScope is refused before claiming (#3595).
  if (msg.networkScope !== undefined) {
    const advertised = pending.request.network?.scopes;
    if (!advertised || !advertised.includes(msg.networkScope)) {
      host.log.emit({
        severityText: "WARN",
        body: "unadvertised network approval scope refused",
        attributes: {
          "tool.name": pending.request.toolName,
          "toolUse.id": pending.request.toolUseId,
          scope: msg.networkScope,
        },
      });
      redeliverApproval(ctx.host, ctx.ws, pending);
      return;
    }
  }
  // "Always allow this host" (#5687): only the confirm of a review prepared for
  // this very card, by a principal who may publish a rule now, is applied. Any
  // other frame carrying a rule publishes nothing and leaves the card pending.
  let ruleAuthority: string | undefined;
  if (msg.networkRule !== undefined) {
    ruleAuthority = networkRuleConfirmAuthority(ctx, pending, msg);
    if (ruleAuthority === undefined) {
      host.log.emit({
        severityText: "WARN",
        body: "network rule confirm refused",
        attributes: {
          "tool.name": pending.request.toolName,
          "toolUse.id": pending.request.toolUseId,
        },
      });
      redeliverApproval(ctx.host, ctx.ws, pending);
      return;
    }
    // A review that expired, or that the policy has moved past (another rule saved
    // since), would publish nothing: the card stays pending and asks for a fresh
    // review (#5687 reviews 6 and 7).
    const stale = await host.networkRecipientRules!.current(
      connection.authorization.principalId,
      msg.networkRule.requestId,
    );
    if (stale) {
      host.sendMessage(ctx.ws, {
        type: "network_rule_review",
        toolUseId: msg.toolUseId,
        ...(msg.turnId ? { turnId: msg.turnId } : {}),
        refused: { code: stale },
      });
      redeliverApproval(ctx.host, ctx.ws, pending);
      return;
    }
    // The card may have been updated in place while the check above waited: the
    // echoed revision and arming window are judged again before the claim (#4966).
    if (isStaleOrArmingReply(pending, msg.revision)) {
      redeliverApproval(ctx.host, ctx.ws, pending);
      return;
    }
  }
  const claimed = coordinator.claimApproval(msg.toolUseId, (p) => p === pending);
  if (!claimed) {
    replyResolution(ctx, msg.toolUseId, msg.turnId);
    return;
  }
  // Host-owned network scope persistence & sibling settlement (#3595, #4966).
  if (claimed.request.networkCard?.commitScope) {
    const committed = await claimed.request.networkCard.commitScope(
      msg.networkScope,
      connection.authorization.principalId,
      () => coordinator.isApprovalClaimed(msg.toolUseId, claimed),
      msg.networkRule,
    );
    if (!committed.ok) {
      coordinator.expireApproval(
        msg.toolUseId,
        committed.reason,
        committed.cause,
        (p) => p === claimed,
      );
      return;
    }
    const settled = coordinator.settleApproval(
      msg.toolUseId,
      claimed,
      { behavior: "allow", ...(committed.scope ? { networkScope: committed.scope } : {}) },
      {
        principalId: connection.authorization.principalId,
        ...(msg.channel ? { channel: msg.channel } : {}),
        ...(committed.scope ? { networkScope: committed.scope } : {}),
        ...(ruleAuthority
          ? { networkRule: true as const, reason: `Always allowed · ${ruleAuthority}` }
          : {}),
      },
    );
    if (settled) {
      committed.onSettled?.();
    } else {
      await committed.onAborted?.();
    }
    return;
  }
  // Remember-on-approve. Kind "command" never persists (the client
  // hides the option, but the wire is not trusted to enforce policy).
  const store = host.toolPermissions;
  const remembers =
    store !== null &&
    pending.request.kind !== "google" &&
    pending.request.kind !== "actor" &&
    pending.request.kind !== "command" &&
    pending.request.kind !== "policy" &&
    !pending.request.outsideEnforcedAllowlist;
  const actorAlways =
    pending.request.kind === "actor" &&
    !pending.request.outsideEnforcedAllowlist &&
    msg.always === true;
  if (msg.always && remembers) {
    try {
      await store.add(pending.request.toolName);
    } catch (error) {
      host.log.emit({
        severityText: "ERROR",
        body: "tool grant storage failed",
        attributes: {
          "tool.name": pending.request.toolName,
          "toolUse.id": msg.toolUseId,
          error: error instanceof Error ? error.message : String(error),
        },
      });
      coordinator.expireApproval(
        msg.toolUseId,
        "The tool grant could not be retained. Nothing ran; request a fresh decision.",
        "grant_storage_failed",
        (p) => p === claimed,
      );
      return;
    }
  } else if (msg.always && !actorAlways && pending.request.kind !== "google") {
    host.log.emit({
      severityText: "INFO",
      body: "always-allow not remembered",
      attributes: {
        "tool.name": pending.request.toolName,
        "toolUse.id": pending.request.toolUseId,
        reason:
          store === null
            ? "no grant store configured"
            : pending.request.kind === "command"
              ? "per-use confirmation"
              : "outside this turn's enforced allowlist",
      },
    });
  }
  coordinator.settleApproval(
    msg.toolUseId,
    pending,
    pending.request.kind === "google"
      ? {
          behavior: "allow",
          ...(msg.updatedInput ? { updatedInput: msg.updatedInput } : {}),
          ...(msg.always !== undefined ? { always: msg.always } : {}),
          ...(msg.forSession !== undefined ? { forSession: msg.forSession } : {}),
        }
      : msg.updatedInput
        ? { behavior: "allow", updatedInput: msg.updatedInput }
        : { behavior: "allow", ...(actorAlways ? { always: true } : {}) },
    {
      principalId: connection.authorization.principalId,
      ...(msg.always && (remembers || actorAlways) ? { always: true } : {}),
      ...(msg.channel ? { channel: msg.channel } : {}),
    },
  );
};

/**
 * The `host:port` a confirm of "Always allow this host" saves (#5687), or
 * undefined when this reply may not apply it: the card offers no rule, the
 * reply also names a scope, the answering principal may not publish a rule
 * now, or the echoed review was not prepared by this principal for this card.
 */
function networkRuleConfirmAuthority(
  { host, connection }: HandlerContext,
  pending: PendingApproval,
  msg: { toolUseId: string; networkScope?: unknown; networkRule?: { requestId: string } },
): string | undefined {
  const rules = host.networkRecipientRules;
  const principalId = connection.authorization.principalId;
  if (
    !rules ||
    !msg.networkRule ||
    msg.networkScope !== undefined ||
    pending.request.network?.recipientRule !== true ||
    pending.request.network.managedReference === true ||
    !pending.request.networkCard?.commitScope ||
    !rules.available(principalId)
  )
    return undefined;
  let binding: ReturnType<typeof rules.binding>;
  try {
    binding = rules.binding(principalId, msg.networkRule.requestId);
  } catch {
    return undefined;
  }
  return binding && binding.toolUseId === msg.toolUseId && binding.turnId === pending.turnId
    ? binding.authority
    : undefined;
}

/**
 * `network_rule_prepare` (#5687): review saving a pending Network card's
 * destination as a standing recipient rule, answered to this socket alone. The
 * destination comes from the host's own offer, never the frame. Nothing is
 * published and the card stays pending.
 */
export const handleNetworkRulePrepare: ClientMessageHandler<"network_rule_prepare"> = async (
  ctx,
  msg,
) => {
  const { host, connection, requireEcho } = ctx;
  const refuse = (code: string) =>
    host.sendMessage(ctx.ws, {
      type: "network_rule_review",
      toolUseId: msg.toolUseId,
      ...(msg.turnId ? { turnId: msg.turnId } : {}),
      refused: { code },
    });
  const pending = host.coordinator.pendingApprovals.get(msg.toolUseId);
  // Another account's or an unknown card is answered alike, so it learns nothing (#4594).
  if (
    !pending ||
    !turnIdMatches(pending, msg.turnId, requireEcho) ||
    answerRefusal(ctx, pending) !== null
  )
    return refuse("unknown");
  const offer = pending.request.network;
  const rules = host.networkRecipientRules;
  const principalId = connection.authorization.principalId;
  if (!rules || offer?.recipientRule !== true || offer.managedReference === true)
    return refuse("unavailable");
  if (isStaleOrArmingReply(pending, msg.revision)) {
    redeliverApproval(ctx.host, ctx.ws, pending);
    return refuse("stale_revision");
  }
  if (!rules.available(principalId)) return refuse("unauthorized");
  try {
    const review = await rules.prepare(principalId, {
      toolUseId: msg.toolUseId,
      turnId: pending.turnId,
      destination: offer,
    });
    // A card that settled meanwhile needs no review; its confirm would apply to nothing.
    if (host.coordinator.pendingApprovals.get(msg.toolUseId) !== pending) return refuse("unknown");
    host.sendMessage(ctx.ws, {
      type: "network_rule_review",
      toolUseId: msg.toolUseId,
      turnId: pending.turnId,
      review,
    });
  } catch (error) {
    refuse(error instanceof TrustSettingsError ? error.code : "unavailable");
  }
};

export const handleToolDenial: ClientMessageHandler<"tool_denial"> = (ctx, msg) => {
  const { host, connection, requireEcho } = ctx;
  const waiting = host.coordinator.pendingApprovals.get(msg.toolUseId);
  const refused = waiting && answerRefusal(ctx, waiting);
  if (waiting && refused) {
    host.log.emit({
      severityText: "WARN",
      body: REFUSED_DENIAL[refused],
      attributes: {
        "tool.name": waiting.request.toolName,
        "toolUse.id": waiting.request.toolUseId,
      },
    });
    replyResolution(ctx, msg.toolUseId, msg.turnId);
    return;
  }
  if (
    waiting &&
    turnIdMatches(waiting, msg.turnId, requireEcho) &&
    isStaleOrArmingReply(waiting, msg.revision)
  ) {
    redeliverApproval(ctx.host, ctx.ws, waiting);
    return;
  }
  const pending = host.coordinator.claimApproval(
    msg.toolUseId,
    (p) => turnIdMatches(p, msg.turnId, requireEcho) && answerRefusal(ctx, p) === null,
  );
  if (pending) {
    // The owner's own denial of a Google read card, the training warning (#5127, its Don't send) or the note card (#5126, its
    // Don't write) is told apart from a withdrawal.
    const ownDenial =
      pending.request.kind === "google" &&
      (GOOGLE_READ_APPROVAL_SCHEMA.safeParse(pending.request.input).success ||
        GOOGLE_TRAINING_WARNING_SCHEMA.safeParse(pending.request.input).success ||
        GOOGLE_NOTE_BODY_SCHEMA.safeParse(pending.request.input).success);
    host.coordinator.settleApproval(
      msg.toolUseId,
      pending,
      {
        behavior: "deny",
        // An owner's text that is exactly a host safety refusal would read as the
        // host withdrawing the card (#5711), so it is not passed through as one.
        message:
          safetyAdmissionRefusalCause(msg.message) === null ? msg.message : OWNER_DENIAL_MESSAGE,
        ...(ownDenial ? { userDenied: true } : {}),
      },
      {
        principalId: connection.authorization.principalId,
        ...(msg.channel ? { channel: msg.channel } : {}),
      },
    );
  } else {
    // Already granted, expired, or never pending: a denial that lost a
    // race is told so, never confirmed (a visual grant stays a grant).
    replyResolution(ctx, msg.toolUseId, msg.turnId);
  }
};

/**
 * `approval_resend` (#5599): announce one pending approval request again, with
 * its turn, to the socket that asked, exactly as a reconnect re-sends it
 * (`resendPendingApprovals`, `../resend.ts`). Only a request pending in the
 * named session, of a turn in the asking connection's account (#4594), is
 * announced; for anything else the host sends nothing, and nothing else is
 * replayed. It answers nothing: who may answer a card stays the answer's own
 * check (`answerRefusal`).
 */
export const handleApprovalResend: ClientMessageHandler<"approval_resend"> = (ctx, msg) => {
  const pending = ctx.host.coordinator.pendingApprovals.get(msg.toolUseId);
  if (
    !pending ||
    approvalSession(pending.request, pending.turn) !== msg.sessionId ||
    !inTurnAudience(ctx, pending.turn.principalId)
  )
    return;
  redeliverApproval(ctx.host, ctx.ws, pending);
};
