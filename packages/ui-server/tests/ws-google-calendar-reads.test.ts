/**
 * Host Calendar read, scope, visibility, local-part preservation, initial
 * event write, and confirmation wiring over WebSocket (#4207).
 */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { expect, test } from "bun:test";
import { until } from "../../../tests/helpers/until";
import { prompt } from "../../common/tests/support/google-mcp.js";
import type { createApp } from "../src/app.js";
import { queryGovernanceEvents, recordGovernanceEvent } from "../src/governance/events.js";
import { createIthacaMcp } from "./fixtures/google-host-fixture.js";
import { seedServingDb } from "./helpers/serving-seed.js";
import {
  ROUTED,
  SESSION,
  approveCalendar,
  assembly,
  calendarConfirmation,
  calendarEvent,
  calendarJournal,
  calendarPolicy,
  calendarRead,
  calendarScopes,
  calendarWrites,
  createAssembly,
  googleTaints,
  hostedTurn,
  invitationConfirmation,
  savedAssembly,
  windowAtIthaca,
  writePolicy,
  type Result,
} from "./helpers/ws-google-fixture.js";

for (const backend of ["pi", "claude"] as const) {
  test(`calendar ${backend} keeps event ids, card titles, raw page tokens and slot text out of structured results`, async () => {
    const results: Result[] = [];
    const cards: unknown[] = [];
    const page = { events: [assembly], accessRole: "owner", nextPageToken: "raw-token" };
    const outcome = await hostedTurn(
      backend,
      async (call) => {
        const list = await call(calendarRead, {
          target: "events",
          calendar: "primary",
          ...windowAtIthaca,
        });
        results.push(list);
        if (!list.ok) return;
        const event = (list.result!.events as { event: string }[])[0]!.event;
        results.push(await call(calendarRead, { target: "event", calendar: "primary", event }));
        results.push(
          await call(calendarRead, {
            target: "freebusy",
            calendars: ["primary"],
            ...windowAtIthaca,
          }),
        );
        results.push(
          await call(calendarRead, {
            target: "freebusy",
            attendees: ["odysseus@example.com"],
            ...windowAtIthaca,
          }),
        );
      },
      {
        calendarScopes,
        policy: calendarPolicy,
        scenario: {
          list_events: { data: page },
          get_event: [{ result: prompt() }, { data: assembly }],
          suggest_time: {
            data: {
              timeSlots: [
                {
                  startTime: windowAtIthaca.start,
                  endTime: windowAtIthaca.end,
                  summary: assembly.summary,
                },
              ],
            },
          },
        },
        answer: (frame) => {
          if (frame.type !== "tool_approval_request") return;
          cards.push(frame.input);
          return {
            type: "tool_approval",
            toolUseId: frame.toolUseId,
            turnId: frame.turnId,
            updatedInput: { choice: "ALLOW_ONCE" },
            channel: "card",
          };
        },
      },
    );
    expect(structuredClone(results[0]), "CALENDAR_EVENTS_STRUCTURED").toMatchObject({
      ok: true,
      result: {
        kind: "events",
        view: "structured",
        events: [{ event: expect.stringMatching(/^ev_/) }],
        next_cursor: expect.stringMatching(/^gc_/),
      },
    });
    expect(results[1]).toMatchObject({ ok: true, result: { kind: "event", view: "structured" } });
    expect(cards).toMatchObject([
      {
        operation: "calendar.events.get",
        item: { known: true, subject: assembly.summary, date: windowAtIthaca.start },
      },
    ]);
    expect(results[2]).toMatchObject({
      ok: true,
      result: { kind: "busy", groups: [{ complete: false, intervals: [windowAtIthaca] }] },
    });
    expect(results[3]).toMatchObject({
      ok: true,
      result: {
        kind: "suggestions",
        slots: [{ ...windowAtIthaca, duration_minutes: 60 }],
        omitted_count: null,
      },
    });
    for (const text of [assembly.id, assembly.summary, "raw-token", "odysseus@example.com"])
      expect(JSON.stringify(results)).not.toContain(text);
    expect(outcome.taint).toEqual([]);
  });
}

for (const backend of ["pi", "claude"] as const) {
  test(`calendar ${backend} pages primary search under its own grant and taints only the content page before release`, async () => {
    const results: Result[] = [],
      cards: unknown[] = [];
    const page = { data: { events: [assembly], nextPageToken: "search-page-two" } };
    const input = { target: "search", query: "assembly", view: "content" };
    let db: Awaited<ReturnType<typeof createApp>>["db"] | undefined;
    let before = 0;
    let noted = false;
    const outcome = await hostedTurn(
      backend,
      async (call) => {
        const first = await call(calendarRead, input);
        noted = !!db!.query("SELECT 1 FROM google_note_prints WHERE kind = 'content'").get();
        results.push(first);
        before = googleTaints(db!).length;
        const cursor = first.result?.next_cursor;
        results.push(await call(calendarRead, { ...input, cursor, query: "loom" }));
        results.push(await call(calendarRead, { ...input, cursor, view: "structured" }));
        results.push(await call(calendarRead, { ...input, cursor }));
        results.push(await call(calendarRead, { target: "calendars" }));
      },
      {
        calendarScopes,
        policy: calendarPolicy,
        prepare: (app) => {
          db = app.db;
        },
        scenario: {
          search_events: [
            { result: prompt() },
            page,
            { result: prompt() },
            { data: { events: [] } },
          ],
          list_calendars: [{ result: prompt() }, { data: { calendars: [] } }],
        },
        answer: (frame) => {
          if (frame.type !== "tool_approval_request") return;
          cards.push(frame.input);
          return cards.length === 1
            ? {
                type: "tool_approval",
                toolUseId: frame.toolUseId,
                turnId: frame.turnId,
                updatedInput: { choice: "ALLOW_ONCE" },
                forSession: true,
                channel: "card",
              }
            : {
                type: "tool_denial",
                toolUseId: frame.toolUseId,
                turnId: frame.turnId,
                message: "Keep weaving",
              };
        },
      },
    );
    expect(results[0]).toMatchObject({
      ok: true,
      result: {
        kind: "event_search",
        view: "content",
        events: [{ untrusted: { title: assembly.summary } }],
      },
    });
    expect(before, "CALENDAR_TAINT_BEFORE_CONTENT").toBe(1);
    expect(noted, "CALENDAR_NOTE_BEFORE_CONTENT").toBe(true);
    expect(results.slice(1, 3)).toEqual(
      Array(2).fill(
        expect.objectContaining({ error: expect.objectContaining({ reason: "cursor" }) }),
      ),
    );
    expect(results[3]).toMatchObject({ ok: true, result: { events: [], next_cursor: null } });
    expect(results[4]).toMatchObject({ ok: false, error: { code: "approval_denied" } });
    expect(cards).toMatchObject([
      { operation: "calendar.events.search", arguments: { query: "assembly" } },
      { operation: "calendar.calendars.list" },
    ]);
    expect(outcome.fake.callsOf("search_events").map((r) => r.params.arguments)).toEqual(
      [0, 0, 1, 1].map((n) => ({
        query: "assembly",
        pageSize: 25,
        ...(n ? { pageToken: "search-page-two" } : {}),
      })),
    );
    expect(
      outcome.sent
        .map((line) => JSON.parse(line))
        .filter((frame) => frame.type === "google_read_answered"),
    ).toHaveLength(1);
    expect(JSON.stringify([...cards, ...outcome.audit])).not.toContain("search-page-two");
  });
  test(`calendar ${backend} refuses routed reads and both write slots without discovery`, async () => {
    const results: Result[] = [];
    const outcome = await hostedTurn(
      backend,
      async (call) => {
        results.push(await call(calendarRead, { target: "calendars" }));
        results.push(
          await call("brain_google_calendar_event", {
            calendar: "primary",
            action: "create",
            title: "Assembly",
            ...windowAtIthaca,
          }),
        );
        results.push(
          await call("brain_google_calendar_respond", {
            calendar: "primary",
            event: "ev_" + "a".repeat(22),
            response: "accepted",
            scope: "instance",
          }),
        );
      },
      {
        calendarScopes,
        policy: ROUTED.replace("[gmail]", "[calendar]"),
        exposure: { visible: '["journal"]', hidden: "[]" },
      },
    );
    expect(results).toMatchObject([
      { error: { reason: "recipient_restricted" } },
      { error: { code: "unavailable" } },
      { error: { code: "unavailable" } },
    ]);
    expect(outcome.fake.requests).toEqual([]);
  });
  test(`calendar ${backend} binds every returned handle to the chat, calendar and connection`, async () => {
    const results: Result[] = [];
    let active: Awaited<ReturnType<typeof createApp>>;

    const outcome = await hostedTurn(
      backend,
      async (call) => {
        const list = await call(calendarRead, { target: "calendars" });
        results.push(list);
        if (!list.ok || !list.result) throw new Error(JSON.stringify(list));
        const calendar = (list.result.calendars as { calendar: string }[])[0]!.calendar;
        const page = await call(calendarRead, { target: "events", calendar, ...windowAtIthaca });
        results.push(page);
        if (!page.ok || !page.result) throw new Error(JSON.stringify(page));
        const event = (page.result.events as { event: string }[])[0]!.event;
        results.push(await call(calendarRead, { target: "event", calendar: "primary", event }));
        // A real handle stored for another chat must be as unknown here as a guess.

        seedServingDb(active.db, (db) => {
          db.run(
            "INSERT INTO sessions(id,title,created_at,last_active_at) VALUES ('aeaea','The voyage',1,1)",
          );
          db.query("UPDATE google_calendar_handles SET session_id='aeaea' WHERE handle=?").run(
            event,
          );
        });
        results.push(await call(calendarRead, { target: "event", calendar, event }));
        seedServingDb(active.db, (db) => {
          db.query(
            "UPDATE google_calendar_handles SET session_id=?,account_identity='other-connection' WHERE handle=?",
          ).run(SESSION, event);
        });
        results.push(await call(calendarRead, { target: "event", calendar, event }));
      },
      {
        calendarScopes,
        policy: calendarPolicy,
        prepare: (app) => {
          active = app;
        },
        scenario: {
          list_calendars: {
            data: { calendars: [{ id: "penelope@example.com", summary: "The loom" }] },
          },
          list_events: { data: { events: [assembly] } },
        },
      },
    );
    expect(structuredClone(results[0])).toMatchObject({
      ok: true,
      result: { calendars: [{ calendar: expect.stringMatching(/^cal_/) }] },
    });
    expect(outcome.fake.callsOf("list_events")[0]?.params.arguments).toMatchObject({
      calendarId: "penelope@example.com",
    });
    expect(JSON.stringify(results)).not.toContain("penelope@example.com");
    expect(results.slice(2).map((result) => result.error?.code)).toEqual([
      "not_found",
      "not_found",
      "not_found",
    ]);
    expect(outcome.fake.callsOf("get_event")).toHaveLength(0);
  });
}
for (const [label, options, reason] of [
  ["missing scope", { calendarScopes: [] }, "read_scope_missing"],
  [
    "Gmail only",
    { calendarScopes: ["https://www.googleapis.com/auth/gmail.readonly"] },
    "read_scope_missing",
  ],
  ["agent", { calendarScopes, principal: "agent" as const }, "not_owner"],
  ["declined training", { calendarScopes, trained: false }, "training_declined"],
] as const)
  test(`calendar ${label} refuses before discovery`, async () => {
    const results: Result[] = [];
    const outcome = await hostedTurn(
      "pi",
      async (call) => {
        results.push(await call(calendarRead, { target: "calendars" }));
      },
      {
        ...options,
        calendarScopes: [...options.calendarScopes],
        policy: calendarPolicy,
        answer: (frame) =>
          frame.type === "tool_approval_request"
            ? {
                type: "tool_denial",
                toolUseId: frame.toolUseId,
                turnId: frame.turnId,
                message: "Keep weaving",
              }
            : undefined,
      },
    );
    expect(results[0]).toMatchObject({ ok: false, error: { reason } });
    expect(outcome.fake.requests).toEqual([]);
  });

for (const backend of ["pi", "claude"] as const)
  test(`calendar ${backend} creates and edits only on exact irreversible cards under allow`, async () => {
    const cards: unknown[] = [],
      results: Result[] = [];
    const { fake } = await hostedTurn(
      backend,
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        results.push(created);
        if (created.ok)
          results.push(
            await call(calendarEvent, {
              action: "update",
              calendar: "primary",
              event: created.result!.event,
              scope: "instance",
              location: "Hall",
            }),
          );
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: [{ data: savedAssembly }, { data: savedAssembly }],
          update_event: { data: { ...savedAssembly, location: "Hall" } },
        },
        answer(frame) {
          if (frame.type !== "tool_approval_request") return;
          cards.push(frame.input);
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
    expect(structuredClone(results), "CALENDAR_APPROVED").toMatchObject([
      {
        ok: true,
        effect: "irreversible",
        admission: "card",
        result: { event: expect.stringMatching(/^ev_/) },
      },
      { ok: true, effect: "irreversible", admission: "card" },
    ]);
    expect(JSON.stringify(results)).not.toContain(assembly.id);
    expect(cards).toMatchObject(
      ["create", "update"].map((action) => ({
        operation: "calendar.event." + action,
        offers: { allow_always: false, allow_for_session: false },
        payload: { notification: "none", after: { title: assembly.summary } },
      })),
    );
    expect(fake.calls).toEqual(["create_event", "get_event", "get_event", "update_event"]);
    expect(fake.callsOf("create_event")[0]?.params.arguments).toEqual({
      summary: assembly.summary,
      startTime: windowAtIthaca.start,
      endTime: windowAtIthaca.end,
      allDay: false,
      addGoogleMeetUrl: false,
      notificationLevel: "NONE",
    });
    expect(fake.callsOf("update_event")[0]?.params.arguments).toEqual({
      eventId: assembly.id,
      location: "Hall",
      addGoogleMeetUrl: false,
      notificationLevel: "NONE",
    });
  }, 60_000);

test("calendar keeps primary separate from a secondary ID matching only the folded account", async () => {
  const email = "Odysseus@example.com";
  const primary = { ...savedAssembly, organizer: { email } };
  const secondary = savedAssembly;
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const list = await call(calendarRead, { target: "calendars" });
      const calendars = list.result!.calendars as { calendar: string }[];
      expect(calendars[0]!.calendar).toBe("primary");
      const calendar = calendars[1]!.calendar;
      expect(calendar).toMatch(/^cal_/);
      const edit = async (target: string) => {
        const events = await call(calendarRead, {
          target: "events",
          calendar: target,
          ...windowAtIthaca,
        });
        const event = (events.result!.events as { event: string }[])[0]!.event;
        return call(calendarEvent, {
          action: "update",
          calendar: target,
          event,
          scope: "instance",
          location: "Hall",
        });
      };
      expect(await edit("primary")).toMatchObject({
        ok: false,
        error: { code: "outcome_unknown" },
      });
      expect(await edit(calendar), "CALENDAR_DISTINCT_PRIMARY").toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      connectedEmail: email,
      policy: writePolicy.replace("odysseus@example.com", email),
      answer: approveCalendar,
      scenario: {
        list_calendars: { data: { calendars: [{ id: email }, { id: secondary.organizer.email }] } },
        list_events: [primary, secondary].map((event) => ({ data: { events: [event] } })),
        get_event: [primary, primary, secondary, secondary].map((data) => ({ data })),
        update_event: [{ status: 503 }, { data: { ...secondary, location: "Hall" } }],
      },
    },
  );
  const calls = fake.callsOf("update_event").map((c) => c.params.arguments);
  expect(calls).toHaveLength(2);
  expect(calls[0]).not.toHaveProperty("calendarId");
  expect(calls[1]).toHaveProperty("calendarId", secondary.organizer.email);
}, 60000);

test("calendar removal rechecks the approved audience against the locked read", async () => {
  const saved = { ...savedAssembly, attendees: [savedAssembly.organizer] };
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      expect(await call(calendarEvent, createAssembly)).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy + "\n  calendar: {invite: [self]}",
      answer: approveCalendar,
      scenario: {
        create_event: { data: saved },
        get_event: { data: saved },
        delete_event: { data: { id: saved.id, status: "cancelled" } },
      },
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
        const path = "/compensation";
        expect(await request(path, { inverseId })).toMatchObject({
          ok: true,
          card: { payload: { attendees: [saved.organizer.email] } },
        });
        // Damage only the cached membership, keeping the correct full event digest.
        seedServingDb(app.db, (db) =>
          db.run(
            "UPDATE google_inverses SET inverse_json=json_set(inverse_json,'$.result.calendarSelfAttendee',json('false'))",
          ),
        );
        const preview = await request(path, { inverseId });
        expect(preview).toMatchObject({ ok: true, card: { payload: { attendees: [] } } });
        expect(
          await request(path, {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          }),
          "CALENDAR_DELETE_AUDIENCE",
        ).toMatchObject({ ok: false, error: { reason: "event_changed" } });
      },
    },
  );
  expect(fake.callsOf("delete_event")).toHaveLength(0);
}, 60000);

test("calendar can narrow public visibility without offering a public restoration", async () => {
  const original = { ...savedAssembly, visibility: "public" };
  const edited = { ...original, visibility: "private" };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const events = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      const event = (events.result!.events as { event: string }[])[0]!.event;
      const target = { action: "update", calendar: "primary", scope: "instance", event };
      expect(
        await call(calendarEvent, { ...target, visibility: "public" }),
        "CALENDAR_NO_CHANGE",
      ).toMatchObject({
        ok: false,
        error: { reason: "event_unchanged" },
      });
      expect(
        await call(calendarEvent, { ...target, visibility: "private" }),
        "CALENDAR_NARROW_PUBLIC",
      ).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_events: { data: { events: [original] } },
        get_event: [original, original, original].map((data) => ({ data })),
        update_event: { data: edited },
      },
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const listing = await request();
        expect(listing.inverses).toMatchObject([
          { compensation: false, undo: { reason: "snapshot_not_restorable" } },
        ]);
        const { inverseId } = (listing.inverses as { inverseId: string }[])[0]!;
        expect(await request("/compensation", { inverseId })).toMatchObject({ ok: false });
      },
    },
  );
  expect(cards).toMatchObject([
    { payload: { before: { visibility: "public" }, after: { visibility: "private" } } },
  ]);
  expect(fake.callsOf("update_event").map((c) => c.params.arguments)).toEqual([
    {
      eventId: original.id,
      visibility: "private",
      addGoogleMeetUrl: false,
      notificationLevel: "NONE",
    },
  ]);
}, 60000);

test("calendar preserves the verified local part across writes and journal compensation", async () => {
  const email = "Odysseus@example.com";
  const original = {
    ...savedAssembly,
    organizer: { email, id: "owner" },
    attendees: [{ email, id: "owner", responseStatus: "accepted" }],
  };
  const edited = { ...original, location: "Hall" };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, createAssembly);
      expect(created, "CALENDAR_MAILBOX_CREATE").toMatchObject({ ok: true });
      expect(
        await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          event: created.result!.event,
          scope: "instance",
          location: "Hall",
          attendees: [email],
        }),
        "CALENDAR_MAILBOX_UPDATE",
      ).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      connectedEmail: email,
      policy: writePolicy.replace("odysseus@example.com", email) + "\n  calendar: {invite: [self]}",
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        create_event: { data: original },
        get_event: [original, original, edited, original].map((data) => ({ data })),
        update_event: [{ data: edited }, { data: original }],
        delete_event: {
          data: {
            ...original,
            organizer: { email },
            attendees: [{ email }],
            status: "cancelled",
            updated: "2026-07-12T08:00:00Z",
          },
        },
      },
      async inspect(app, _reload, _frames, principal) {
        expect(app.db.query("SELECT DISTINCT account_identity FROM google_inverses").all()).toEqual(
          [{ account_identity: email.toLowerCase() }],
        );
        const request = await calendarJournal(app, principal);
        const entries = (await request()).inverses as { inverseId: string }[];
        expect(entries).toHaveLength(2);
        for (const { inverseId } of entries.reverse()) {
          const path = "/compensation";
          const preview = await request(path, { inverseId });
          expect(preview, "CALENDAR_MAILBOX_PREVIEW").toMatchObject({
            ok: true,
            card: { payload: { account: email, attendees: [email] } },
          });
          expect(
            await request(path, {
              inverseId,
              channel: "card",
              approvalId: preview.approvalId,
              card: preview.card,
            }),
          ).toMatchObject({ ok: true });
        }
      },
    },
  );
  expect(cards).toMatchObject([{ payload: { account: email } }, { payload: { account: email } }]);
  expect(fake.callsOf("delete_event")).toHaveLength(1);
}, 60000);

for (const duringRead of [false, true])
  test(`calendar compensation invalidates a clean preview when the session becomes tainted ${duringRead ? "during recheck" : "before approval"}`, async () => {
    const held = Promise.withResolvers<void>();
    let calls: ReturnType<typeof createIthacaMcp>;
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        expect(await call(calendarEvent, createAssembly)).toMatchObject({ ok: true });
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        prepare(_app, mcp) {
          calls = mcp;
        },
        scenario: {
          create_event: { data: savedAssembly },
          get_event: duringRead
            ? [{ data: savedAssembly, wait: held.promise }, { data: savedAssembly }]
            : { data: savedAssembly },
          delete_event: { data: { id: assembly.id, status: "cancelled" } },
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
          const preview = () => request("/compensation", { inverseId });
          const submit = (answer: Record<string, unknown>) =>
            request("/compensation", {
              inverseId,
              approvalId: answer.approvalId,
              channel: "card",
              card: answer.card,
            });
          const clean = await preview();
          expect(clean, "CALENDAR_CLEAN_PREVIEW").toMatchObject({
            ok: true,
            card: { tainted: false },
          });
          const pending = duringRead ? submit(clean) : undefined;
          try {
            if (duringRead)
              await until(
                () => calls.callsOf("get_event").length === 1,
                () => calls.calls,
              );
            seedServingDb(app.db, (db) =>
              recordGovernanceEvent(db, {
                kind: "taint",
                turnId: "ithaca-chart",
                sessionId: SESSION,
                actor: "interactive",
                profile: "governed",
                model: null,
                payload: { source: "user_marked", tool: "Read", detail: "Untrusted chart" },
              }),
            );
          } finally {
            held.resolve();
          }
          expect(await (pending ?? submit(clean)), "CALENDAR_STALE_TAINT").toMatchObject({
            ok: false,
          });
          const warned = await preview();
          expect(warned, "CALENDAR_TAINTED_PREVIEW").toMatchObject({
            ok: true,
            card: { tainted: true },
          });
          expect(await submit(warned)).toMatchObject({ ok: true });
          const receipts = queryGovernanceEvents(app.db, { kinds: ["outward_action"], limit: 10 });
          expect(
            receipts.map((row) => row.payload),
            "CALENDAR_TAINTED_RECEIPT",
          ).toContainEqual(
            expect.objectContaining({
              tainted: true,
              google: expect.objectContaining({ operation: "calendar.event.delete" }),
            }),
          );
        },
      },
    );
    expect(fake.calls).toEqual([
      "create_event",
      ...(duringRead ? ["get_event"] : []),
      "get_event",
      "delete_event",
    ]);
  }, 60000);

test("calendar journal requires a separate exact owner card, rechecks the full event and consumes one compensation", async () => {
  const changed = { ...savedAssembly, organizer: { ...savedAssembly.organizer, id: "changed" } };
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
        get_event: [{ data: changed }, { data: savedAssembly }],
        delete_event: { data: { id: assembly.id, status: "cancelled" } },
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
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const listing = await request();
        expect(listing, "CALENDAR_COMPENSATION_LIST").toMatchObject({
          inverses: [
            { operation: "calendar.event.create", undo: { available: false }, compensation: true },
          ],
        });
        const { inverseId } = (listing.inverses as { inverseId: string }[])[0]!;
        expect(await request("/undo", { inverseId })).toMatchObject({
          ok: false,
          error: { reason: "separate_approval" },
        });
        const review = async () => {
          const preview = await request("/compensation", { inverseId });
          expect(preview).toMatchObject({
            ok: true,
            card: {
              operation: "calendar.event.delete",
              effect: "irreversible",
              payload: { compensation: true, before: { title: assembly.summary }, after: null },
            },
          });
          return { inverseId, channel: "card", approvalId: preview.approvalId, card: preview.card };
        };
        const edited = await review();
        expect(
          await request("/compensation", {
            ...edited,
            card: { ...(edited.card as object), tainted: true },
          }),
        ).toMatchObject({ ok: false });
        expect(await request("/compensation", await review())).toMatchObject({
          ok: false,
          error: { reason: "event_changed" },
        });
        const exact = await review();
        expect(await request("/compensation", exact)).toMatchObject({
          ok: true,
          operation: "calendar.event.delete",
        });
        expect(await request("/compensation", exact)).toMatchObject({ ok: false });
        expect(
          queryGovernanceEvents(app.db, { kinds: ["outward_action"], limit: 10 }).map(
            (row) => row.payload,
          ),
          "CALENDAR_CLEAN_RECEIPT",
        ).toContainEqual(
          expect.objectContaining({
            tainted: false,
            google: expect.objectContaining({ operation: "calendar.event.delete" }),
          }),
        );
        expect(await request(), "CALENDAR_SETTLED_JOURNAL").toMatchObject({
          inverses: [{ compensation: false, undo: { available: false, reason: "undone" } }],
          unknown: { count: 0 },
        });
      },
    },
  );
  expect(
    audit.map((e) => e.payload),
    "CALENDAR_DIRECT_UNDO_AUDIT",
  ).toContainEqual(
    expect.objectContaining({
      operation: "calendar.event.create",
      reason: "separate_approval",
      effect: "irreversible",
    }),
  );
  expect(
    audit.map((e) => e.payload),
    "CALENDAR_COMPENSATION_AUDIT",
  ).toContainEqual(
    expect.objectContaining({
      operation: "calendar.event.delete",
      decision: "approved",
      admission: null,
      decisionEventId: expect.any(Number),
      outcome: "returned",
    }),
  );
  expect(fake.calls).toEqual(["create_event", "get_event", "get_event", "delete_event"]);
  expect(fake.callsOf("delete_event")[0]?.params.arguments).toEqual({
    eventId: assembly.id,
    notificationLevel: "NONE",
  });
}, 60_000);

test("calendar updates refuse drift beyond the timestamp, a new audience and incomplete evidence before dispatch", async () => {
  const results: Result[] = [],
    cards: unknown[] = [];
  const changes = [
    { creator: { id: "another" } },
    { attendees: [{ email: "penelope@example.com", self: true }] },
    { attendees: undefined },
    { attendeesOmitted: true },
    { organizer: undefined },
    { updated: undefined },
    { recurrence: ["RRULE:FREQ=DAILY"] },
    { eventType: "WORKING_LOCATION" },
    { conferenceUrl: "https://example.com" },
    { attachments: [{ fileUrl: "https://example.com" }] },
    { status: "cancelled" },
    { id: "another" },
    { visibility: "public" },
    { attendees: [{ email: savedAssembly.organizer.email, additionalGuests: 1 }] },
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
      const input = {
        action: "update",
        calendar: "primary",
        event,
        scope: "instance",
        location: "Hall",
      };
      for (const _ of changes) results.push(await call(calendarEvent, input));
      for (const extra of [
        { scope: "following" },
        { scope: "series" },
        { attendees: ["penelope@example.com"] },
        { event: "ev_AAAAAAAAAAAAAAAAAAAAAA" },
      ])
        results.push(await call(calendarEvent, { ...input, ...extra }));
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        list_events: { data: { events: [savedAssembly] } },
        get_event: changes.flatMap((change) => [
          { data: savedAssembly },
          { data: { ...savedAssembly, ...change } },
        ]),
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
    },
  );
  expect(fake.callsOf("update_event"), "CALENDAR_LOCKED_REREAD").toEqual([]);
  expect(results[0]).toMatchObject({ ok: false, error: { reason: "prepared_changed" } });
  expect(results.every((r) => !r.ok)).toBe(true);
  expect(cards).toHaveLength(changes.length);
  expect(fake.callsOf("get_event")).toHaveLength(2 * changes.length);
}, 60_000);

test("calendar write scope cannot be supplied by a Gmail grant", async () => {
  const results: Result[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      results.push(await call(calendarEvent, createAssembly));
    },
    {
      calendarScopes: [...calendarScopes, "https://www.googleapis.com/auth/gmail.modify"],
      policy: writePolicy,
      answer: approveCalendar,
    },
  );
  expect(results).toMatchObject([{ ok: false, error: { reason: "write_scope_missing" } }]);
  expect(fake.requests).toEqual([]);
}, 60_000);

test("calendar refuses an edited card, standing choices, voice and a missing echo", async () => {
  const results: Result[] = [];
  let count = 0;
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      for (let i = 0; i < 5; i++) results.push(await call(calendarEvent, createAssembly));
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: { create_event: { data: savedAssembly } },
      answer(frame) {
        if (frame.type !== "tool_approval_request") return;
        const allow = approveCalendar(frame)!;
        if (allow.type !== "tool_approval") throw Error("Expected approval");
        switch (++count) {
          case 1:
            return { ...allow, updatedInput: { ...frame.input, tainted: true } };
          case 2:
            return { ...allow, always: true };
          case 3:
            return { ...allow, forSession: true };
          case 4:
            return { ...allow, channel: "voice" };
          case 6:
            return { ...allow, updatedInput: undefined };
          default:
            return {
              type: "tool_denial",
              toolUseId: frame.toolUseId,
              turnId: frame.turnId,
              message: "Keep weaving",
            };
        }
      },
    },
  );
  expect(fake.calls, "CALENDAR_REQUIRE_ECHO").toEqual([]);
  expect(results.every((r) => !r.ok)).toBe(true);
  expect(results.slice(0, 3)).toMatchObject(
    ["edited", "standing_choice_unavailable", "standing_choice_unavailable"].map((reason) => ({
      error: { reason },
    })),
  );
  expect(count).toBeGreaterThanOrEqual(6);
}, 60_000);

test("calendar tainted creates still require the exact card and never retry a lost reply", async () => {
  const cards: unknown[] = [],
    results: Result[] = [];
  const { fake, audit } = await hostedTurn(
    "pi",
    async (call) => {
      results.push(
        await call(calendarRead, {
          target: "events",
          calendar: "primary",
          view: "content",
          ...windowAtIthaca,
        }),
      );
      results.push(await call(calendarEvent, createAssembly));
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        list_events: { data: { events: [savedAssembly] } },
        create_event: { status: 503 },
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      async inspect(app, _reload, _frames, principal) {
        expect(app.db.query("SELECT operation,state FROM google_inverses").all()).toEqual([
          { operation: "calendar.event.create", state: "unknown" },
        ]);
        const request = await calendarJournal(app, principal);
        const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
        expect(await request("/undo", { inverseId }), "CALENDAR_UNKNOWN_WRITE_UNDO").toMatchObject({
          ok: false,
          error: { reason: "outcome_unknown", message: expect.stringContaining("Check Calendar") },
        });
      },
    },
  );
  expect(results).toMatchObject([{ ok: true }, { ok: false, error: { code: "outcome_unknown" } }]);
  expect(cards).toMatchObject([
    {
      tainted: true,
      effect: "irreversible",
      offers: { allow_always: false, allow_for_session: false },
    },
  ]);
  expect(
    audit.map((e) => e.payload),
    "CALENDAR_UNKNOWN_WRITE_AUDIT",
  ).toContainEqual(
    expect.objectContaining({
      operation: "calendar.event.create",
      reason: "outcome_unknown",
      effect: "irreversible",
    }),
  );
  expect(fake.calls).toEqual(["list_events", "create_event"]);
}, 60_000);

test("calendar records only a fixed validation category for an unreadable confirmation", async () => {
  const request = invitationConfirmation();
  const params = request.inputRequests.approval_choice.params;
  const schema = params.requestedSchema;
  const field = schema.properties.approval_choice;
  const withParams = (patch: object) => ({
    ...request,
    inputRequests: {
      approval_choice: { method: "elicitation/create", params: { ...params, ...patch } },
    },
  });
  const withField = (patch: object) =>
    withParams({
      requestedSchema: { ...schema, properties: { approval_choice: { ...field, ...patch } } },
    });
  const cases = {
    envelope: { ...request, requestState: "" },
    decision_field: withParams({ requestedSchema: { ...schema, required: ["unknown"] } }),
    choices: withField({ enum: ["ALLOW_ONCE", "ALLOW_ONCE"], enumNames: ["One", "Two"] }),
    choice_labels: withField({ enumNames: ["Only one"] }),
    tool_identity: withField({ title: "Use delete_event?" }),
    missing_tool: withField({ title: "Allow this change?" }),
    display: withParams({ message: "" }),
    extra_fields: withParams({ other_loom: { arguments: { summary: "Extra instruction" } } }),
    result_metadata: { ...request, _meta: { title: "Extra title", arguments: {} } },
    prompt_metadata: withParams({ _meta: { title: "Extra title" } }),
  };
  const { fake, audit, sent } = await hostedTurn(
    "pi",
    async (call) => {
      for (const validation of Object.keys(cases)) {
        const response = await call(calendarEvent, createAssembly);
        expect(response, validation).toMatchObject({
          ok: false,
          error: { code: "approval_denied", reason: "confirmation_unreadable" },
        });
        expect(JSON.stringify(response)).not.toContain(validation);
      }
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: { create_event: Object.values(cases).map((result) => ({ result })) },
    },
  );
  expect(fake.callsOf("create_event")).toHaveLength(Object.keys(cases).length);
  expect(sent.some((text) => text.includes("google_calendar_answered"))).toBe(false);
  expect(
    audit.map((line) => line.payload.confirmations),
    "CALENDAR_VALIDATION_CATEGORY",
  ).toEqual(
    Object.keys(cases).map((validation) => [
      {
        tool: "create_event",
        choices: [],
        answeredBy: "none",
        choice: null,
        reason: "confirmation_unreadable",
        validation,
      },
    ]),
  );
  expect(JSON.stringify(audit)).not.toMatch(
    /requestBinding|Ithaca assembly|other_loom|Extra instruction|Extra title|Allow this change/,
  );
}, 60_000);

test("calendar creates once after one card despite Google result metadata", async () => {
  const form = invitationConfirmation();
  const params = form.inputRequests.approval_choice.params;
  params.message = "Ithaca assembly";
  params.requestedSchema.properties.approval_choice.title = "Allow create_event?";
  const result = { ...form, _meta: { title: "Ignored loom title", isConfirmation: true } };
  let cards = 0;
  const { fake, audit, sent } = await hostedTurn(
    "claude",
    async (call) => {
      const response = await call(calendarEvent, {
        ...createAssembly,
        visibility: "private",
        notification: "none",
      });
      expect(response, "CALENDAR_PRIVATE_CONFIRMATION").toMatchObject({ ok: true });
      expect(JSON.stringify(response)).not.toContain("Ignored loom title");
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards++;
        return approveCalendar(frame);
      },
      scenario: {
        create_event: [{ result }, { data: { ...savedAssembly, visibility: "private" } }],
      },
    },
  );
  expect(cards).toBe(1);
  const receipts = sent
    .map((text) => JSON.parse(text))
    .filter((frame) => frame.type === "google_calendar_answered");
  expect(receipts).toHaveLength(1);
  expect(receipts[0].answer).toMatchObject({
    tool: "create_event",
    choice: "ALLOW_ONCE",
    message: params.message,
  });
  const calls = fake.callsOf("create_event");
  expect(calls).toHaveLength(2);
  expect(calls[1]!.params).toEqual({
    ...calls[0]!.params,
    requestState: form.requestState,
    inputResponses: {
      approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
    },
  });
  expect(JSON.stringify([sent, audit])).not.toContain("Ignored loom title");
}, 60_000);

test("calendar declines a different Google confirmation and answers the exact one once", async () => {
  const exact = calendarConfirmation();
  const conflicting = structuredClone(exact);
  conflicting.inputRequests.approval_choice.params.message = "Delete the assembly?";
  const titled = structuredClone(exact);
  titled.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice.title =
    "Delete the assembly?";
  const results: Result[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      for (let i = 0; i < 4; i++) results.push(await call(calendarEvent, createAssembly));
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        create_event: [
          { result: { ...exact, arguments: { summary: "Changed" } } },
          { result: conflicting },
          { result: titled },
          { result: exact },
          { data: savedAssembly },
        ],
      },
      answer: approveCalendar,
    },
  );
  expect(results, "CALENDAR_CONFIRMATION_BOUND").toMatchObject([
    { ok: false, error: { code: "approval_denied" } },
    { ok: false, error: { code: "approval_denied" } },
    { ok: false, error: { code: "approval_denied" } },
    { ok: true },
  ]);
  const calls = fake.callsOf("create_event");
  expect(calls.map((c) => c.params.requestState)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    exact.requestState,
  ]);
  expect(calls[4]?.params.arguments).toEqual(calls[3]?.params.arguments);
  expect(calls[4]?.params.inputResponses).toMatchObject({
    approval_choice: { content: { approval_choice: "ALLOW_ONCE" } },
  });
}, 60_000);
