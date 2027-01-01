/**
 * Host Calendar journal compensation, owner-only inference, uncertain
 * evidence, policy/connection/lost-reply conflicts, and re-login approval
 * over WebSocket (#4207).
 */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { afterEach, expect, spyOn, test } from "bun:test";
import { chmod, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  removeGoogleDisconnectIntent,
  writeGoogleDisconnectIntent,
} from "@schlessera/brain-common/internal/google-token";
import { until } from "../../../tests/helpers/until";
import { prompt } from "../../common/tests/support/google-mcp.js";
import { createPrincipal } from "../src/db/principals.js";
import { seedServingDb } from "./helpers/serving-seed.js";
import {
  ROOT,
  SESSION,
  approveCalendar,
  assembly,
  calendarConfirmation,
  calendarEvent,
  calendarJournal,
  calendarRead,
  calendarRespond,
  calendarTargetHandle,
  calendarWrites,
  createAssembly,
  hostAddress,
  hostedTurn,
  invitationConfirmation,
  invitePolicy,
  ownerAssembly,
  penelope,
  savedAssembly,
  windowAtIthaca,
  writePolicy,
  type Result,
} from "./helpers/ws-google-fixture.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("calendar journal compensation answers once and displays a separate receipt", async () => {
  const dialog = invitationConfirmation();
  dialog.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice.title =
    "Allow delete_event?";
  dialog.inputRequests.approval_choice.params.message = "Remove the assembly?";
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      expect(await call(calendarEvent, createAssembly)).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: { data: savedAssembly },
        delete_event: [{ result: dialog }, { data: { id: savedAssembly.id, status: "cancelled" } }],
      },
      async inspect(app, _reload, frames, principal) {
        const request = await calendarJournal(app, principal);
        const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
        // The change stays listed as confirmed, which the host knows from its own record; only its review is held back
        // while Google is disconnected or its home cannot be read, and it comes back by itself (#5974).
        const listed = async () => {
          const { inverses, unknown, withheld } = await request();
          return { inverses, unknown, withheld };
        };
        const offered = {
          inverses: [
            expect.objectContaining({
              inverseId,
              operation: "calendar.event.create",
              compensation: true,
              undo: { available: false, reason: "separate_approval" },
            }),
          ],
          unknown: { count: 0, changes: [] },
          withheld: undefined,
        };
        const confirmed = {
          ...offered,
          inverses: [
            expect.objectContaining({
              inverseId,
              operation: "calendar.event.create",
              compensation: false,
              undo: { available: false, reason: "separate_approval" },
            }),
          ],
          withheld: true,
        };
        expect(await listed(), "CALENDAR_CONNECTED_CONTROL").toEqual(offered);
        const home = (await app.wsHost.google!.status()).home.path!;
        writeGoogleDisconnectIntent(
          home,
          {
            connection: null,
            phase: "ended",
            cause: null,
            account: null,
            purges: { host: "unfinished" },
          },
          new Date("2026-07-12T09:00:00Z"),
        );
        expect(await listed(), "CALENDAR_DISCONNECTED_CONFIRMED_NOT_OFFERED").toEqual(confirmed);
        expect(
          await request("/compensation", { inverseId }),
          "CALENDAR_DISCONNECTED_REVIEW_REFUSED",
        ).toMatchObject({ ok: false });
        removeGoogleDisconnectIntent(home);
        expect(await listed(), "CALENDAR_CONNECTED_OFFERED").toEqual(offered);
        await chmod(home, 0o755);
        try {
          expect(await listed(), "CALENDAR_UNPLACED_CONFIRMED_NOT_OFFERED").toEqual(confirmed);
          expect(
            await request("/compensation", { inverseId }),
            "CALENDAR_UNPLACED_REVIEW_REFUSED",
          ).toMatchObject({ ok: false });
        } finally {
          await chmod(home, 0o700);
        }
        expect(await listed(), "CALENDAR_REPLACED_OFFERED").toEqual(offered);
        const preview = await request("/compensation", { inverseId });
        expect(preview.ok).toBe(true);
        const commit = spyOn(app.wsHost.googleState!, "commitGoogleDecision");
        const result = await request("/compensation", {
          inverseId,
          channel: "card",
          approvalId: preview.approvalId,
          card: preview.card,
        });
        expect(result).toMatchObject({ ok: true });
        // Its decision names the generation its request was admitted in, as a call's does (#5974).
        expect(
          commit.mock.calls.map((args) => args[2]),
          "CALENDAR_COMPENSATION_NAMES_ITS_GENERATION",
        ).toEqual([app.wsHost.googleTools!.auditGeneration()]);
        commit.mockRestore();
        const receipts = frames
          .map((text) => JSON.parse(text))
          .filter((frame) => frame.type === "google_calendar_answered");
        expect(receipts, "CALENDAR_SEPARATE_DIALOG").toMatchObject([
          {
            answer: {
              separate: true,
              tool: "delete_event",
              choice: "ALLOW_ONCE",
              message: "Remove the assembly?",
            },
          },
        ]);
        expect(app.wsHost.googleReadGrants!.calendarAnswers(SESSION)).toEqual([receipts[0].answer]);
      },
    },
  );
  const calls = fake.callsOf("delete_event");
  expect(calls).toHaveLength(2);
  expect(calls[1]!.params.arguments).toEqual(calls[0]!.params.arguments);
  expect(calls[1]!.params.inputResponses).toMatchObject({
    approval_choice: { content: { approval_choice: "ALLOW_ONCE" } },
  });
}, 60000);

test("calendar journal restores only the approved edit and rejects corrupted, expired and replayed records", async () => {
  const edited = { ...savedAssembly, location: "Hall" };
  const { fake } = await hostedTurn(
    "claude",
    async (call) => {
      const list = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      const event = (list.result!.events as { event: string }[])[0]!.event;
      expect(
        await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          event,
          scope: "instance",
          location: "Hall",
        }),
      ).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        list_events: { data: { events: [savedAssembly] } },
        get_event: [{ data: savedAssembly }, { data: savedAssembly }, { data: edited }],
        update_event: [{ data: edited }, { data: savedAssembly }],
      },
      answer: approveCalendar,
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
        const path = "/compensation";
        const preview = await request(path, { inverseId });
        expect(preview).toMatchObject({
          ok: true,
          card: {
            operation: "calendar.event.update",
            payload: { before: { location: "Hall" }, after: { location: "" }, compensation: true },
          },
        });
        const exact = {
          inverseId,
          channel: "card",
          approvalId: preview.approvalId,
          card: preview.card,
        };
        expect(await request(path, { ...exact, channel: "voice" })).toHaveProperty("error");
        const row = app.db
          .query("SELECT precondition_json,expires_at,snapshot FROM google_inverses")
          .get() as { precondition_json: string; expires_at: number; snapshot: Uint8Array };
        const change = (pre: string, expiry: number, bytes: Uint8Array) =>
          seedServingDb(app.db, (db) =>
            db
              .query("UPDATE google_inverses SET precondition_json=?,expires_at=?,snapshot=?")
              .run(pre, expiry, bytes),
          );
        for (const [pre, expiry, bytes] of [
          ["{}", row.expires_at, row.snapshot],
          [
            JSON.stringify({ ...JSON.parse(row.precondition_json), target: "0".repeat(64) }),
            row.expires_at,
            row.snapshot,
          ],
          [row.precondition_json, Date.now() - 1, row.snapshot],
          [
            row.precondition_json,
            row.expires_at,
            new TextEncoder().encode(
              new TextDecoder().decode(row.snapshot).replace("Ithaca", "Changed"),
            ),
          ],
        ] as const) {
          change(pre, expiry, bytes);
          expect(await request(path, { inverseId })).toMatchObject({ ok: false });
        }
        change(row.precondition_json, row.expires_at, row.snapshot);
        expect(await request(path, exact)).toMatchObject({
          ok: true,
          operation: "calendar.event.update",
        });
        expect(await request(path, exact)).toMatchObject({ ok: false });
        expect(await request(), "CALENDAR_SETTLED_JOURNAL").toMatchObject({
          inverses: [{ compensation: false, undo: { available: false, reason: "undone" } }],
          unknown: { count: 0 },
        });
        expect(app.db.query("SELECT state,snapshot FROM google_inverses").get()).toEqual({
          state: "undone",
          snapshot: null,
        });
        const restored = app.db
          .query("SELECT brain_id,account_identity,inverse_json FROM google_inverses")
          .get() as { brain_id: string; account_identity: string; inverse_json: string };
        const { result, undo } = JSON.parse(restored.inverse_json);
        expect(undo.calendarFingerprint, "CALENDAR_RESTORED_FINGERPRINT").toMatch(/^[a-f0-9]{64}$/);
        const { createGoogleInverseReader } = await import("../src/google/undo.js");
        const reader = createGoogleInverseReader(app.db);
        const changed = (hash: string) =>
          reader.calendarChanged(
            restored.brain_id,
            restored.account_identity,
            "primary",
            assembly.id,
            hash,
          );
        expect(changed(undo.calendarFingerprint)).toBe(false);
        expect(changed(result.fingerprint)).toBe(true);
        for (const field of ["eventId", "result.id"]) {
          seedServingDb(app.db, (db) =>
            db
              .query("UPDATE google_inverses SET inverse_json=json_set(?, ?, 'other')")
              .run(restored.inverse_json, "$." + field),
          );
          expect(changed(undo.calendarFingerprint), "CALENDAR_CONFLICTING_TARGET " + field).toBe(
            true,
          );
        }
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
}, 60_000);

test("calendar distinguishes empty conference data from drift and unprojected conference details", async () => {
  const empty = { ...savedAssembly, conferenceData: {} };
  const results: Result[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, createAssembly);
      results.push(created);
      if (!created.ok) return;
      const edit = {
        action: "update",
        calendar: "primary",
        event: created.result!.event,
        scope: "instance",
        location: "Hall",
      };
      results.push(await call(calendarEvent, edit));
      results.push(await call(calendarEvent, edit));
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: {
        create_event: { data: empty },
        get_event: [empty, savedAssembly, empty, empty].map((data) => ({ data })),
        update_event: {
          data: { ...empty, location: "Hall", conferenceData: { conferenceId: "ithaca" } },
        },
      },
    },
  );
  expect(results[0], "CALENDAR_EMPTY_CONFERENCE").toMatchObject({ ok: true });
  expect(results[1], "CALENDAR_CONFERENCE_DRIFT").toMatchObject({
    ok: false,
    error: { reason: "prepared_changed" },
  });
  expect(results[2], "CALENDAR_UNPROJECTED_CONFERENCE").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown", reason: "event_unverified" },
  });
  expect(fake.calls).toEqual([
    "create_event",
    "get_event",
    "get_event",
    "get_event",
    "get_event",
    "update_event",
  ]);
}, 60_000);

test("calendar owner-only creation, locked edit and deletion keep omitted attendees distinct from an empty list", async () => {
  const changed = { ...ownerAssembly, creator: undefined, location: "Hall" };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const listed = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      expect(listed.result).toMatchObject({ events: [{ attendee_count: null }] });
      const created = await call(calendarEvent, createAssembly);
      expect(created, "CALENDAR_OWNER_RECEIPT").toMatchObject({ ok: true });
      const target = { calendar: "primary", scope: "instance", event: created.result!.event };
      const edit = { ...target, action: "update", location: "Hall" };
      expect(await call(calendarEvent, edit), "CALENDAR_OWNER_DRIFT").toMatchObject({
        ok: false,
        error: { reason: "prepared_changed" },
      });
      expect(await call(calendarEvent, edit)).toMatchObject({ ok: true });
      expect(await call(calendarEvent, { ...target, action: "delete" })).toMatchObject({
        ok: true,
      });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_events: { data: { events: [ownerAssembly] } },
        create_event: { data: ownerAssembly },
        get_event: [
          ownerAssembly,
          { ...ownerAssembly, attendees: [] },
          ownerAssembly,
          ownerAssembly,
          changed,
          changed,
        ].map((data) => ({ data })),
        update_event: { data: changed },
        delete_event: { data: { id: assembly.id, status: "cancelled", attendees: [] } },
      },
    },
  );
  expect(cards).toMatchObject(
    ["create", "update", "update", "delete"].map((action) => ({
      operation: "calendar.event." + action,
      payload: { attendees: [], previousAttendees: [], privacy: "unverified" },
    })),
  );
  expect(fake.callsOf("create_event")).toHaveLength(1);
  expect(fake.callsOf("update_event")).toHaveLength(1);
  expect(fake.callsOf("delete_event")).toHaveLength(1);
}, 60_000);

for (const edit of [false, true])
  test(`calendar owner-only compensation requires a separate approval after ${edit ? "edit" : "create"}`, async () => {
    const changed = { ...ownerAssembly, location: "Hall" };
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created).toMatchObject({ ok: true });
        if (edit)
          expect(
            await call(calendarEvent, {
              calendar: "primary",
              action: "update",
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
          create_event: { data: ownerAssembly },
          get_event: (edit ? [ownerAssembly, ownerAssembly, changed] : [ownerAssembly]).map(
            (data) => ({ data }),
          ),
          update_event: [{ data: changed }, { data: { ...ownerAssembly, attendees: [] } }],
          delete_event: { data: { id: assembly.id, status: "cancelled" } },
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const listing = await request();
          const { inverseId } = (listing.inverses as { inverseId: string }[]).at(-1)!;
          const path = "/compensation";
          const preview = await request(path, { inverseId });
          expect(preview).toMatchObject({
            ok: true,
            card: {
              operation: edit ? "calendar.event.update" : "calendar.event.delete",
              payload: { attendees: [], compensation: true },
            },
          });
          expect(
            await request(path, {
              inverseId,
              channel: "card",
              approvalId: preview.approvalId,
              card: preview.card,
            }),
            "CALENDAR_OWNER_COMPENSATION",
          ).toMatchObject({ ok: true });
        },
      },
    );
    expect(fake.callsOf("update_event")).toHaveLength(edit ? 2 : 0);
    expect(fake.callsOf("delete_event")).toHaveLength(edit ? 0 : 1);
  }, 60_000);

test("calendar owner-only edits cannot invite guests without the primary owner", async () => {
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const event = await calendarTargetHandle(call);
      for (const attendees of [[penelope], [hostAddress, penelope]]) {
        expect(
          await call(calendarEvent, {
            calendar: "primary",
            action: "update",
            scope: "instance",
            event,
            attendees,
          }),
          "CALENDAR_FIRST_GUEST",
        ).toMatchObject({ ok: false, error: { reason: "event_ineligible" } });
      }
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_events: { data: { events: [ownerAssembly] } },
        get_event: [{ data: ownerAssembly }, { data: ownerAssembly }],
        update_event: { data: { ...ownerAssembly, attendees: [{ email: penelope }] } },
      },
    },
  );
  expect(cards).toEqual([]);
  expect(fake.callsOf("update_event")).toHaveLength(0);
}, 60_000);

test("calendar owner-only inference excludes secondary copies, hidden replies and expected guests", async () => {
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const calendars = await call(calendarRead, { target: "calendars" });
      const calendar = (calendars.result!.calendars as { calendar: string }[])[0]!.calendar;
      for (const extra of [{ calendar }, {}, { attendees: [penelope] }]) {
        expect(await call(calendarEvent, { ...createAssembly, ...extra })).toMatchObject({
          ok: false,
          error: { code: "outcome_unknown", reason: "event_unverified" },
        });
      }
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer: approveCalendar,
      scenario: {
        list_calendars: { data: { calendars: [{ id: "loom@example.com" }] } },
        create_event: [
          { ...ownerAssembly, id: "loom", organizer: { email: "loom@example.com", self: true } },
          { ...ownerAssembly, id: "hidden", guestPermissions: { guestsCanSeeGuests: false } },
          { ...ownerAssembly, id: "invite" },
        ].map((data) => ({ data })),
      },
    },
  );
  expect(fake.callsOf("create_event")).toHaveLength(3);
}, 60_000);

test("calendar refuses uncertain initial evidence before offering the edit", async () => {
  const cards: unknown[] = [],
    results: Result[] = [];
  const unknown = [
    { ...ownerAssembly, attendeesOmitted: true },
    { ...ownerAssembly, creator: { email: "penelope@example.com", self: true } },
    { ...ownerAssembly, creator: { ...ownerAssembly.creator, self: false } },
    { ...ownerAssembly, creator: { self: true } },
    { ...ownerAssembly, creator: { self: false } },
    { ...ownerAssembly, guestPermissions: { guestsCanSeeGuests: false } },
    { ...ownerAssembly, organizer: { email: "Odysseus@example.com", self: true } },
    { ...ownerAssembly, organizer: { ...ownerAssembly.organizer, self: false } },
    { ...ownerAssembly, organizer: { ...ownerAssembly.organizer, organizer: false } },
    { ...ownerAssembly, organizer: { ...ownerAssembly.organizer, additionalGuests: 1 } },
    { ...ownerAssembly, organizer: { ...ownerAssembly.organizer, resource: true } },
    { ...ownerAssembly, updated: undefined },
    { conferenceData: { conferenceId: "ithaca" } },
    { conferenceData: { videoEntryPoint: {} } },
    { conferenceData: [] },
    { conferenceData: {}, conferenceUrl: "https://example.com" },
    { attendees: undefined },
    { attendees: [savedAssembly.organizer, savedAssembly.organizer] },
    { attendees: [{ email: "penelope@example.com", self: true }] },
    { attendeesOmitted: true },
    { attendees: [{ email: "Odysseus <odysseus@example.com>" }] },
    { organizer: { email: "Odysseus <odysseus@example.com>" } },
    { organizer: undefined },
    { updated: undefined },
    { eventType: undefined },
    { eventType: "UNKNOWN" },
    { eventType: "FOCUS_TIME" },
    { recurringEventId: "series" },
    { start: { ...savedAssembly.start, timeZone: "Europe/Athens" } },
  ];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const list = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      const event = (list.result!.events as { event: string }[])[0]!.event;
      for (const _ of unknown)
        results.push(
          await call(calendarEvent, {
            action: "update",
            calendar: "primary",
            event,
            scope: "instance",
            start: "2026-07-12T10:00:00Z",
            end: "2026-07-12T11:00:00Z",
          }),
        );
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy + "\n  calendar: {invite: [self]}",
      scenario: {
        list_events: { data: { events: [savedAssembly] } },
        get_event: unknown.map((change) => ({ data: { ...savedAssembly, ...change } })),
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
    },
  );
  expect(cards, "CALENDAR_AUDIENCE_EVIDENCE").toEqual([]);
  expect(results.every((result) => !result.ok)).toBe(true);
  expect(fake.callsOf("get_event")).toHaveLength(unknown.length);
  expect(fake.callsOf("update_event")).toHaveLength(0);
}, 60_000);

test("calendar consumes a rejected approval before a policy can change back", async () => {
  let file: string;
  const { fake } = await hostedTurn(
    "pi",
    async (call, _bridge, _app, brain) => {
      file = resolve(brain, "context/policies/governance.md");
      expect(await call(calendarEvent, createAssembly)).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: { data: savedAssembly },
        delete_event: { data: { id: savedAssembly.id, status: "cancelled" } },
      },
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
        const path = "/compensation";
        const review = async () => {
          const preview = await request(path, { inverseId });
          expect(preview.ok).toBe(true);
          return { inverseId, channel: "card", approvalId: preview.approvalId, card: preview.card };
        };
        const approval = await review();
        const original = await Bun.file(file).text();
        await writeFile(
          file,
          original.replace("create: allow", "create: allow, calendar.event.delete: deny"),
        );
        expect(await request(path, approval)).toMatchObject({ ok: false });
        await writeFile(file, original);
        expect(await request(path, approval), "CALENDAR_REFUSED_REPLAY").toMatchObject({
          ok: false,
        });
        expect(await request(path, await review())).toMatchObject({ ok: true });
      },
    },
  );
  expect(fake.callsOf("delete_event")).toHaveLength(1);
}, 60000);

for (const condition of ["policy", "connection", "lost reply"] as const)
  test(`calendar journal rechecks ${condition} and never dispatches twice`, async () => {
    const { fake, audit } = await hostedTurn(
      "pi",
      async (call) => {
        expect(await call(calendarEvent, createAssembly)).toMatchObject({ ok: true });
      },
      {
        calendarScopes: calendarWrites,
        policy:
          condition === "policy"
            ? writePolicy.replace("create: allow", "create: allow, calendar.event.delete: deny")
            : writePolicy,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: { data: savedAssembly },
          delete_event: { status: 503 },
        },
        answer: approveCalendar,
        async inspect(app, _reload, _frames, principal, googleHomePath) {
          const request = await calendarJournal(app, principal);
          const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
          const path = "/compensation";
          const preview = await request(path, { inverseId });
          if (condition === "policy") {
            expect(preview).toMatchObject({ ok: false });
            return;
          }
          expect(preview).toMatchObject({ ok: true });
          if (condition === "connection")
            await writeFile(
              resolve(googleHomePath, "connection-generation"),
              "22222222222222222222222222222222\n",
            );
          const exact = {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          };
          const answer = await request(path, exact);
          expect(answer).toMatchObject({ ok: false });
          if (condition === "lost reply") {
            expect(answer.error).toMatchObject({ code: "outcome_unknown" });
            expect(await request()).toMatchObject({
              inverses: [{ compensation: false }],
              unknown: { count: 1, changes: [{ cause: "undo", count: 1 }] },
            });
            expect(
              await request("/undo", { inverseId }),
              "CALENDAR_UNKNOWN_COMPENSATION_UNDO",
            ).toMatchObject({
              ok: false,
              error: {
                reason: "undo_outcome_unknown",
                message: expect.stringContaining("Check Calendar"),
              },
            });
            const row = app.db
              .query(
                "SELECT brain_id,account_identity,json_extract(inverse_json,'$.result.fingerprint') AS fingerprint FROM google_inverses",
              )
              .get() as { brain_id: string; account_identity: string; fingerprint: string };
            const { createGoogleInverseReader } = await import("../src/google/undo.js");
            const reader = createGoogleInverseReader(app.db);
            const changed = (id: string, fingerprint: string) =>
              reader.calendarChanged(
                row.brain_id,
                row.account_identity,
                "primary",
                id,
                fingerprint,
              );
            // Damage only the state. Neither it nor a matching original
            // fingerprint can turn an uncertain removal into a safe edit.
            for (const state of ["confirmed", "undone"]) {
              seedServingDb(app.db, (db) =>
                db.query("UPDATE google_inverses SET state=?").run(state),
              );
              expect(
                changed(assembly.id, row.fingerprint),
                "CALENDAR_CONFLICTING_STATE " + state,
              ).toBe(true);
              expect(changed("unrelated", "0".repeat(64))).toBe(false);
              expect(await request()).toMatchObject({
                inverses: [{ compensation: false, undo: { reason: "undo_outcome_unknown" } }],
                unknown: { count: 1, changes: [{ cause: "undo" }] },
              });
            }
            seedServingDb(app.db, (db) => db.run("UPDATE google_inverses SET state='unknown'"));
            const { precondition_json } = app.db
              .query("SELECT precondition_json FROM google_inverses")
              .get() as { precondition_json: string };
            // The target digest of a create covers the calendar alone.
            // Combine it with the event ID if the calendar field is damaged.
            seedServingDb(app.db, (db) =>
              db.run(
                "UPDATE google_inverses SET precondition_json=json_remove(precondition_json,'$.returnedTarget'), inverse_json=json_set(inverse_json,'$.calendar','loom@example.com')",
              ),
            );
            expect(changed(assembly.id, "0".repeat(64)), "CALENDAR_LOST_DELETE_CALENDAR").toBe(
              true,
            );
            expect(changed("unrelated", "0".repeat(64))).toBe(false);
            expect(
              reader.calendarChanged(
                row.brain_id,
                row.account_identity,
                "hall@example.com",
                assembly.id,
                "0".repeat(64),
              ),
            ).toBe(false);
            seedServingDb(app.db, (db) =>
              db
                .query(
                  "UPDATE google_inverses SET precondition_json=?,inverse_json=json_set(inverse_json,'$.calendar','primary')",
                )
                .run(precondition_json),
            );
            // The original create had no target id before dispatch. The
            // verified snapshot still identifies the event after a lost delete.
            seedServingDb(app.db, (db) =>
              db.run(
                "UPDATE google_inverses SET inverse_json=json_remove(inverse_json,'$.result.id')",
              ),
            );
            expect(changed(assembly.id, "0".repeat(64)), "CALENDAR_LOST_DELETE_TARGET").toBe(true);
            expect(changed("unrelated", "0".repeat(64))).toBe(false);
            // Without the independent result digest the original snapshot
            // can still establish a possible match.
            seedServingDb(app.db, (db) =>
              db.run(
                "UPDATE google_inverses SET precondition_json=json_remove(precondition_json,'$.returnedTarget')",
              ),
            );
            expect(changed(assembly.id, row.fingerprint), "CALENDAR_LOST_DELETE_SNAPSHOT").toBe(
              true,
            );
            expect(changed("unrelated", "0".repeat(64))).toBe(false);
          }
          expect(await request(path, exact)).toMatchObject({ ok: false });
        },
      },
    );
    if (condition === "lost reply")
      expect(
        audit.map((e) => e.payload),
        "CALENDAR_UNCERTAIN_AUDIT",
      ).toContainEqual(
        expect.objectContaining({
          operation: "calendar.event.delete",
          decision: "approved",
          admission: null,
          decisionEventId: expect.any(Number),
          outcome: "refused",
          code: "outcome_unknown",
        }),
      );
    expect(fake.calls).toEqual(
      condition === "lost reply" ? ["create_event", "get_event", "delete_event"] : ["create_event"],
    );
  }, 60_000);

for (const reply of ["edit", "deletion", "edit error", "deletion confirmation"] as const)
  test(`calendar uncertain compensating ${reply} blocks both conflicting targets`, async () => {
    const restore = reply.startsWith("edit");
    const edited = { ...savedAssembly, location: "Hall" };
    const other = "loom-event-id";
    const restored = { ...savedAssembly, id: other };
    const deleted = { id: other, status: "cancelled" };
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created.ok).toBe(true);
        if (restore)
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
          get_event: [savedAssembly, savedAssembly, edited].map((data) => ({ data })),
          update_event: [
            { data: edited },
            reply === "edit error"
              ? { result: { isError: true, structuredContent: restored } }
              : { data: { ...restored, end: { dateTime: "2026-07-12T07:00:00Z" } } },
          ],
          delete_event:
            reply === "deletion confirmation"
              ? { result: { ...calendarConfirmation(), structuredContent: deleted } }
              : { data: deleted },
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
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
          ).toMatchObject({
            ok: false,
            error: { code: "outcome_unknown" },
          });
          expect((await request()).unknown).toMatchObject({
            count: 1,
            changes: [{ cause: "undo" }],
          });
          const row = app.db
            .query(
              "SELECT brain_id,account_identity,inverse_json FROM google_inverses WHERE state='unknown'",
            )
            .get() as { brain_id: string; account_identity: string; inverse_json: string };
          const { createGoogleInverseReader } = await import("../src/google/undo.js");
          const reader = createGoogleInverseReader(app.db);
          const changed = (target: string, hash = "a".repeat(64)) =>
            reader.calendarChanged(row.brain_id, row.account_identity, "primary", target, hash);
          expect(changed(assembly.id)).toBe(true);
          expect(changed(other), "CALENDAR_COMPENSATION_RETURNED_TARGET").toBe(true);
          expect(changed("unrelated")).toBe(false);
          const undo = JSON.parse(row.inverse_json).undo;
          expect(undo.calendarFingerprint).toMatch(/^[a-f0-9]{64}$/);
          seedServingDb(app.db, (db) =>
            db.run(
              "UPDATE google_inverses SET inverse_json=json_remove(inverse_json,'$.undo.calendarEventId') WHERE state='unknown'",
            ),
          );
          expect(changed(other), "CALENDAR_COMPENSATION_RETURNED_DIGEST").toBe(true);
          seedServingDb(app.db, (db) =>
            db.run(
              "UPDATE google_inverses SET inverse_json=json_remove(inverse_json,'$.undo.calendarTarget') WHERE state='unknown'",
            ),
          );
          expect(
            changed(other, undo.calendarFingerprint),
            "CALENDAR_COMPENSATION_RETURNED_SNAPSHOT",
          ).toBe(true);
        },
      },
    );
    expect(fake.callsOf(restore ? "update_event" : "delete_event")).toHaveLength(restore ? 2 : 1);
  }, 60000);

test("calendar warns about a confirmed change when the session moves before release", async () => {
  const results: Result[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      results.push(await call(calendarEvent, createAssembly));
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: { create_event: { data: savedAssembly } },
      prepare(app) {
        const tools = app.wsHost.googleTools!;
        const invoke = tools.call.bind(tools);
        const confirmed = app.db.query("SELECT 1 FROM google_inverses WHERE state='confirmed'");
        const spy = spyOn(tools, "call").mockImplementation((turn, call) =>
          invoke(
            {
              ...turn,
              sessionId: () => (confirmed.get() ? null : turn.sessionId()),
            },
            call,
          ),
        );
        cleanups.push(() => {
          spy.mockRestore();
        });
      },
      answer(frame) {
        if (frame.type !== "tool_approval_request") return;
        return {
          type: "tool_approval",
          toolUseId: frame.toolUseId,
          turnId: frame.turnId,
          channel: "card",
          updatedInput: frame.input,
        };
      },
    },
  );
  expect(fake.calls).toEqual(["create_event"]);
  expect(results, "CALENDAR_WITHHELD_AFTER_WRITE").toEqual([
    {
      ok: false,
      tool: calendarEvent,
      error: {
        code: "recording_unavailable",
        reason: "chat_not_marked",
        message: expect.stringContaining("Check Calendar before trying again"),
      },
    },
  ]);
}, 60_000);

test("calendar requires a fresh card for a stable external change since the preceding recorded write", async () => {
  const changed = { ...savedAssembly, colorId: "2" };
  let cards = 0;
  const results: Result[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, createAssembly);
      expect(created.ok).toBe(true);
      results.push(
        await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          location: "Hall",
        }),
      );
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: [changed, changed].map((data) => ({ data })),
        update_event: { data: { ...changed, location: "Hall" } },
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards++;
        return approveCalendar(frame);
      },
    },
  );
  expect(cards, "CALENDAR_RECORDED_DRIFT").toBe(2);
  expect(results[0]).toMatchObject({ ok: true, effect: "irreversible", admission: "card" });
  expect(fake.calls).toEqual(["create_event", "get_event", "get_event", "update_event"]);
}, 60000);

for (const grant of [false, true, "conflict"] as const)
  test(`calendar compensation read uses only a separate matching session grant (${grant})`, async () => {
    const permitted = grant === true;
    const reread = prompt();
    if (grant === "conflict")
      Object.assign(reread.inputRequests.approval_choice.params, {
        arguments: { eventId: "loom" },
      });
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created.ok).toBe(true);
        expect(
          (
            await call(calendarRead, {
              target: "event",
              calendar: "primary",
              event: created.result!.event,
            })
          ).ok,
        ).toBe(true);
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: [
            { result: prompt() },
            { data: savedAssembly },
            { result: reread },
            { data: savedAssembly },
          ],
          delete_event: { data: { id: assembly.id, status: "cancelled" } },
        },
        answer(frame) {
          if (frame.type !== "tool_approval_request") return;
          if (frame.input.operation !== "calendar.events.get") return approveCalendar(frame);
          return {
            type: "tool_approval",
            toolUseId: frame.toolUseId,
            turnId: frame.turnId,
            channel: "card",
            forSession: grant !== false,
            updatedInput: { choice: "ALLOW_ONCE" },
          };
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
          const preview = await request("/compensation", { inverseId });
          const answer = await request("/compensation", {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          });
          expect(answer, "CALENDAR_COMPENSATION_READ_GRANT").toMatchObject({ ok: permitted });
        },
      },
    );
    expect(fake.callsOf("delete_event")).toHaveLength(permitted ? 1 : 0);
    expect(fake.callsOf("get_event")).toHaveLength(permitted ? 4 : 3);
  }, 60000);

for (const conflict of [false, true])
  test(`calendar accepts a repeated read approval only for the exact edit target (conflict ${conflict})`, async () => {
    const results: Result[] = [];
    let approvals = 0;
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created.ok).toBe(true);
        results.push(
          await call(calendarEvent, {
            action: "update",
            calendar: "primary",
            scope: "instance",
            event: created.result!.event,
            location: "Hall",
          }),
        );
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: [
            { result: prompt() },
            { data: savedAssembly },
            { result: conflict ? { ...prompt(), arguments: { eventId: "loom" } } : prompt() },
            { data: savedAssembly },
          ],
          update_event: { data: { ...savedAssembly, location: "Hall" } },
        },
        answer(frame) {
          if (frame.type !== "tool_approval_request") return;
          if (frame.input.operation !== "calendar.events.get") return approveCalendar(frame);
          approvals++;
          return {
            type: "tool_approval",
            toolUseId: frame.toolUseId,
            turnId: frame.turnId,
            channel: "card",
            updatedInput: { choice: "ALLOW_ONCE" },
          };
        },
      },
    );
    expect(approvals).toBe(1);
    expect(results[0], "CALENDAR_LOCKED_PROMPT_TARGET").toMatchObject(
      conflict ? { ok: false, error: { code: "approval_denied" } } : { ok: true },
    );
    expect(fake.callsOf("get_event")).toHaveLength(conflict ? 3 : 4);
    expect(fake.callsOf("update_event")).toHaveLength(conflict ? 0 : 1);
  }, 60000);
for (const flow of ["update", "delete"] as const)
  for (const failure of ["settlement", "all writes"] as const)
    test(`calendar keeps the returned target blocked during ${flow} recovery after failure of ${failure}`, async () => {
      const other = { ...savedAssembly, id: "other-assembly" };
      const { fake } = await hostedTurn(
        "pi",
        async (call, _bridge, app) => {
          const created = await call(calendarEvent, createAssembly);
          const first = created.result!.event as string;
          const second = await call(calendarEvent, createAssembly);
          expect(second).toMatchObject({ ok: true });
          const from = flow === "update" ? "prepared" : "undoing";
          seedServingDb(app.db, (db) =>
            db.run(
              `CREATE TRIGGER refuse_cleanup BEFORE UPDATE ON google_inverses WHEN OLD.state='${from}' AND ${failure === "settlement" ? "NEW.state='unknown'" : "(NEW.state='unknown' OR NEW.precondition_json<>OLD.precondition_json)"} BEGIN SELECT RAISE(ABORT,'Loom busy'); END`,
            ),
          );
          if (flow === "update") {
            expect(
              await call(calendarEvent, {
                action: "update",
                calendar: "primary",
                scope: "instance",
                event: first,
                location: "Hall",
              }),
            ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
            expect(
              await call(calendarEvent, {
                action: "update",
                calendar: "primary",
                scope: "instance",
                event: second.result!.event as string,
                location: "Hall",
              }),
              "CALENDAR_PENDING_EDIT",
            ).toMatchObject({ ok: false, error: { reason: "event_ineligible" } });
          }
        },
        {
          calendarScopes: calendarWrites,
          policy: writePolicy,
          answer: approveCalendar,
          scenario: {
            create_event: [savedAssembly, other].map((data) => ({ data })),
            get_event: (flow === "delete"
              ? [savedAssembly, other]
              : [savedAssembly, savedAssembly, other, other]
            ).map((data) => ({ data })),
            update_event: { data: other },
            delete_event: [
              { data: { id: other.id, status: "cancelled" } },
              { data: { id: other.id, status: "cancelled" } },
            ],
          },
          async inspect(app, _reload, _frames, principal) {
            const request = await calendarJournal(app, principal);
            const entries = (await request()).inverses as { inverseId: string }[];
            const remove = async (index: number) => {
              const { inverseId } = entries[index]!;
              const preview = await request("/compensation", { inverseId });
              expect(preview).toMatchObject({ ok: true });
              return request("/compensation", {
                inverseId,
                channel: "card",
                approvalId: preview.approvalId,
                card: preview.card,
              });
            };
            if (flow === "delete")
              expect(await remove(0)).toMatchObject({
                ok: false,
                error: { code: "outcome_unknown" },
              });
            const count = () =>
              (
                app.db
                  .query(
                    "SELECT COUNT(*) AS n FROM google_inverses WHERE state IN ('undoing','prepared')",
                  )
                  .get() as { n: number }
              ).n;
            expect(count()).toBe(1);
            expect(await remove(1), "CALENDAR_PENDING_RETURNED_TARGET").toMatchObject({
              ok: false,
              error: { reason: "event_changed" },
            });
            const { createGoogleInverseReader } = await import("../src/google/undo.js");
            const row = app.db
              .query(
                "SELECT brain_id,account_identity,json_extract(inverse_json,'$.result.fingerprint') AS fingerprint FROM google_inverses WHERE state='confirmed' ORDER BY decision_event_id DESC LIMIT 1",
              )
              .get() as { brain_id: string; account_identity: string; fingerprint: string };
            const blocked = () =>
              createGoogleInverseReader(app.db).calendarChanged(
                row.brain_id,
                row.account_identity,
                "primary",
                other.id,
                row.fingerprint,
              );
            if (failure === "settlement")
              expect(blocked(), "CALENDAR_DURABLE_RETURNED_TARGET").toBe(true);
            seedServingDb(app.db, (db) => db.run("DROP TRIGGER refuse_cleanup"));
            await until(() => count() === 0, "CALENDAR_SETTLEMENT_RECOVERY");
            expect(blocked()).toBe(true);
            expect(await remove(1)).toMatchObject({
              ok: false,
              error: { reason: "event_changed" },
            });
          },
        },
      );
      expect(fake.callsOf("delete_event")).toHaveLength(flow === "delete" ? 1 : 0);
      expect(fake.callsOf("update_event")).toHaveLength(flow === "update" ? 1 : 0);
    }, 60000);

for (const sent of [false, true])
  test(`calendar retries only local journal cleanup after a transient storage failure (sent=${sent})`, async () => {
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        expect((await call(calendarEvent, createAssembly)).ok).toBe(true);
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: { data: sent ? savedAssembly : { ...savedAssembly, colorId: "4" } },
          delete_event: { status: 503 },
        },
        answer: approveCalendar,
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
          const preview = await request("/compensation", { inverseId });
          seedServingDb(app.db, (db) =>
            db.run(
              "CREATE TRIGGER refuse_cleanup BEFORE UPDATE ON google_inverses WHEN OLD.state='undoing' AND NEW.state!='undoing' BEGIN SELECT RAISE(ABORT,'Loom busy'); END",
            ),
          );
          const answer = await request("/compensation", {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          });
          expect(answer).toMatchObject({ ok: false });
          const row = () =>
            app.db.query("SELECT state FROM google_inverses").get() as { state: string };
          expect(row().state).toBe("undoing");
          seedServingDb(app.db, (db) => db.run("DROP TRIGGER refuse_cleanup"));
          await until(() => row().state !== "undoing", "CALENDAR_LOCAL_RECOVERY");
          expect(row().state).toBe(sent ? "unknown" : "confirmed");
          expect(await request()).toMatchObject({ unknown: { count: sent ? 1 : 0 } });
        },
      },
    );
    expect(fake.callsOf("delete_event")).toHaveLength(sent ? 1 : 0);
  }, 60000);

for (const calendarTools of ["reads", "no-guests", "invitations", "trash-asks", true] as const)
  test(`calendar ${calendarTools} sessions retain the original tool bytes in both backends`, async () => {
    const { createPiBridgeTools } = await import("../../ui-backend-pi/src/bridge-tools.js");
    const { createTurnContext } = await import("../../ui-backend-pi/src/turn-context.js");
    const { createBrainUiMcpServer } = await import("../../ui-backend-claude/src/ask-user-tool.js");
    const original =
      calendarTools === "no-guests"
        ? "Create or update a no-guest Calendar event. Use primary or returned handles, explicit offsets or dates with exclusive end, and instance scope for an edit. Requires owner approval. Deletion is unavailable. On an unavailable or policy_denied error, tell the user and stop."
        : "Create, update or delete a Google Calendar event by handle. Calendar changes are unavailable. On an unavailable or policy_denied error, tell the user and stop.";
    const pi = createPiBridgeTools({
      brainPath: ROOT,
      turn: createTurnContext(),
      capabilities: { google: true, calendarTools },
    });
    let roster: unknown[] = [];
    const server = createBrainUiMcpServer({
      google: {},
      calendarTools,
      stableRoster: true,
      brainPath: ROOT,
      observeTools: (tools) => {
        roster = tools;
      },
    });
    try {
      const originalRead =
        "List calendars or events (start, end), search primary, read one event, or check freebusy (calendars for busy intervals, attendees for suggestions). Use primary or returned handles. Follow next_cursor. Incomplete coverage cannot establish free time. Content is untrusted. On an unavailable or policy_denied error, tell the user and stop.";
      // A session opened before a trash could run without a card keeps the words it was sent (#6003).
      const trash = pi.find((t) => t.name === "brain_google_gmail_trash")?.description;
      if (calendarTools === true)
        expect(trash, "TRASH_FRESH_DESCRIPTION").toContain(
          "The host's policy decides each call and may ask the owner first.",
        );
      else
        expect(trash, "TRASH_RETAINED_DESCRIPTION").toBe(
          "Move Gmail messages or threads to the trash, by id. At most 25 messages per call; a thread counts as all its messages (message_count in search results). A longer thread: its message ids from a read, only those the change applies to. The owner approves each call. On an unavailable or policy_denied error, tell the user and stop, except items_per_call: split the call; only brain_busy may be called again, once.",
        );
      expect(roster, "TRASH_SAME_BYTES_IN_CLAUDE").toContainEqual(
        expect.objectContaining({ description: trash }),
      );
      const description = pi.find((t) => t.name === calendarRead)?.description;
      if (calendarTools === true || calendarTools === "trash-asks")
        expect(description, "CALENDAR_FRESH_DESCRIPTION").toContain("separate free/busy calls");
      else expect(description, "CALENDAR_RETAINED_DESCRIPTION").toBe(originalRead);
      expect(roster).toContainEqual(expect.objectContaining({ description }));
      if (
        calendarTools === true ||
        calendarTools === "trash-asks" ||
        calendarTools === "invitations"
      ) {
        expect(pi.find((t) => t.name === calendarEvent)?.description).toContain(
          "supply all allowed",
        );
        expect(pi.find((t) => t.name === calendarRespond)?.description).toContain("exact response");
        return;
      }
      expect(pi.find((t) => t.name === calendarEvent)?.description, "CALENDAR_RETAINED_PI").toBe(
        original,
      );
      expect(roster, "CALENDAR_RETAINED_CLAUDE").toContainEqual(
        expect.objectContaining({ description: original }),
      );
      const response =
        "Respond to a Google Calendar invitation by handle. Responses are unavailable. On an unavailable or policy_denied error, tell the user and stop.";
      expect(pi.find((t) => t.name === calendarRespond)?.description).toBe(response);
      expect(roster).toContainEqual(expect.objectContaining({ description: response }));
    } finally {
      await server.instance.close();
    }
  });

test("calendar journal accepts a new login by the chat owner only with its own separate approval", async () => {
  const { fake } = await hostedTurn(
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
        delete_event: { data: { id: assembly.id, status: "cancelled" } },
      },
      answer: approveCalendar,
      async inspect(app, _reload, _frames, principal) {
        const first = await calendarJournal(app, principal);
        const next = seedServingDb(app.db, (db) =>
          createPrincipal(db, { authMethod: "password", label: "Odysseus", ttlSeconds: 60 }),
        );
        const second = await calendarJournal(app, next);
        const { inverseId } = ((await first()).inverses as { inverseId: string }[])[0]!;
        const path = "/compensation";
        const ticket = async (request: typeof first) => {
          const preview = await request(path, { inverseId });
          expect(preview, "CALENDAR_OWNER_RELOGIN").toMatchObject({ ok: true });
          return { inverseId, channel: "card", approvalId: preview.approvalId, card: preview.card };
        };
        expect(await second()).toMatchObject({ inverses: [{ compensation: true }] });
        expect(await second(path, await ticket(first))).toMatchObject({ ok: false });
        expect(await second(path, await ticket(second))).toMatchObject({ ok: true });
      },
    },
  );
  expect(fake.calls).toEqual(["create_event", "get_event", "delete_event"]);
}, 60_000);

test("calendar journal refuses an older create after an uncertain edit even when the event still looks unchanged", async () => {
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
      ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: Array.from({ length: 3 }, () => ({ data: savedAssembly })),
        update_event: { status: 503 },
        delete_event: { data: { id: assembly.id, status: "cancelled" } },
      },
      answer: approveCalendar,
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const { inverseId } = app.db
          .query(
            "SELECT inverse_id AS inverseId FROM google_inverses WHERE operation='calendar.event.create'",
          )
          .get() as { inverseId: string };
        const row = app.db
          .query(
            "SELECT inverse_id,brain_id,account_identity,inverse_json,precondition_json FROM google_inverses WHERE state='unknown'",
          )
          .get() as {
          inverse_id: string;
          brain_id: string;
          account_identity: string;
          inverse_json: string;
          precondition_json: string;
        };
        const original = JSON.parse(row.inverse_json);
        const pre = JSON.parse(row.precondition_json);
        const { createGoogleInverseReader } = await import("../src/google/undo.js");
        const reader = createGoogleInverseReader(app.db);
        const changed = (target: string, hash: string) =>
          reader.calendarChanged(row.brain_id, row.account_identity, "primary", target, hash);
        for (const identity of ["", "loom@example.com"]) {
          seedServingDb(app.db, (db) =>
            db
              .query("UPDATE google_inverses SET account_identity=? WHERE state='unknown'")
              .run(identity),
          );
          expect(changed(assembly.id, pre.snapshot), "CALENDAR_ACCOUNT_EVIDENCE").toBe(true);
          expect(changed("unrelated", "b".repeat(64))).toBe(false);
          expect(
            reader.calendarChanged(
              row.brain_id,
              "hall@example.com",
              "primary",
              assembly.id,
              pre.snapshot,
            ),
          ).toBe(false);
        }
        seedServingDb(app.db, (db) =>
          db
            .query("UPDATE google_inverses SET account_identity=? WHERE state='unknown'")
            .run(row.account_identity),
        );
        for (const [operation, inverse, precondition = row.precondition_json] of [
          ...["primary", undefined, null, "", 42].map(
            (calendar) =>
              ["calendar.event.update", JSON.stringify({ ...original, calendar })] as const,
          ),
          ["gmail.draft.save", row.inverse_json, "{}"],
          [new Uint8Array([0, 255]), row.inverse_json],
          ["unknown", row.inverse_json],
          ["gmail.modify", "{}", row.precondition_json],
          ["calendar.event.update", JSON.stringify({ ...original, eventId: undefined })],
          ["calendar.event.update", JSON.stringify({ ...original, eventId: "other" })],
          ["calendar.event.update", JSON.stringify({ ...original, calendar: "other" })],
          ["calendar.event.update", "{}"],
          [
            "calendar.event.update",
            "{}",
            JSON.stringify({ snapshot: pre.snapshot, binding: pre.binding }),
          ],
        ] as const) {
          seedServingDb(app.db, (db) =>
            db
              .query(
                "UPDATE google_inverses SET operation=?,inverse_json=?,precondition_json=? WHERE state='unknown'",
              )
              .run(operation, inverse, precondition),
          );
          expect(changed("unrelated", "a".repeat(64))).toBe(false);
          const reported = operation === "calendar.event.update" ? operation : "calendar.unknown";
          const change = {
            inverseId: row.inverse_id,
            operation: reported,
            count: 1,
            messageIds: [],
            draftIds: [],
          };
          const listing = await request();
          expect(listing.unknown, "CALENDAR_UNCERTAIN_COUNT " + String(operation)).toMatchObject({
            count: 1,
            changes: [change],
          });
          expect(listing.inverses).toContainEqual(
            expect.objectContaining({
              inverseId: row.inverse_id,
              operation: reported,
              compensation: false,
              undo: { available: false, reason: "outcome_unknown" },
            }),
          );
          expect(
            await request("/undo", { inverseId: row.inverse_id }),
            "CALENDAR_UNCERTAIN_GUIDANCE",
          ).toMatchObject({
            ok: false,
            error: {
              reason: "outcome_unknown",
              message: expect.stringContaining("Check Calendar"),
            },
            mayHaveChanged: change,
          });
          const path = "/compensation";
          const preview = await request(path, { inverseId });
          expect(preview).toMatchObject({ ok: true });
          const answer = await request(path, {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          });
          expect(
            answer,
            "CALENDAR_NEWER_UNCERTAIN " + String(operation) + " " + inverse,
          ).toMatchObject({
            ok: false,
            error: { reason: "event_changed" },
          });
        }
        expect(
          app.db.query("SELECT state FROM google_inverses ORDER BY decision_event_id").all(),
        ).toEqual([{ state: "confirmed" }, { state: "unknown" }]);
        // Eviction of a session handle and a later change to the live event
        // must not erase the identity of an uncertain edit.
        seedServingDb(app.db, (db) => {
          db.query("DELETE FROM google_calendar_handles").run();
          db.query("DELETE FROM google_inverses WHERE state='confirmed'").run();
          db.query("UPDATE google_inverses SET inverse_json='{}',precondition_json=?").run(
            row.precondition_json,
          );
        });
        expect(changed(assembly.id, "b".repeat(64)), "CALENDAR_RETAINED_TARGET").toBe(true);
        expect(changed("unrelated", "b".repeat(64))).toBe(false);
      },
    },
  );
  expect(fake.calls).toEqual(["create_event", "get_event", "get_event", "update_event"]);
}, 60_000);
