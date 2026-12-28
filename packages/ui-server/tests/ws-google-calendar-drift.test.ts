/**
 * Host Calendar duplicate target/audience checks, storage/write faults,
 * cancellation conflicts, time/zone drift, secondary organizer matching, and
 * refresh/audit failures over WebSocket (#4207).
 */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { afterEach, expect, spyOn, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import { until } from "../../../tests/helpers/until";
import { governancePolicyReaderFor } from "../src/brain/governance-policy.js";
import { createPrincipal } from "../src/db/principals.js";
import { createGoogleAllowances, setup as setupAllowances } from "../src/google/allowances.js";
import * as hostModule from "../src/google/host.js";
import * as writeEngine from "../src/google/write-engine.js";
import { createIthacaMcp } from "./fixtures/google-host-fixture.js";
import { seedServingDb } from "./helpers/serving-seed.js";
import {
  SESSION,
  approveCalendar,
  assembly,
  calendarConfirmation,
  calendarEvent,
  calendarJournal,
  calendarRead,
  calendarWrites,
  createAssembly,
  hostedTurn,
  savedAssembly,
  windowAtIthaca,
  writePolicy,
} from "./helpers/ws-google-fixture.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("calendar detects duplicate target keys even when the first value names another event", async () => {
  await hostedTurn(
    "pi",
    async (call) => {
      expect((await call(calendarEvent, createAssembly)).ok).toBe(true);
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: { create_event: { data: savedAssembly } },
      answer: approveCalendar,
      async inspect(app) {
        const row = app.db
          .query("SELECT brain_id,account_identity,inverse_json FROM google_inverses")
          .get() as { brain_id: string; account_identity: string; inverse_json: string };
        const { createGoogleInverseReader } = await import("../src/google/undo.js");
        const reader = createGoogleInverseReader(app.db);
        const changed = (target: string) =>
          reader.calendarChanged(
            row.brain_id,
            row.account_identity,
            "primary",
            target,
            JSON.parse(row.inverse_json).result.fingerprint,
          );
        expect(changed(assembly.id)).toBe(false);
        for (const [key, value] of [
          ["id", '"other"'],
          ["result", '{"id":"other"}'],
          ["calendar", '"other"'],
        ]) {
          const json = row.inverse_json.replace(
            '"' + key + '":',
            '"' + key + '":' + value + ',"' + key + '":',
          );
          expect(json).not.toEqual(row.inverse_json);
          seedServingDb(app.db, (db) =>
            db.query("UPDATE google_inverses SET inverse_json=?").run(json),
          );
          expect(changed(assembly.id), "CALENDAR_DUPLICATE_TARGET " + key).toBe(true);
          expect(changed("unrelated")).toBe(false);
        }
      },
    },
  );
}, 60_000);

for (const tainted of [false, true])
  test(`calendar create still requires one exact card with a stored ${tainted ? "session allowance" : "remembered approval"}`, async () => {
    const cards: unknown[] = [];
    const { fake } = await hostedTurn(
      "pi",
      async (call, _bridge, app, brain) => {
        const { principal_id, brain_id, account } = app.db
          .query("SELECT principal_id,brain_id,account FROM google_training_confirmations")
          .get() as { principal_id: string; brain_id: string; account: string };
        const operation = "calendar.event.create";
        // Calendar exposes no standing choice. Seed a matching operation in
        // the actual store as if a previous release had allowed one.
        if (tainted) {
          expect(
            (
              await call(calendarRead, {
                target: "events",
                calendar: "primary",
                view: "content",
                ...windowAtIthaca,
              })
            ).ok,
          ).toBe(true);
          const { host_epoch } = app.db
            .query("SELECT host_epoch FROM google_host_leases")
            .get() as { host_epoch: string };
          const context = {
            principalId: principal_id,
            brainId: brain_id,
            accountIdentity: account,
            sessionId: SESSION,
            hostEpoch: host_epoch,
            policyHash: governancePolicyReaderFor(brain).load().hash!,
            tainted,
            authorized: true,
            now: Date.now(),
          };
          seedServingDb(app.db, (db) =>
            setupAllowances(db).grant(context, operation, ["action"], "prior-card"),
          );
          expect(createGoogleAllowances(app.db).read(context)).toMatchObject([
            { operation, remaining_items: 100 },
          ]);
        } else {
          const scope = { principal_id, brain_id, account_identity: account };
          const ledger = openGoogleLedger(app.db.filename + ".google-ledger.sqlite");
          ledger.remember(scope, operation, ["action"], Date.now());
          expect(ledger.approvals(scope)).toMatchObject([{ operation }]);
          ledger.close();
        }
        expect(
          await call(calendarEvent, createAssembly),
          "CALENDAR_STORED_AUTHORITY",
        ).toMatchObject({ ok: true, admission: "card", effect: "irreversible" });
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy.replace("create: allow", "create: ask"),
        scenario: {
          list_events: { data: { events: [savedAssembly] } },
          create_event: { data: savedAssembly },
        },
        answer(frame) {
          if (frame.type === "tool_approval_request") cards.push(frame.input);
          return approveCalendar(frame);
        },
      },
    );
    expect(cards, "CALENDAR_STORED_CARD").toMatchObject([
      {
        operation: "calendar.event.create",
        tainted,
        offers: { allow_always: false, allow_for_session: false },
        payload: { after: { title: assembly.summary } },
      },
    ]);
    expect(fake.callsOf("create_event")).toHaveLength(1);
  }, 60_000);

for (const fault of ["busy", "disconnect", "purge", "audit"] as const)
  test(`calendar journal accounts for a compensation interrupted by ${fault}`, async () => {
    const held = Promise.withResolvers<void>();
    if (fault === "busy") {
      const make = writeEngine.createGoogleWriteEngine;
      const spy = spyOn(writeEngine, "createGoogleWriteEngine").mockImplementation((...args) => {
        const engine = make(...args);
        engine.accountLock = async () => {
          throw new Error("account lock timed out");
        };
        return engine;
      });
      cleanups.push(() => spy.mockRestore());
    }
    let fencedDuringAudit: Promise<void> | undefined;
    if (fault === "audit") {
      const make = hostModule.createGoogleToolsHost;
      const spy = spyOn(hostModule, "createGoogleToolsHost").mockImplementation((options) => {
        const tools = make({
          ...options,
          async audit(scope, line, generation) {
            await options.audit!(scope, line, generation);
            if (line.operation === "calendar.event.delete") fencedDuringAudit = tools.fence();
          },
        });
        return tools;
      });
      cleanups.push(() => spy.mockRestore());
    }
    let count = 0;
    let calls: ReturnType<typeof createIthacaMcp>;
    const { fake, audit } = await hostedTurn(
      "pi",
      async (call) => {
        expect((await call(calendarEvent, createAssembly)).ok).toBe(true);
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: { data: savedAssembly },
          delete_event: { data: { id: assembly.id, status: "cancelled" }, wait: held.promise },
        },
        prepare(_app, mcp) {
          calls = mcp;
        },
        answer: approveCalendar,
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
          const preview = await request("/compensation", { inverseId });
          expect(preview.ok).toBe(true);
          const pending = request("/compensation", {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          });
          if (fault === "busy") {
            expect(await pending, "CALENDAR_BUSY_REFUSED").toMatchObject({
              ok: false,
              error: { code: "unavailable", reason: "account_busy" },
            });
            expect(app.db.query("SELECT state FROM google_inverses").get()).toEqual({
              state: "confirmed",
            });
            return;
          }
          const tools = app.wsHost.googleTools!;
          if (fault === "audit") {
            held.resolve();
            const answer = await pending;
            expect(fencedDuringAudit).toBeDefined();
            await fencedDuringAudit;
            count = tools.purge().unrecordedWrites;
            expect(answer, "CALENDAR_COMPENSATION_AUDIT_FENCE").toMatchObject({
              ok: false,
              error: { code: "outcome_unknown", reason: "cancelled" },
            });
            return;
          }
          try {
            await until(
              () => calls.callsOf("delete_event").length === 1,
              "the pending Calendar compensation",
            );
            const fenced = tools.fence();
            // Simulate the drain deadline expiring while the change still runs.
            if (fault === "purge") count = tools.purge().unrecordedWrites;
            held.resolve();
            await fenced;
            if (fault === "disconnect") count = tools.purge().unrecordedWrites;
            expect(await pending, "CALENDAR_DISCONNECT_REFUSED").toMatchObject({
              ok: false,
              error: { code: "outcome_unknown" },
            });
          } finally {
            held.resolve();
          }
        },
      },
    );
    const lines = audit
      .map((e) => e.payload)
      .filter((e) => e.operation === "calendar.event.delete");
    expect([lines.length, count], "CALENDAR_COMPENSATION_ACCOUNTED").toEqual(
      fault === "purge" ? [0, 1] : [1, 0],
    );
    if (fault === "audit") expect(lines[0]).toMatchObject({ outcome: "returned" });
    else if (fault !== "purge")
      expect(lines[0]).toMatchObject({
        outcome: "refused",
        code: fault === "busy" ? "unavailable" : "outcome_unknown",
        reason: fault === "busy" ? "account_busy" : "cancelled",
      });
    expect(fake.callsOf("delete_event")).toHaveLength(fault === "busy" ? 0 : 1);
  }, 60_000);

test("calendar refuses duplicate audience keys on the locked read before updating", async () => {
  const rawStructuredContent = JSON.stringify(savedAssembly).replace(
    '"attendees":[]',
    '"attendees":[{"email":"penelope@example.com"}],"attendees":[]',
  );
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, createAssembly);
      expect(created.ok).toBe(true);
      expect(
        await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          location: "Hall",
        }),
        "CALENDAR_DUPLICATE_AUDIENCE",
      ).toMatchObject({ ok: false });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: [{ data: savedAssembly }, { rawStructuredContent }],
        update_event: { data: { ...savedAssembly, location: "Hall" } },
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
    },
  );
  expect(cards).toHaveLength(2);
  expect(fake.calls).toEqual(["create_event", "get_event", "get_event"]);
}, 60_000);

for (const [status, code, reason] of [
  [400, "transport_incompatible", "http_status"],
  [422, "transport_incompatible", "http_status"],
  [429, "rate_limited", "http_429"],
  [404, "transport_incompatible", "http_404"],
] as const) {
  test(`calendar edit refused with HTTP ${status} leaves no uncertain entry and requires fresh approval`, async () => {
    let approvals = 0;
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        const edit = {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          location: "Hall",
        };
        expect(await call(calendarEvent, edit)).toMatchObject({
          ok: false,
          error: { code, reason },
        });
        expect(approvals).toBe(2);
        expect(await call(calendarEvent, edit), "CALENDAR_REFUSED_EDIT").toMatchObject({
          ok: true,
        });
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: Array.from({ length: 4 }, () => ({ data: savedAssembly })),
          update_event: [{ status }, { data: { ...savedAssembly, location: "Hall" } }],
        },
        answer(frame) {
          if (frame.type === "tool_approval_request") approvals++;
          return approveCalendar(frame);
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          expect(await request()).toMatchObject({
            inverses: [
              { operation: "calendar.event.create" },
              { operation: "calendar.event.update" },
            ],
            unknown: { count: 0 },
          });
        },
      },
    );
    expect(approvals).toBe(3);
    expect(fake.callsOf("update_event")).toHaveLength(2);
  }, 60000);
  test(`calendar compensation refused with HTTP ${status} releases the entry but consumes the approval`, async () => {
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        expect((await call(calendarEvent, createAssembly)).ok).toBe(true);
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: [{ data: savedAssembly }, { data: savedAssembly }],
          delete_event: [{ status }, { data: { id: assembly.id, status: "cancelled" } }],
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
          const path = "/compensation";
          const ticket = async () => {
            const preview = await request(path, { inverseId });
            expect(preview).toMatchObject({ ok: true });
            return {
              inverseId,
              channel: "card",
              approvalId: preview.approvalId,
              card: preview.card,
            };
          };
          const first = await ticket();
          expect(await request(path, first), "CALENDAR_REFUSED_COMPENSATION").toMatchObject({
            ok: false,
            error: { code, reason },
          });
          expect(await request()).toMatchObject({
            inverses: [{ compensation: true }],
            unknown: { count: 0 },
          });
          expect(await request(path, first)).toMatchObject({ ok: false });
          expect(await request(path, await ticket())).toMatchObject({ ok: true });
        },
      },
    );
    expect(fake.callsOf("delete_event")).toHaveLength(2);
  }, 60000);
}

for (const lost of [true, false])
  test(`calendar journal honors the last compensation of an older create after restoring an edit (lost=${lost})`, async () => {
    const edited = { ...savedAssembly, location: "Hall" };
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created.ok).toBe(true);
        expect(
          await call(calendarEvent, {
            action: "update",
            calendar: "primary",
            scope: "instance",
            event: created.result!.event,
            location: "Hall",
          }),
        ).toMatchObject({ ok: true });
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: [savedAssembly, savedAssembly, edited, savedAssembly].map((data) => ({
            data,
          })),
          update_event: [{ data: edited }, { data: savedAssembly }],
          delete_event: lost ? { status: 503 } : { data: { id: assembly.id, status: "cancelled" } },
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const compensate = async (inverseId: string) => {
            const preview = await request("/compensation", { inverseId });
            expect(preview).toMatchObject({ ok: true });
            return request("/compensation", {
              inverseId,
              channel: "card",
              approvalId: preview.approvalId,
              card: preview.card,
            });
          };
          const rows = app.db
            .query(
              "SELECT brain_id,account_identity,inverse_id,inverse_json FROM google_inverses ORDER BY decision_event_id",
            )
            .all() as {
            brain_id: string;
            account_identity: string;
            inverse_id: string;
            inverse_json: string;
          }[];
          expect(rows).toHaveLength(2);
          const create = rows[0]!,
            edit = rows[1]!;
          const { createGoogleInverseReader } = await import("../src/google/undo.js");
          const reader = createGoogleInverseReader(app.db);
          const changed = (target = assembly.id) =>
            reader.calendarChanged(
              create.brain_id,
              create.account_identity,
              "primary",
              target,
              target === assembly.id
                ? JSON.parse(create.inverse_json).result.fingerprint
                : "a".repeat(64),
            );
          expect(changed()).toBe(true);
          expect(await compensate(edit.inverse_id)).toMatchObject({ ok: true });
          expect(changed()).toBe(false);
          expect(await compensate(create.inverse_id)).toMatchObject(
            lost ? { ok: false, error: { code: "outcome_unknown" } } : { ok: true },
          );
          expect(changed(), "CALENDAR_LAST_COMPENSATION").toBe(true);
          expect(changed("unrelated")).toBe(false);
        },
      },
    );
    expect(fake.callsOf("delete_event")).toHaveLength(1);
  }, 60000);

test("calendar verified create keeps a journal proposal when saving its chat handle fails", async () => {
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const answer = await call(calendarEvent, createAssembly);
      expect(structuredClone(answer), "CALENDAR_HANDLE_DELIVERY").toMatchObject({
        ok: false,
        error: {
          code: "unavailable",
          reason: "calendar_handle_not_saved",
          message: expect.stringContaining("Do not repeat"),
        },
      });
      expect(answer).not.toHaveProperty("result");
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      prepare(app) {
        seedServingDb(app.db, (db) =>
          db.run(
            "CREATE TRIGGER refuse_handle BEFORE INSERT ON google_calendar_handles BEGIN SELECT RAISE(ABORT,'Loom busy'); END",
          ),
        );
      },
      scenario: {
        create_event: { data: savedAssembly },
        get_event: { data: savedAssembly },
        delete_event: { data: { id: assembly.id, status: "cancelled" } },
      },
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const listing = await request();
        expect(listing).toMatchObject({
          inverses: [{ compensation: true }],
          unknown: { count: 0 },
        });
        const { inverseId } = (listing.inverses as { inverseId: string }[])[0]!;
        const path = "/compensation";
        const preview = await request(path, { inverseId });
        expect(preview).toMatchObject({ ok: true });
        expect(
          await request(path, {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          }),
        ).toMatchObject({ ok: true });
      },
    },
  );
  expect(fake.calls).toEqual(["create_event", "get_event", "delete_event"]);
}, 60000);

const cancellationConflicts: Record<string, Record<string, unknown>> = {
  delete: { organizer: { email: "loom@example.com", self: true } },
  "delete organizer ID": { organizer: { ...savedAssembly.organizer, id: "loom" } },
  "delete attendee ID": { attendees: [{ ...savedAssembly.organizer, id: "loom" }] },
  "delete attendee response": {
    attendees: [{ ...savedAssembly.organizer, responseStatus: "declined" }],
  },
  "delete guest": { attendees: [{ email: "penelope@example.com" }] },
  "delete resource": { attendees: [{ ...savedAssembly.organizer, resource: true }] },
  "delete missing self": { attendees: [] },
  "delete omitted": { attendeesOmitted: true },
  "delete series": { recurrence: ["RRULE:FREQ=DAILY"] },
  "delete instance": { recurringEventId: "series" },
  "delete exception": { originalStartTime: assembly.start },
  "delete changed title": { summary: "Loom" },
  "delete special event": { eventType: "WORKING_LOCATION" },
  "delete attachment": { attachments: [{ fileUrl: "https://example.com" }] },
  "delete conference": { conferenceData: { videoEntryPoint: { uri: "https://example.com" } } },
};
for (const action of ["edit", "restore", ...Object.keys(cancellationConflicts)])
  test(`calendar refuses a conflicting ${action} reply even when the event id matches`, async () => {
    const deleting = action.startsWith("delete");
    const attending = {
      ...savedAssembly,
      organizer: { ...savedAssembly.organizer, id: "owner" },
      attendees: [
        { email: savedAssembly.organizer.email, id: "owner", responseStatus: "accepted" },
      ],
    };
    const original = action === "restore" ? savedAssembly : attending;
    const edited = { ...original, location: "Hall" };
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created.ok).toBe(true);
        if (deleting) return;
        const change = await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          location: "Hall",
        });
        if (action === "edit")
          expect(change, "CALENDAR_EDIT_MEMBERSHIP").toMatchObject({
            ok: false,
            error: { code: "outcome_unknown" },
          });
        else expect(change.ok).toBe(true);
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy + "\n  calendar: {invite: [self]}",
        answer: approveCalendar,
        scenario: {
          create_event: { data: original },
          get_event: [original, original, edited].map((data) => ({ data })),
          update_event: [
            { data: action === "edit" ? { ...edited, attendees: [] } : edited },
            { data: attending },
          ],
          delete_event: {
            data: {
              id: assembly.id,
              status: "cancelled",
              ...cancellationConflicts[action],
            },
          },
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          if (action !== "edit") {
            const { inverseId } = ((await request()).inverses as { inverseId: string }[]).at(-1)!;
            const path = "/compensation";
            const preview = await request(path, { inverseId });
            expect(preview.ok).toBe(true);
            expect(
              await request(path, {
                inverseId,
                channel: "card",
                approvalId: preview.approvalId,
                card: preview.card,
              }),
              "CALENDAR_COMPENSATION_CONFLICT " + action,
            ).toMatchObject({
              ok: false,
              error: { code: "outcome_unknown" },
            });
            const row = app.db
              .query("SELECT inverse_json FROM google_inverses WHERE state='unknown'")
              .get() as { inverse_json: string };
            expect(JSON.parse(row.inverse_json).undo.calendarFingerprint).toMatch(/^[a-f0-9]{64}$/);
          }
          expect((await request()).unknown).toMatchObject({ count: 1 });
        },
      },
    );
    expect(fake.callsOf(deleting ? "delete_event" : "update_event")).toHaveLength(
      action === "restore" ? 2 : 1,
    );
  }, 60000);

const assemblyOffset = {
  start: { dateTime: "2026-07-12T11:00:00+03:00" },
  end: { dateTime: "2026-07-12T12:00:00+03:00" },
};
for (const mismatch of [
  "nanosecond drift",
  "missing organizer",
  "invalid interval",
  "mixed confirmation",
  "mixed repeated confirmation",
  "mixed error",
] as const)
  test(`calendar verified create accepts equivalent offsets and guards the returned target after ${mismatch}`, async () => {
    const input = {
      ...createAssembly,
      start: "2026-07-12T11:00:00.000000001+03:00",
      end: assemblyOffset.end.dateTime,
    };
    const saved = { ...savedAssembly, start: { dateTime: "2026-07-12T08:00:00.000000001Z" } };
    const mixed = { result: { ...calendarConfirmation(), structuredContent: saved } };
    const replies = {
      "nanosecond drift": [{ data: savedAssembly }],
      "missing organizer": [{ data: { ...saved, organizer: undefined } }],
      "invalid interval": [{ data: { ...saved, end: { dateTime: "2026-07-12T07:00:00Z" } } }],
      "mixed confirmation": [mixed],
      "mixed repeated confirmation": [{ result: calendarConfirmation() }, mixed],
      "mixed error": [{ result: { isError: true, structuredContent: saved } }],
    };
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        expect(await call(calendarEvent, input), "CALENDAR_OFFSET_CREATE").toMatchObject({
          ok: true,
        });
        expect(
          await call(calendarEvent, input),
          mismatch === "nanosecond drift"
            ? "CALENDAR_NANOSECOND_DRIFT"
            : "CALENDAR_UNCERTAIN_CREATE " + mismatch,
        ).toMatchObject({
          ok: false,
          error: { code: "outcome_unknown" },
        });
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        scenario: {
          create_event: [{ data: saved }, ...replies[mismatch]],
          get_event: { data: saved },
          delete_event: { data: { id: assembly.id, status: "cancelled" } },
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const listing = await request();
          expect(listing).toMatchObject({
            inverses: [{ compensation: true }, { compensation: false }],
            unknown: { count: 1 },
          });
          const { inverseId } = (listing.inverses as { inverseId: string }[])[0]!;
          const path = "/compensation";
          const preview = await request(path, { inverseId });
          expect(preview.ok).toBe(true);
          expect(
            await request(path, {
              inverseId,
              channel: "card",
              approvalId: preview.approvalId,
              card: preview.card,
            }),
            "CALENDAR_UNVERIFIED_CREATE_TARGET",
          ).toMatchObject({
            ok: false,
            error: { reason: "event_changed" },
          });
        },
      },
    );
    expect(fake.calls).toEqual(
      mismatch === "mixed repeated confirmation"
        ? ["create_event", "create_event", "create_event"]
        : ["create_event", "create_event"],
    );
  }, 60000);

for (const stage of ["edit", "restoration"] as const)
  test(`calendar checks the retained self attendee against current invite policy before ${stage}`, async () => {
    const original = { ...savedAssembly, attendees: [savedAssembly.organizer] };
    const edited = { ...original, location: "Hall" };
    const cards: unknown[] = [];
    let policyPath: string, owner: ReturnType<typeof createPrincipal>, inverseId: string;
    const { fake } = await hostedTurn(
      "pi",
      async (call, _bridge, _app, brain) => {
        policyPath = resolve(brain, "context/policies/governance.md");
        const list = await call(calendarRead, {
          target: "events",
          calendar: "primary",
          ...windowAtIthaca,
        });
        const event = (list.result!.events as { event: string }[])[0]!.event;
        const change = await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event,
          location: "Hall",
        });
        if (stage === "edit")
          expect(change, "CALENDAR_RETAINED_SELF").toMatchObject({
            ok: false,
            error: { reason: "invitee_not_allowed" },
          });
        else expect(change).toMatchObject({ ok: true });
      },
      {
        calendarScopes: calendarWrites,
        policy: stage === "edit" ? writePolicy : writePolicy + "\n  calendar: {invite: [self]}",
        answer(frame) {
          if (frame.type === "tool_approval_request") cards.push(frame.input);
          return approveCalendar(frame);
        },
        scenario: {
          list_events: { data: { events: [original] } },
          get_event: [original, original].map((data) => ({ data })),
          update_event: { data: edited },
        },
        async inspect(app, _reload, _frames, principal) {
          if (stage === "edit") return;
          owner = principal;
          const request = await calendarJournal(app, owner);
          inverseId = ((await request()).inverses as { inverseId: string }[])[0]!.inverseId;
          expect(await request("/compensation", { inverseId })).toMatchObject({ ok: true });
          await writeFile(
            policyPath,
            `---\nschema_version: 1\n${writePolicy}\n---\nIthaca's Calendar rules.\n`,
          );
        },
        restarted:
          stage === "edit"
            ? undefined
            : async (app) => {
                const request = await calendarJournal(app, owner);
                expect(
                  await request("/compensation", { inverseId }),
                  "CALENDAR_RESTORE_SELF",
                ).toMatchObject({ ok: false, error: { reason: "compensation_unavailable" } });
              },
      },
    );
    expect(cards).toEqual(
      stage === "edit"
        ? []
        : [
            expect.objectContaining({
              payload: expect.objectContaining({ attendees: [savedAssembly.organizer.email] }),
            }),
          ],
    );
    expect(fake.callsOf("update_event")).toHaveLength(stage === "edit" ? 0 : 1);
  }, 60000);

test("calendar edit accepts an unchanged self attendee without modifying membership", async () => {
  const account = savedAssembly.organizer.email;
  const event = { ...savedAssembly, attendees: [{ email: account, self: true }] };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const list = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      const handle = (list.result!.events as { event: string }[])[0]!.event;
      const edit = {
        action: "update",
        calendar: "primary",
        scope: "instance",
        event: handle,
        title: "Assembly in the hall",
      };
      expect(
        await call(calendarEvent, { ...edit, attendees: [] }),
        "CALENDAR_SELF_REMOVAL",
      ).toMatchObject({ ok: false, error: { reason: "event_ineligible" } });
      expect(
        await call(calendarEvent, { ...edit, attendees: [account] }),
        "CALENDAR_SELF_ADDITION",
      ).toMatchObject({ ok: false, error: { reason: "event_ineligible" } });
      expect(
        await call(calendarEvent, { ...edit, attendees: [account] }),
        "CALENDAR_SELF_ECHO",
      ).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy + "\n  calendar: {invite: [self]}",
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_events: { data: { events: [event] } },
        get_event: [event, savedAssembly, event, event].map((data) => ({ data })),
        update_event: { data: { ...event, summary: "Assembly in the hall" } },
      },
    },
  );
  expect(cards).toHaveLength(1);
  expect(fake.callsOf("update_event").map((c) => c.params.arguments)).toEqual([
    {
      eventId: assembly.id,
      summary: "Assembly in the hall",
      addGoogleMeetUrl: false,
      notificationLevel: "NONE",
    },
  ]);
}, 60000);

test("calendar refuses a time restoration when Google added a named zone", async () => {
  const start = "2026-07-12T10:00:00Z",
    end = "2026-07-12T11:00:00Z";
  const saved = {
    ...savedAssembly,
    start: { dateTime: start, timeZone: "Europe/Athens" },
    end: { dateTime: end, timeZone: "Europe/Athens" },
  };
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, createAssembly);
      expect(
        await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          start,
          end,
        }),
      ).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: [savedAssembly, savedAssembly, saved].map((data) => ({ data })),
        update_event: [{ data: saved }, { data: savedAssembly }],
      },
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const entry = ((await request()).inverses as { inverseId: string }[])[1]!;
        const { inverseId } = entry;
        const path = "/compensation";
        expect(await request(path, { inverseId }), "CALENDAR_ZONE_PREVIEW").toMatchObject({
          ok: false,
        });
        expect(entry).toMatchObject({
          compensation: false,
          undo: { reason: "snapshot_not_restorable" },
        });
        // An inaccurate local hint cannot authorize a lossy patch.
        seedServingDb(app.db, (db) =>
          db
            .query(
              "UPDATE google_inverses SET inverse_json=json_set(inverse_json,'$.result.calendarNamedZone',json('false')) WHERE inverse_id=?",
            )
            .run(inverseId),
        );
        const preview = await request(path, { inverseId });
        expect(preview.ok).toBe(true);
        expect(
          await request(path, {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          }),
          "CALENDAR_ZONE_LOCKED",
        ).toMatchObject({ ok: false, error: { reason: "event_changed" } });
      },
    },
  );
  expect(fake.callsOf("update_event")).toHaveLength(1);
}, 60000);

test("calendar an unverified edit cannot become a baseline by changing only its state", async () => {
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, createAssembly);
      expect(
        await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          location: "Hall",
        }),
      ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: [savedAssembly, savedAssembly, savedAssembly].map((data) => ({ data })),
        update_event: { data: savedAssembly },
        delete_event: { data: { id: savedAssembly.id, status: "cancelled" } },
      },
      async inspect(app, _reload, _frames, principal) {
        seedServingDb(app.db, (db) =>
          db.run("UPDATE google_inverses SET state='confirmed' WHERE state='unknown'"),
        );
        const request = await calendarJournal(app, principal);
        const listing = await request();
        const { inverseId } = (listing.inverses as { inverseId: string }[])[0]!;
        const path = "/compensation";
        const preview = await request(path, { inverseId });
        expect(preview.ok).toBe(true);
        expect(
          await request(path, {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          }),
          "CALENDAR_UNVERIFIED_BASELINE",
        ).toMatchObject({ ok: false, error: { reason: "event_changed" } });
        expect(listing.unknown).toMatchObject({ count: 1, changes: [{ cause: "write" }] });
      },
    },
  );
  expect(fake.callsOf("delete_event")).toHaveLength(0);
}, 60000);

for (const eventType of ["DEFAULT", "EVENT_TYPE_UNSPECIFIED"])
  test(`calendar verified edit and restoration accept equivalent display zones while locked snapshots stay exact for ${eventType}`, async () => {
    const regular = { ...savedAssembly, eventType };
    const changed = { ...regular, location: "Hall" };
    const shown = { ...changed, ...assemblyOffset };
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created, "CALENDAR_REGULAR_EVENT_TYPE").toMatchObject({ ok: true });
        expect(
          await call(calendarEvent, {
            action: "update",
            calendar: "primary",
            scope: "instance",
            event: created.result!.event,
            location: "Hall",
          }),
          "CALENDAR_OFFSET_UPDATE",
        ).toMatchObject({ ok: true });
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        scenario: {
          create_event: { data: regular },
          get_event: [regular, regular, changed, shown].map((data) => ({ data })),
          update_event: [{ data: shown }, { data: { ...regular, ...assemblyOffset } }],
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const { inverseId } = ((await request()).inverses as { inverseId: string }[])[1]!;
          const path = "/compensation";
          const restore = async () => {
            const preview = await request(path, { inverseId });
            expect(preview).toMatchObject({ ok: true });
            return request(path, {
              inverseId,
              channel: "card",
              approvalId: preview.approvalId,
              card: preview.card,
            });
          };
          expect(await restore(), "CALENDAR_OFFSET_LOCKED").toMatchObject({
            ok: false,
            error: { reason: "event_changed" },
          });
          expect(await restore(), "CALENDAR_OFFSET_RESTORE").toMatchObject({ ok: true });
        },
      },
    );
    expect(fake.callsOf("update_event").map((c) => c.params.arguments)).toEqual(
      ["Hall", ""].map((location) => ({
        eventId: assembly.id,
        addGoogleMeetUrl: false,
        notificationLevel: "NONE",
        location,
      })),
    );
  }, 60000);

for (const effect of ["create", "edit", "lost reply"] as const)
  test(`calendar journal matches secondary domains after ${effect} without folding other local parts`, async () => {
    const calendarId = "loom@EXAMPLE.COM";
    const original = { ...savedAssembly, organizer: { email: "loom@example.com" } };
    const edited = { ...original, location: "Hall" };
    await hostedTurn(
      "pi",
      async (call) => {
        const list = await call(calendarRead, { target: "calendars" });
        const calendar = (list.result!.calendars as { calendar: string }[])[0]!.calendar;
        const created = await call(calendarEvent, { ...createAssembly, calendar });
        expect(created.ok).toBe(true);
        if (effect === "create") return;
        const change = await call(calendarEvent, {
          action: "update",
          calendar,
          event: created.result!.event,
          scope: "instance",
          location: "Hall",
        });
        expect(change).toMatchObject(
          effect === "edit" ? { ok: true } : { ok: false, error: { code: "outcome_unknown" } },
        );
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        scenario: {
          list_calendars: { data: { calendars: [{ id: calendarId }] } },
          create_event: { data: original },
          get_event: [original, original].map((data) => ({ data })),
          update_event: effect === "edit" ? { data: edited } : { status: 503 },
        },
        async inspect(app) {
          const row = app.db
            .query(
              "SELECT brain_id,account_identity,inverse_json FROM google_inverses ORDER BY decision_event_id DESC LIMIT 1",
            )
            .get() as { brain_id: string; account_identity: string; inverse_json: string };
          const { createGoogleInverseReader } = await import("../src/google/undo.js");
          const reader = createGoogleInverseReader(app.db);
          const changed = (calendar: string, hash = "a".repeat(64)) =>
            reader.calendarChanged(row.brain_id, row.account_identity, calendar, assembly.id, hash);
          if (effect === "lost reply")
            seedServingDb(app.db, (db) => {
              db.run("DELETE FROM google_inverses WHERE state='confirmed'");
              db.run("UPDATE google_inverses SET inverse_json='{}' WHERE state='unknown'");
            });
          expect(changed(calendarId)).toBe(true);
          expect(changed("Loom@example.com")).toBe(false);
          expect(changed("primary")).toBe(false);
          expect(changed("loom@example.com"), "CALENDAR_DOMAIN_ALIAS " + effect).toBe(true);
          if (effect !== "lost reply")
            expect(
              changed("loom@example.com", JSON.parse(row.inverse_json).result.fingerprint),
            ).toBe(false);
        },
      },
    );
  }, 60000);

test("calendar secondary organizer must match the selected calendar, including for compensation", async () => {
  const calendarId = "loom@example.com";
  const secondary = { ...savedAssembly, organizer: { email: calendarId, self: true } };
  const edited = { ...secondary, location: "Hall" };
  const outsider = { ...secondary, organizer: { email: "penelope@example.com", self: true } };
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const list = await call(calendarRead, { target: "calendars" });
      const calendar = (list.result!.calendars as { calendar: string }[])[0]!.calendar;
      const created = await call(calendarEvent, { ...createAssembly, calendar });
      expect(created, "CALENDAR_SECONDARY_CREATE").toMatchObject({ ok: true });
      const input = {
        action: "update",
        calendar,
        event: created.result!.event,
        scope: "instance",
        location: "Hall",
      };
      expect((await call(calendarEvent, input)).ok).toBe(false);
      expect((await call(calendarEvent, input)).ok).toBe(true);
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: {
        list_calendars: { data: { calendars: [{ id: calendarId }] } },
        create_event: { data: secondary },
        get_event: [outsider, secondary, secondary, edited].map((data) => ({ data })),
        update_event: [{ data: edited }, { data: secondary }],
      },
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const { inverseId } = ((await request()).inverses as { inverseId: string }[])[1]!;
        const path = "/compensation";
        const preview = await request(path, { inverseId });
        expect(preview).toMatchObject({ ok: true, card: { payload: { calendar: calendarId } } });
        expect(
          await request(path, {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          }),
        ).toMatchObject({ ok: true });
      },
    },
  );
  expect(fake.callsOf("update_event").map((c) => c.params.arguments)).toEqual(
    ["Hall", ""].map((location) => ({
      eventId: assembly.id,
      calendarId,
      addGoogleMeetUrl: false,
      notificationLevel: "NONE",
      location,
    })),
  );
}, 60000);

for (const stage of ["refresh", "audit"] as const)
  test(`calendar verified edit withholds an evicted handle during ${stage}`, async () => {
    const { fake } = await hostedTurn(
      "pi",
      async (call, _bridge, app) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created.ok).toBe(true);
        seedServingDb(app.db, (db) =>
          db.run(
            stage === "refresh"
              ? "CREATE TRIGGER evict_handle AFTER UPDATE ON google_calendar_handles BEGIN DELETE FROM google_calendar_handles; END"
              : "CREATE TRIGGER evict_handle AFTER INSERT ON governance_events WHEN NEW.kind='google_call' BEGIN DELETE FROM google_calendar_handles; END",
          ),
        );
        const answer = await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          location: "Hall",
        });
        expect(app.db.query("SELECT COUNT(*) AS n FROM google_calendar_handles").get()).toEqual({
          n: 0,
        });
        expect(answer, "CALENDAR_EVICTED_HANDLE").toMatchObject({
          ok: false,
          error: { reason: "calendar_handle_not_saved" },
        });
        expect(answer).not.toHaveProperty("result");
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: [{ data: savedAssembly }, { data: savedAssembly }],
          update_event: { data: { ...savedAssembly, location: "Hall" } },
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          expect(await request()).toMatchObject({
            inverses: [{ compensation: true }, { compensation: true }],
            unknown: { count: 0 },
          });
        },
      },
    );
    expect(fake.callsOf("update_event")).toHaveLength(1);
  }, 60000);

for (const failure of ["handle", "journal"] as const)
  for (const gap of ["audit", "covered", "marked"] as const)
    test(`calendar confirmed ${failure} failure rechecks the audience during ${gap}`, async () => {
      const { fake, audit } = await hostedTurn(
        "pi",
        async (call) => {
          const answer = await call(calendarEvent, createAssembly);
          expect(answer, "CALENDAR_AUDIT_AUDIENCE").toMatchObject({
            ok: false,
            error: {
              code: "recording_unavailable",
              reason: gap === "covered" ? "note_record_unavailable" : "chat_not_marked",
              message: expect.stringContaining("Check Calendar before trying again"),
            },
          });
        },
        {
          calendarScopes: calendarWrites,
          policy: writePolicy,
          answer: approveCalendar,
          scenario: { create_event: { data: savedAssembly } },
          prepare(app) {
            seedServingDb(app.db, (db) =>
              db.run(
                failure === "handle"
                  ? "CREATE TRIGGER refuse_handle BEFORE INSERT ON google_calendar_handles BEGIN SELECT RAISE(ABORT,'Loom busy'); END"
                  : "CREATE TRIGGER refuse_result BEFORE UPDATE ON google_inverses WHEN NEW.state='confirmed' BEGIN SELECT RAISE(ABORT,'Loom busy'); END",
              ),
            );
            if (gap !== "audit") {
              const table = gap === "covered" ? "google_note_prints" : "google_chat_markers";
              seedServingDb(app.db, (db) =>
                db.run(
                  `CREATE TRIGGER refuse_record BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'Loom busy'); END`,
                ),
              );
              return;
            }
            const tools = app.wsHost.googleTools!;
            const invoke = tools.call.bind(tools);
            const audited = app.db.query(
              "SELECT 1 FROM governance_events WHERE kind='google_call'",
            );
            const spy = spyOn(tools, "call").mockImplementation((turn, call) =>
              invoke({ ...turn, sessionId: () => (audited.get() ? null : turn.sessionId()) }, call),
            );
            cleanups.push(() => {
              spy.mockRestore();
            });
          },
          async inspect(app) {
            if (failure === "journal") {
              const row = app.db
                .query("SELECT brain_id,account_identity,inverse_json FROM google_inverses")
                .get() as { brain_id: string; account_identity: string; inverse_json: string };
              const { createGoogleInverseReader } = await import("../src/google/undo.js");
              const reader = createGoogleInverseReader(app.db);
              // A new read after an external edit has a different fingerprint.
              const changed = (id: string) =>
                reader.calendarChanged(
                  row.brain_id,
                  row.account_identity,
                  "primary",
                  id,
                  "b".repeat(64),
                );
              expect(changed(assembly.id), "CALENDAR_UNRECORDED_CREATE_TARGET").toBe(true);
              expect(changed("unrelated")).toBe(false);
              expect(JSON.parse(row.inverse_json).result).toEqual({
                id: assembly.id,
                calendarSelfAttendee: false,
                calendarNamedZone: false,
                fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
              });
            }
            expect(app.db.query("SELECT state FROM google_inverses").get()).toEqual({
              state: failure === "handle" ? "confirmed" : "unknown",
            });
          },
        },
      );
      expect(audit.map((e) => e.payload.outcome)).toEqual(
        gap === "audit" ? ["refused", "withheld"] : ["refused"],
      );
      if (gap === "audit")
        expect(audit[1]!.payload.callId, "CALENDAR_AUDIT_CORRECTION").toBe(
          audit[0]!.payload.callId,
        );
      expect(fake.calls).toEqual(["create_event"]);
    }, 60000);
