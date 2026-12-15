/** The journal can request another irreversible change. A preview is never
 * admission. Only a separate, one-use echo of that preview can reach Google. */
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { storedRecord } from "@schlessera/brain-common/internal/google-ledger";
import {
  calendarHandle,
  eventHandle,
  decideGoogleCall,
  type GoogleError,
} from "@schlessera/brain-common/internal/google-operations";
import type { GoogleMcpClient } from "@schlessera/brain-common/internal/google-mcp";
import {
  CALENDAR_CHANGE_FIELDS,
  GOOGLE_CALENDAR_APPROVAL_SCHEMA,
  GOOGLE_APPROVAL_CARD_BYTES,
  type GoogleCalendarApproval,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  calendarAddressMatches,
  changesCalendarTime,
  hasNamedZone,
  calendarTarget,
  calendarTargetDigest,
  eventPatch,
  eventFingerprint,
  noGuestFields,
  noGuestAudience,
  matchesCalendarFields,
  exactConfirmation,
  uncertainEvent,
} from "./calendar-writes.js";
import type { GoogleInverseReader } from "./undo.js";
import type { GoogleCallAudit } from "./host.js";
import {
  calendarRefusedOutright,
  googleWriteConfirmations,
  GOOGLE_UNDO_LOCK_WAIT_MS,
  type GoogleWriteOptions,
} from "./write-engine.js";

// A cancellation may omit the event details. Any it still reports must
// agree with the locked event, including recurrence and unprojected fields.
// The locked event has at most one attendee, the owner. Count and
// normalized mailbox checks are separate. Compare the other supplied
// profile fields directly, including IDs outside the read projection.
function cancellationMatches(approved: string, cancelled: string) {
  type Profile = Record<string, unknown>;
  type Snapshot = Record<string, unknown> & { organizer?: Profile; attendees?: Profile[] };
  const prior: Snapshot = JSON.parse(approved);
  const reply: Snapshot = JSON.parse(cancelled);
  const matches = (before: Profile | undefined, after: Profile) =>
    !!before &&
    Object.entries(after).every(
      ([key, value]) =>
        key === "email" || (Object.hasOwn(before, key) && isDeepStrictEqual(before[key], value)),
    );
  if (reply.organizer && !matches(prior.organizer, reply.organizer)) return false;
  if (reply.attendees?.some((person, i) => !matches(prior.attendees?.[i], person))) return false;
  for (const [field, value] of Object.entries(reply)) {
    if (["status", "updated", "attendees", "attendeesOmitted", "organizer"].includes(field))
      continue;
    if (!Object.hasOwn(prior, field) || !isDeepStrictEqual(prior[field], value)) return false;
  }
  return true;
}

const id = z.string().min(1).max(2048);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const recordSchema = z.strictObject({
  detailsHash: digest,
  kind: z.enum(["calendar.remove", "calendar.restore"]),
  calendar: id,
  eventId: id.nullable(),
  binding: digest,
  result: z.strictObject({
    id,
    fingerprint: digest,
    calendarSelfAttendee: z.boolean(),
    calendarNamedZone: z.boolean(),
  }),
});
const fieldsSchema = z.strictObject({
  before: CALENDAR_CHANGE_FIELDS.nullable(),
  after: CALENDAR_CHANGE_FIELDS,
  selfAttendee: z.boolean(),
  calendar: calendarHandle,
  event: eventHandle,
});
const preconditionSchema = z.strictObject({
  snapshot: digest.nullable(),
  binding: digest,
  target: digest,
  returnedTarget: digest,
});
export function calendarPreconditionMatches(
  text: string,
  account: string,
  calendar: string,
  eventId: string | null,
  returnedId: string,
  binding: unknown,
) {
  const pre = preconditionSchema.safeParse(storedRecord(text));
  return (
    pre.success &&
    pre.data.binding === binding &&
    (pre.data.snapshot === null) === (eventId === null) &&
    pre.data.target === calendarTargetDigest(account, calendar, eventId) &&
    pre.data.returnedTarget === calendarTargetDigest(account, calendar, returnedId)
  );
}
type Row = NonNullable<ReturnType<GoogleInverseReader["row"]>>;
export function compensationOf(row: Row, mailbox = row.account_identity) {
  if (
    row.state !== "confirmed" ||
    !row.snapshot ||
    !Number.isSafeInteger(row.created_at) ||
    !Number.isSafeInteger(row.expires_at) ||
    row.created_at >= row.expires_at ||
    row.expires_at - row.created_at > 604800000
  )
    return null;
  try {
    const record = recordSchema.parse(storedRecord(row.inverse_json));
    if (
      !calendarPreconditionMatches(
        row.precondition_json,
        row.account_identity,
        record.calendar,
        record.eventId,
        record.result.id,
        record.binding,
      ) ||
      createHash("sha256").update(row.snapshot).digest("hex") !== record.detailsHash
    )
      return null;
    const fields = fieldsSchema.parse(
      storedRecord(new TextDecoder("utf-8", { fatal: true }).decode(row.snapshot)),
    );
    const remove = record.kind === "calendar.remove";
    if (
      (remove ? "calendar.event.create" : "calendar.event.update") !== row.operation ||
      remove !== (fields.before === null) ||
      (remove ? fields.selfAttendee : fields.selfAttendee !== record.result.calendarSelfAttendee) ||
      fields.after.visibility === "public" ||
      (remove ? record.eventId !== null : record.eventId !== record.result.id) ||
      (record.calendar === "primary") !== (fields.calendar === "primary")
    )
      return null;
    // A public event may be made private. Re-publishing its contents
    // would exceed the no-guest path even with a fresh approval.
    if (
      fields.before &&
      (fields.before.visibility === "public" ||
        (record.result.calendarNamedZone && changesCalendarTime(fields.after, fields.before)))
    )
      return "snapshot_not_restorable" as const;
    const card = GOOGLE_CALENDAR_APPROVAL_SCHEMA.parse({
      operation: remove ? "calendar.event.delete" : "calendar.event.update",
      effect: "irreversible",
      tainted: true,
      entities: [],
      offers: { allow_always: false, allow_for_session: false },
      payload: {
        account: mailbox,
        calendar: record.calendar,
        eventId: record.result.id,
        compensation: true,
        scope: "instance",
        notification: "none",
        privacy: "unverified",
        attendees: record.result.calendarSelfAttendee ? [mailbox] : [],
        before: fields.after,
        after: fields.before,
        snapshot: record.result.fingerprint,
      },
    });
    if (new TextEncoder().encode(JSON.stringify(card)).length > GOOGLE_APPROVAL_CARD_BYTES)
      return null;
    return { card, record, fields };
  } catch {
    return null;
  }
}

const target = { inverseId: z.string().min(1).max(128) };
export const compensationRequest = z.union([
  z.strictObject(target),
  z.strictObject({
    ...target,
    approvalId: z.uuid(),
    channel: z.literal("card"),
    card: GOOGLE_CALENDAR_APPROVAL_SCHEMA,
  }),
]);
type Request = z.infer<typeof compensationRequest>;
type Answer =
  | { ok: true; card: GoogleCalendarApproval; approvalId: string }
  | { ok: true; operation: string }
  | { ok: false; error: GoogleError };
const stopped: GoogleError = {
  code: "policy_denied",
  reason: "compensation_unavailable",
  message: "This Calendar change is unavailable or its approval expired. Nothing was changed.",
};
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
interface Options {
  writes: GoogleWriteOptions;
  inverses: GoogleInverseReader;
  now(): number;
  cleanup(label: string, work: () => Promise<unknown>): Promise<void>;
  lock(account: string, options: { signal: AbortSignal; timeoutMs: number }): Promise<() => void>;
  open(
    account: string,
    current: () => boolean,
  ): Promise<{ client: GoogleMcpClient; binding: string } | null>;
  dispatched(sent: boolean): void;
}
export function createCalendarCompensation(options: Options) {
  const { writes, now } = options;
  // Keep only digests, never card content. A restart invalidates all previews.
  const pending = new Map<string, { key: string; expires: number }>();
  return async function compensate(
    principal: string,
    sessionId: string,
    request: Request,
    current: () => boolean,
    signal: AbortSignal,
    audit: Partial<GoogleCallAudit>,
    purged: () => boolean,
  ): Promise<Answer> {
    const fail = (error: GoogleError = stopped): Answer => ({ ok: false, error });
    // A refused answer must not become usable later if the policy or
    // journal changes back. Consume the ticket before any mutable check.
    const ticket = "approvalId" in request ? pending.get(request.approvalId) : undefined;
    if ("approvalId" in request) pending.delete(request.approvalId);
    const { inverseId } = request;
    const row = options.inverses.row(sessionId, writes.brainId, inverseId);
    if (!row || row.created_at > now() || row.expires_at <= now() || !writes.ready() || !current())
      return fail();
    const policyHash = writes.currentPolicyHash();
    const policy = writes.currentPolicy();
    if (!policy?.account) return fail();
    const alias = policy.account;
    const target = compensationOf(row, alias);
    if (!target || target === "snapshot_not_restorable") return fail();
    const { card, record, fields } = target;
    const { operation } = card;
    const account = row.account_identity;
    const input = {
      calendar: fields.calendar,
      event: fields.event,
      scope: "instance",
      notification: "none",
      ...(fields.before ? { action: "update", ...fields.before } : { action: "delete" }),
    };
    const decision = decideGoogleCall(
      policy,
      {
        operation,
        input,
        facts: {
          calendar: {
            account: alias,
            attendees: card.payload.attendees,
            visibility: fields.after.visibility,
            conference: false,
            attachments: false,
            eventType: "DEFAULT",
            changed: false,
          },
        },
      },
      {
        principal: "owner",
        posture: "interactive",
        tainted: true,
        card_available: true,
        routing: "allowed",
        items: 1,
        self_addresses: [alias],
        turn_reversible_items: 0,
        remembered_approvals: [],
        session_allowances: [],
      },
    );
    if (decision.outcome !== "needs_card") return fail();
    const key = hash([principal, sessionId, inverseId, policyHash, record.binding, card]);
    const valid = () =>
      !signal.aborted &&
      current() &&
      row.expires_at > now() &&
      writes.ready() &&
      policyHash === writes.currentPolicyHash();
    if (!("approvalId" in request)) {
      const identity = await writes.resolveAccount(alias, "calendar");
      if (!identity.ok || identity.value !== account || !valid()) return fail();
      const opened = await options.open(alias, valid);
      if (!opened || opened.binding !== record.binding) return fail();
      for (const [id, item] of pending) if (item.expires <= now()) pending.delete(id);
      if (pending.size >= 256 || !valid()) return fail();
      const approvalId = randomUUID();
      pending.set(approvalId, { key, expires: now() + 300000 });
      return { ok: true, card, approvalId };
    }
    if (
      !ticket ||
      ticket.key !== key ||
      ticket.expires <= now() ||
      !isDeepStrictEqual(request.card, card)
    )
      return fail();
    const callId = randomUUID();
    Object.assign(audit, {
      callId,
      operation,
      effect: "irreversible",
      target: row.call_id,
      admission: null,
      decision: "approved",
    });
    const check = (): GoogleError | null => (valid() && ticket.expires > now() ? null : stopped);
    let unlock: () => void;
    try {
      unlock = await options.lock(account, { signal, timeoutMs: GOOGLE_UNDO_LOCK_WAIT_MS });
    } catch {
      return fail({
        code: "unavailable",
        reason: "account_busy",
        message:
          "The Google account is busy. Nothing changed. Request a fresh preview to try again.",
      });
    }
    let returnedEvent: { id: string; fingerprint: string } | undefined;
    let calendarDecisionId: number | undefined;
    let claimed = false,
      sent = false,
      done = false;
    const dispatch = async (): Promise<Answer> => {
      if (check()) return fail();
      const identity = await writes.resolveAccount(alias, "calendar");
      if (!identity.ok) return fail(identity.error);
      if (identity.value !== account || check()) return fail();
      const opened = await options.open(alias, () => !check());
      if (!opened || opened.binding !== record.binding || check()) return fail();
      const { client } = opened;
      const fresh = options.inverses.row(sessionId, writes.brainId, inverseId);
      if (!fresh || !isDeepStrictEqual(row, fresh) || check()) return fail();
      // A later edit can still be in flight after a lost reply, even
      // when Google would return this older snapshot unchanged.
      const eventId = record.result.id;
      if (
        writes.state.calendarTargetPending(
          calendarTargetDigest(account, record.calendar, eventId),
        ) ||
        options.inverses.calendarChanged(
          writes.brainId,
          account,
          record.calendar,
          eventId,
          record.result.fingerprint,
        )
      )
        return fail({ ...stopped, reason: "event_changed" });
      // A claim can commit before its reply is lost. A release only
      // affects this call's own claim, including on that path.
      claimed = true;
      claimed = await writes.state.claimInverseUndo(sessionId, inverseId, callId);
      if (!claimed || check()) return fail();
      const read = await client.execute(
        "calendar.events.get",
        { ...calendarTarget(record.calendar), eventId },
        signal,
      );
      if (!read.ok) return fail(read.error);
      if (
        read.value.id !== eventId ||
        read.value.attendees?.length !== card.payload.attendees.length ||
        hasNamedZone(read.value) !== record.result.calendarNamedZone ||
        eventFingerprint(read.value) !== record.result.fingerprint ||
        !matchesCalendarFields(noGuestFields(read.value, alias, record.calendar), fields.after)
      )
        return fail({ ...stopped, reason: "event_changed" });
      const latest = await writes.resolveAccount(alias, "calendar");
      if (!latest.ok || latest.value !== account || check()) return fail();
      const receipt = await writes.state.commitGoogleDecision(
        {
          sessionId,
          turnId: row.turn_id,
          actor: "user",
          model: null,
          profile: null,
          kind: "outward_action",
          payload: {
            tool: "brain_google_calendar_event",
            action: "google_write",
            input: JSON.stringify({ operation, compensation: true }),
            inputTruncated: false,
            target: row.call_id,
            historyRewrite: false,
            tainted: true,
            decision: "approved",
            rule: null,
            google: { callId, operation, effect: "irreversible" },
          },
        },
        null,
      );
      if (!Number.isSafeInteger(receipt.eventId) || receipt.inverseId !== null || check())
        return fail();
      calendarDecisionId = receipt.eventId;
      audit.decisionEventId = receipt.eventId;
      await writes.state.markUndoDispatching(sessionId, inverseId, callId);
      const hooks = {
        admit: () => {
          const failure = check();
          if (!failure) {
            sent = true;
            options.dispatched(true);
          }
          return failure;
        },
        ...googleWriteConfirmations({
          state: () => ({ admission: "card", card: { answer: "allow", edited: false } }),
          audit,
          current: check,
        }),
      };
      const answer = await (() => {
        if (fields.before) {
          const args = eventPatch(record.calendar, eventId, fields.after, fields.before);
          return client.write(
            "update_event",
            args,
            signal,
            exactConfirmation(hooks, "update_event", args),
          );
        }
        const args = {
          ...calendarTarget(record.calendar),
          eventId,
          notificationLevel: "NONE" as const,
        };
        return client.write(
          "delete_event",
          args,
          signal,
          exactConfirmation(hooks, "delete_event", args),
        );
      })();
      if (!answer.ok) {
        returnedEvent = answer.unverifiedEvent;
        sent = answer.dispatched && !calendarRefusedOutright(answer.error);
        options.dispatched(sent);
        return fail(sent ? uncertainEvent : answer.error);
      }
      // Keep a contradictory target even if checking its fields fails.
      if (answer.value.id && answer.value.id.length <= 2048 && answer.value.snapshot)
        returnedEvent = { id: answer.value.id, fingerprint: eventFingerprint(answer.value) };
      done =
        !!returnedEvent &&
        answer.value.id === eventId &&
        (fields.before
          ? answer.value.attendees?.length === read.value.attendees?.length &&
            matchesCalendarFields(
              noGuestFields(answer.value, alias, record.calendar),
              fields.before,
            )
          : answer.value.status === "cancelled" &&
            cancellationMatches(read.value.snapshot, answer.value.snapshot) &&
            !answer.value.attendeesOmitted &&
            (answer.value.attendees === undefined ||
              (answer.value.attendees.length === card.payload.attendees.length &&
                noGuestAudience(answer.value, alias))) &&
            (answer.value.organizer === undefined ||
              calendarAddressMatches(
                record.calendar === "primary" ? alias : record.calendar,
                answer.value.organizer.email,
              )));
      return done ? { ok: true, operation } : fail(uncertainEvent);
    };
    try {
      const result = await dispatch().catch(() => fail(sent ? uncertainEvent : stopped));
      if (claimed) {
        // Retry only the local transition. A lost commit reply can mean
        // settlement has already completed. Never repeat the Google call.
        await options.cleanup("Calendar compensation cleanup", async () => {
          if (purged()) return;
          if (!sent) return writes.state.releaseInverseUndo(sessionId, inverseId, callId);
          const latest = options.inverses.row(sessionId, writes.brainId, inverseId);
          if (!latest || latest.state !== "undoing") return;
          await writes.state.settleInverseUndo(sessionId, inverseId, callId, {
            outcome: done ? "done" : "unknown",
            restored: [],
            unchanged: [],
            unknown: [],
            partial: false,
            calendarDecisionId,
            ...(!done && returnedEvent
              ? {
                  calendarEventId: returnedEvent.id,
                  calendarTarget: calendarTargetDigest(account, record.calendar, returnedEvent.id),
                }
              : {}),
            ...(returnedEvent && (!done || fields.before)
              ? { calendarFingerprint: returnedEvent.fingerprint }
              : {}),
          });
        });
      }
      return result;
    } catch {
      // A lost settlement receipt keeps the durable dispatch marker. Never
      // turn an attempted change into a pre-dispatch failure or resend it.
      return fail(sent ? uncertainEvent : stopped);
    } finally {
      unlock();
    }
  };
}
export type CalendarCompensate = (
  principal: string,
  session: string,
  request: Request,
  owns: () => boolean,
) => Promise<Answer>;
