/**
 * Host Calendar invitations, Meet decline, localized approval continuations,
 * RSVP responses, unlisted guests, organizer flags, and concurrent reply
 * checks over WebSocket (#4207).
 */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { expect, test } from "bun:test";
import { GOOGLE_CALENDAR_APPROVAL_SCHEMA } from "@schlessera/brain-ui-sdk/tool-contracts";
import { seedServingDb } from "./helpers/serving-seed.js";
import {
  SESSION,
  approveCalendar,
  assembly,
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
  invited,
  penelope,
  savedAssembly,
  telemachus,
  windowAtIthaca,
  writePolicy,
  type Result,
} from "./helpers/ws-google-fixture.js";

test("calendar withholds the answer if the dialog cannot be recorded", async () => {
  const { fake, sent } = await hostedTurn(
    "claude",
    async (call) => {
      const result = await call(calendarEvent, { ...createAssembly, attendees: [penelope] });
      expect(result, "CALENDAR_DIALOG_STORAGE").toMatchObject({
        ok: false,
        error: { reason: "answer_recording_unavailable" },
      });
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer: approveCalendar,
      scenario: { create_event: [{ result: invitationConfirmation() }, { data: invited }] },
      prepare(app) {
        const store = app.wsHost.googleReadGrants!;
        const record = store.recordCalendarAnswer;
        store.recordCalendarAnswer = async (answer) => {
          await record(answer);
          throw new Error("lost receipt");
        };
      },
      async inspect(app) {
        expect(app.wsHost.googleReadGrants!.calendarAnswers(SESSION)).toEqual([]);
        expect(app.db.query("SELECT count(*) AS n FROM google_read_answers").get()).toEqual({
          n: 0,
        });
      },
    },
  );
  expect(fake.callsOf("create_event")).toHaveLength(1);
  expect(sent.some((text) => text.includes("google_calendar_answered"))).toBe(false);
}, 60000);

test("calendar invitations decline Meet through confirmation and leave unexpected conferences unverified", async () => {
  const request = {
    ...createAssembly,
    attendees: [penelope],
    notification: "all",
    visibility: "private",
  };
  const saved = { ...invited, visibility: "private", conferenceData: {} };
  const conferenceUrl = "https://example.com/assembly";
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      expect(await call(calendarEvent, request)).toMatchObject({ ok: true });
      expect(await call(calendarEvent, request), "CALENDAR_UNEXPECTED_MEET").toMatchObject({
        ok: false,
        error: { code: "outcome_unknown", reason: "event_unverified" },
      });
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer: approveCalendar,
      scenario: {
        create_event: [
          { result: invitationConfirmation() },
          { data: saved },
          { result: invitationConfirmation() },
          {
            data: {
              ...saved,
              id: "loom",
              conferenceUrl,
              conferenceData: { videoEntryPoint: { uri: conferenceUrl } },
            },
          },
        ],
      },
    },
  );
  const args = {
    summary: assembly.summary,
    startTime: windowAtIthaca.start,
    endTime: windowAtIthaca.end,
    allDay: false,
    visibility: "private",
    attendees: [{ email: penelope }],
    notificationLevel: "ALL",
    addGoogleMeetUrl: false,
  };
  const calls = fake.callsOf("create_event").map((c) => c.params);
  expect(
    calls.map((c) => c.arguments),
    "CALENDAR_MEET_CHOICE",
  ).toEqual([args, args, args, args]);
  const once = {
    approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
  };
  expect(calls.map((c) => c.inputResponses)).toEqual([undefined, once, undefined, once]);
}, 60_000);

test("calendar invitation continues Google's localized approval form once for exactly the approved call", async () => {
  const exact = invitationConfirmation();
  const misleading = invitationConfirmation();
  const dialog = misleading.inputRequests.approval_choice.params;
  dialog.message = "Invite Telemachus instead of Penelope?";
  dialog.requestedSchema.properties.approval_choice.enumNames![0] = "Allow all future changes";
  misleading.requestState = "opaque-loom";
  const wrong = invitationConfirmation();
  wrong.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice.title =
    "Allow Ithaca to use delete_event for these recipients?";
  const different = invitationConfirmation();
  Object.assign(different.inputRequests.approval_choice.params, {
    arguments: { attendees: [{ email: telemachus }] },
  });
  const persistent = invitationConfirmation();
  const options =
    persistent.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice;
  options.enum.shift();
  options.enumNames!.shift();
  const cards: unknown[] = [];
  const { fake, audit } = await hostedTurn(
    "pi",
    async (call) => {
      const invite = () => call(calendarEvent, { ...createAssembly, attendees: [penelope] });
      for (let i = 0; i < 3; i++)
        expect(await invite(), "CALENDAR_OTHER_CONFIRMATION").toMatchObject({
          ok: false,
          error: { code: "approval_denied" },
        });
      const second = await invite();
      expect(second, "CALENDAR_INVITATION_FORM").toMatchObject({ ok: true });
      const result = await invite();
      expect(JSON.stringify([second, result])).not.toMatch(
        /Invite Telemachus|Allow all future|opaque-loom/,
      );
      expect(result, "CALENDAR_INVITATION_FORM").toMatchObject({ ok: true });
      expect(JSON.stringify(result)).not.toContain("requestBinding");
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      async inspect(app, reload, frames) {
        const receipts = () =>
          frames
            .map((text) => JSON.parse(text))
            .filter((frame) => frame.type === "google_calendar_answered");
        const live = receipts();
        expect(live, "CALENDAR_DIALOG_LIVE").toHaveLength(2);
        expect(live[0].answer).toMatchObject({
          message: "**Ithaca assembly**  \nYou, penelope@example.com",
          tool: "create_event",
          choice: "ALLOW_ONCE",
        });
        expect(live[1].answer).toMatchObject({
          sessionId: SESSION,
          tool: "create_event",
          choice: "ALLOW_ONCE",
          separate: false,
          message: dialog.message,
          question: dialog.requestedSchema.properties.approval_choice.title,
          labels: dialog.requestedSchema.properties.approval_choice.enumNames,
          choices: dialog.requestedSchema.properties.approval_choice.enum,
        });
        expect(JSON.stringify(live)).not.toMatch(
          /opaque-loom|requestBinding|requestState|arguments/,
        );
        expect(app.wsHost.googleReadGrants!.answers(SESSION)).toHaveLength(0);
        await reload();
        expect(receipts().slice(2), "CALENDAR_DIALOG_REPLAY").toEqual(live);
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        create_event: [
          { result: wrong },
          { result: different },
          { result: persistent },
          { result: exact },
          { data: invited },
          { result: misleading },
          { data: { ...invited, id: "loom" } },
        ],
      },
    },
  );
  const calls = fake.callsOf("create_event").map((c) => c.params);
  expect(cards).toHaveLength(5);
  expect(calls.map((c) => c.requestState)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    exact.requestState,
    undefined,
    misleading.requestState,
  ]);
  expect(calls[4]!.arguments).toEqual(calls[3]!.arguments);
  expect(calls[4]!.inputResponses, "CALENDAR_ONCE_ONLY").toEqual({
    approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
  });
  expect(calls[6]!.arguments, "CALENDAR_DIALOG_ARGUMENTS").toEqual(calls[5]!.arguments);
  expect(JSON.stringify(calls[6]!.arguments)).not.toContain(telemachus);
  expect(calls[6]!.inputResponses).toEqual(calls[4]!.inputResponses);
  expect(JSON.stringify(audit)).not.toMatch(
    /Invite Telemachus|Allow all future|opaque-loom|requestBinding|Allow Ithaca|Always allow for these recipients|\*\*Ithaca assembly/,
  );
}, 60000);

const invitation = {
  ...savedAssembly,
  id: "loom-invitation",
  organizer: { email: penelope },
  attendees: [
    { email: hostAddress, self: true, responseStatus: "needsAction" },
    { email: penelope, organizer: true },
  ],
};
const rsvp = {
  calendar: "primary",
  scope: "instance",
  response: "tentative",
  comment: "After the assembly",
};
const acceptedReply = {
  ...invitation,
  attendees: [
    { ...invitation.attendees[0], responseStatus: rsvp.response, comment: rsvp.comment },
    invitation.attendees[1],
  ],
};

for (const backend of ["pi", "claude"] as const)
  test(`calendar ${backend} invites, replaces guests, cancels and responds only as approved`, async () => {
    const cards: unknown[] = [];
    const results: Result[] = [];
    const changed = { ...invited, attendees: [invited.attendees[0], { email: telemachus }] };
    const { fake } = await hostedTurn(
      backend,
      async (call) => {
        const created = await call(calendarEvent, { ...createAssembly, attendees: [penelope] });
        expect(created, "CALENDAR_INVITATION").toMatchObject({ ok: true });
        const target = { calendar: "primary", event: created.result!.event, scope: "instance" };
        results.push(
          created,
          await call(calendarEvent, {
            ...target,
            action: "update",
            attendees: [hostAddress, telemachus],
            notification: "external_only",
          }),
        );
        results.push(
          await call(calendarEvent, { ...target, action: "delete", notification: "all" }),
        );
        results.push(
          await call(calendarRespond, { ...rsvp, event: await calendarTargetHandle(call) }),
        );
        expect(structuredClone(results), "CALENDAR_FOUR_CALLS").toMatchObject(
          ["create", "update", "delete", "respond"].map((action) => ({
            ok: true,
            operation: "calendar.event." + action,
            effect: "irreversible",
            admission: "card",
            result: { calendar: "primary", event: expect.stringMatching(/^ev_/) },
          })),
        );
        expect(JSON.stringify(results)).not.toMatch(
          /@|loom-invitation|assembly-event-id|After the assembly/,
        );
      },
      {
        calendarScopes: calendarWrites,
        policy: invitePolicy,
        answer(frame) {
          if (frame.type === "tool_approval_request") cards.push(frame.input);
          return approveCalendar(frame);
        },
        scenario: {
          list_events: { data: { events: [invitation] } },
          create_event: { data: invited },
          get_event: [invited, invited, changed, changed, invitation, invitation].map((data) => ({
            data,
          })),
          update_event: { data: changed },
          delete_event: { data: { id: assembly.id, status: "cancelled" } },
          respond_to_event: { data: acceptedReply },
        },
        async inspect(app, _reload, _frames, principal) {
          const journal = await calendarJournal(app, principal);
          const listing = await journal();
          expect(listing.inverses, "CALENDAR_RECEIPTS").toMatchObject(
            ["create", "update", "delete", "respond"].map((action) => ({
              operation: "calendar.event." + action,
              compensation: false,
              undo: { available: false, reason: "snapshot_not_restorable" },
            })),
          );
          for (const entry of listing.inverses as { inverseId: string }[])
            expect(await journal("/compensation", { inverseId: entry.inverseId })).toMatchObject({
              ok: false,
            });
        },
      },
    );
    expect(cards, "CALENDAR_EXACT_AUDIENCE").toMatchObject([
      {
        payload: {
          attendees: [hostAddress, penelope],
          previousAttendees: [],
          notification: "none",
        },
      },
      {
        payload: {
          attendees: [hostAddress, telemachus],
          previousAttendees: [hostAddress, penelope],
          notification: "external_only",
        },
      },
      {
        payload: {
          attendees: [],
          previousAttendees: [hostAddress, telemachus],
          notification: "all",
          after: null,
        },
      },
      {
        payload: {
          organizer: penelope,
          attendees: [hostAddress, penelope],
          previousResponse: "needsAction",
          previousComment: null,
          response: rsvp.response,
          comment: rsvp.comment,
          notification: "none",
        },
      },
    ]);
    for (const [index, invalid] of [
      [0, { attendees: [penelope] }],
      [0, { previousComment: null }],
      [1, { attendees: [telemachus] }],
      [3, { previousResponse: undefined }],
      [3, { previousComment: undefined }],
      [3, { previousResponse: "unknown" }],
      [3, { previousComment: "x".repeat(1025) }],
    ] as const) {
      const card = GOOGLE_CALENDAR_APPROVAL_SCHEMA.parse(cards[index]);
      expect(
        GOOGLE_CALENDAR_APPROVAL_SCHEMA.safeParse({
          ...card,
          payload: { ...card.payload, ...invalid },
        }).success,
        "CALENDAR_INCOMPLETE_APPROVAL_" + index + "_" + Object.keys(invalid)[0],
      ).toBe(false);
    }
    expect(fake.callsOf("create_event").map((c) => c.params.arguments)).toEqual([
      {
        summary: assembly.summary,
        startTime: windowAtIthaca.start,
        endTime: windowAtIthaca.end,
        allDay: false,
        addGoogleMeetUrl: false,
        notificationLevel: "NONE",
        attendees: [{ email: penelope }],
      },
    ]);
    expect(fake.callsOf("update_event").map((c) => c.params.arguments)).toEqual([
      {
        eventId: assembly.id,
        addGoogleMeetUrl: false,
        notificationLevel: "EXTERNAL_ONLY",
        addedAttendees: [{ email: telemachus }],
        removedAttendeeEmails: [penelope],
      },
    ]);
    expect(fake.callsOf("delete_event").map((c) => c.params.arguments)).toEqual([
      { eventId: assembly.id, notificationLevel: "ALL" },
    ]);
    expect(fake.callsOf("respond_to_event").map((c) => c.params.arguments)).toEqual([
      {
        eventId: invitation.id,
        responseStatus: "tentative",
        responseComment: rsvp.comment,
        notificationLevel: "NONE",
      },
    ]);
  }, 60000);

test("calendar refuses unlisted guests including removals before approval", async () => {
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      expect(
        await call(calendarEvent, { ...createAssembly, attendees: ["circe@example.com"] }),
      ).toMatchObject({ ok: false, error: { reason: "invitee_not_allowed" } });
      const event = await calendarTargetHandle(call);
      for (const action of ["update", "delete"]) {
        expect(
          await call(calendarEvent, {
            calendar: "primary",
            scope: "instance",
            event,
            action,
            ...(action === "update" ? { attendees: [hostAddress] } : {}),
          }),
          "CALENDAR_REMOVED_INVITEE",
        ).toMatchObject({ ok: false, error: { reason: "invitee_not_allowed" } });
      }
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy + "\n  calendar: {invite: [self]}",
      scenario: {
        list_events: { data: { events: [invited] } },
        get_event: [{ data: invited }, { data: invited }],
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
    },
  );
  expect(cards).toEqual([]);
  expect(fake.calls).toEqual(["list_events", "get_event", "get_event"]);
}, 60000);

for (const action of ["update", "delete", "respond"])
  test(`calendar ${action} checks the full event after approval and refuses unsupported recurrence`, async () => {
    const current = action === "respond" ? invitation : invited;
    const cards: unknown[] = [];
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const event = await calendarTargetHandle(call);
        const request = (scope: string) =>
          action === "respond"
            ? call(calendarRespond, { ...rsvp, scope, event })
            : call(calendarEvent, {
                calendar: "primary",
                event,
                scope,
                action,
                ...(action === "update" ? { location: "Hall" } : {}),
              });
        for (const scope of ["series", "following"])
          expect(await request(scope), "CALENDAR_UNSUPPORTED_SCOPE").toMatchObject({
            ok: false,
            error: { reason: "event_ineligible" },
          });
        expect(await request("instance"), "CALENDAR_AUDIENCE_LOCK").toMatchObject({
          ok: false,
          error: { reason: "prepared_changed" },
        });
        expect((await request("instance")).ok).toBe(false);
      },
      {
        calendarScopes: calendarWrites,
        policy: invitePolicy,
        scenario: {
          list_events: { data: { events: [current] } },
          get_event: [
            { data: current },
            { data: { ...current, extendedProperties: { private: { loom: "woven" } } } },
            { data: current },
            { status: 403 },
          ],
        },
        answer(frame) {
          if (frame.type === "tool_approval_request") cards.push(frame.input);
          return approveCalendar(frame);
        },
      },
    );
    expect(cards).toHaveLength(2);
    expect(fake.calls).toEqual(["list_events", "get_event", "get_event", "get_event", "get_event"]);
  }, 60000);

test("calendar approves public visibility, then deletes with explicit default notification and blocks a stale edit", async () => {
  const saved = { ...savedAssembly, visibility: "public" };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, { ...createAssembly, visibility: "public" });
      expect(created, "CALENDAR_PUBLIC").toMatchObject({ ok: true });
      const target = { calendar: "primary", scope: "instance", event: created.result!.event };
      expect(await call(calendarEvent, { ...target, action: "delete" })).toMatchObject({
        ok: true,
      });
      expect(
        await call(calendarEvent, { ...target, action: "update", location: "Hall" }),
        "CALENDAR_DELETED_EVENT",
      ).toMatchObject({ ok: false, error: { reason: "event_ineligible" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        create_event: { data: saved },
        get_event: [saved, saved, saved].map((data) => ({ data })),
        delete_event: { data: { id: saved.id, status: "cancelled" } },
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
    },
  );
  expect(cards).toMatchObject([
    { payload: { after: { visibility: "public" } } },
    { payload: { notification: "none", before: { visibility: "public" }, after: null } },
  ]);
  expect(
    fake.callsOf("delete_event").map((c) => c.params.arguments),
    "CALENDAR_DELETE_NONE",
  ).toEqual([{ eventId: saved.id, notificationLevel: "NONE" }]);
  expect(fake.callsOf("update_event")).toHaveLength(0);
}, 60000);

test("calendar treats a contradictory invitation or RSVP receipt as uncertain without retry", async () => {
  const replies = [
    { ...acceptedReply, attendees: undefined },
    {
      ...acceptedReply,
      attendees: [
        { ...acceptedReply.attendees[0], responseStatus: "declined" },
        invitation.attendees[1],
      ],
    },
    {
      ...acceptedReply,
      attendees: [{ ...acceptedReply.attendees[0], comment: "At dawn" }, invitation.attendees[1]],
    },
    {
      ...acceptedReply,
      attendees: [acceptedReply.attendees[0], { ...invitation.attendees[1], self: true }],
    },
    { ...acceptedReply, organizer: { ...invitation.organizer, self: true } },
    { ...acceptedReply, attendees: [...acceptedReply.attendees, { email: telemachus }] },
  ];
  const targets = replies.map((_, i) => ({ ...invitation, id: "invitation-" + i }));
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const list = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      const events = list.result!.events as { event: string }[];
      expect(events).toHaveLength(replies.length);
      for (const [i, target] of events.entries()) {
        expect(
          await call(calendarRespond, { ...rsvp, event: target.event }),
          "CALENDAR_RSVP_RECEIPT_" + i,
        ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
      }
      expect(
        await call(calendarEvent, { ...createAssembly, attendees: [penelope] }),
        "CALENDAR_GUEST_RECEIPT",
      ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer: approveCalendar,
      scenario: {
        list_events: { data: { events: targets } },
        get_event: targets.flatMap((data) => [{ data }, { data }]),
        respond_to_event: replies.map((reply, i) => ({ data: { ...reply, id: targets[i]!.id } })),
        create_event: {
          data: { ...invited, attendees: [...invited.attendees, { email: telemachus }] },
        },
      },
    },
  );
  expect(fake.callsOf("respond_to_event")).toHaveLength(replies.length);
  expect(fake.callsOf("create_event")).toHaveLength(1);
}, 60000);

test("calendar rejects a changed RSVP answer and requires a fresh exact card without a comment", async () => {
  let count = 0;
  const { fake } = await hostedTurn(
    "claude",
    async (call) => {
      const event = await calendarTargetHandle(call);
      const input = {
        calendar: "primary",
        scope: "instance",
        event,
        response: "declined",
        notification: "all",
      };
      expect(await call(calendarRespond, input), "CALENDAR_RSVP_ECHO").toMatchObject({
        ok: false,
        error: { reason: "edited" },
      });
      expect(await call(calendarRespond, input)).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        list_events: { data: { events: [invitation] } },
        get_event: [invitation, invitation, invitation].map((data) => ({ data })),
        respond_to_event: {
          data: {
            ...invitation,
            attendees: [
              { ...invitation.attendees[0], responseStatus: "declined" },
              invitation.attendees[1],
            ],
          },
        },
      },
      answer(frame) {
        if (frame.type !== "tool_approval_request") return;
        const answer = approveCalendar(frame)!;
        if (answer.type !== "tool_approval") throw Error("Expected approval");
        if (++count === 1)
          return {
            ...answer,
            updatedInput: {
              ...frame.input,
              payload: { ...(frame.input.payload as object), response: "accepted" },
            },
          };
        return answer;
      },
    },
  );
  expect(count).toBe(2);
  expect(fake.callsOf("respond_to_event").map((c) => c.params.arguments)).toEqual([
    { eventId: invitation.id, responseStatus: "declined", notificationLevel: "ALL" },
  ]);
}, 60000);

test("calendar checks every attendee of a direct cancellation and confines uncertainty to that event", async () => {
  const targets = [0, 1, 2].map((i) => ({ ...invited, id: "assembly-" + i }));
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const list = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      const events = list.result!.events as { event: string }[];
      expect(events).toHaveLength(3);
      for (const [i, target] of events.entries()) {
        const answer = await call(calendarEvent, {
          action: "delete",
          calendar: "primary",
          scope: "instance",
          event: target.event,
        });
        expect(answer, "CALENDAR_CANCEL_EVIDENCE_" + i).toMatchObject(
          i === 2 ? { ok: true } : { ok: false, error: { code: "outcome_unknown" } },
        );
      }
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer: approveCalendar,
      scenario: {
        list_events: { data: { events: targets } },
        get_event: targets.flatMap((data) => [{ data }, { data }]),
        delete_event: [
          { data: { id: targets[0]!.id, status: "cancelled", organizer: {} } },
          {
            data: {
              id: targets[1]!.id,
              status: "cancelled",
              attendees: [invited.attendees[1], invited.attendees[1]],
            },
          },
          {
            data: {
              id: targets[2]!.id,
              status: "cancelled",
              attendees: [...invited.attendees].reverse(),
            },
          },
        ],
      },
    },
  );
  expect(fake.callsOf("delete_event")).toHaveLength(3);
}, 60000);

test("calendar primary invitations reserve a place for the automatic owner before approval", async () => {
  const guests = Array.from({ length: 50 }, (_, i) => "crew" + i + "@example.com");
  const attendees = guests.slice(1);
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      expect(
        await call(calendarEvent, { ...createAssembly, attendees: guests }),
        "CALENDAR_AUTOMATIC_OWNER",
      ).toMatchObject({ ok: false, error: { reason: "event_ineligible" } });
      expect(await call(calendarEvent, { ...createAssembly, attendees })).toMatchObject({
        ok: true,
      });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy + '\n  calendar: {invite: ["*@example.com"]}',
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        create_event: {
          data: {
            ...invited,
            attendees: [invited.attendees[0], ...attendees.map((email) => ({ email }))],
          },
        },
      },
    },
  );
  expect(cards).toHaveLength(1);
  expect(fake.callsOf("create_event")).toHaveLength(1);
}, 60000);

test("calendar RSVP without a comment verifies the original comment on each reply", async () => {
  const cards: unknown[] = [];
  const targets = [undefined, "At dawn", "At dawn"].map((comment, i) => ({
    ...invitation,
    id: "loom-" + i,
    attendees: [{ ...invitation.attendees[0], comment }, invitation.attendees[1]],
  }));
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const list = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      const events = list.result!.events as { event: string }[];
      expect(events).toHaveLength(3);
      for (const [i, target] of events.entries()) {
        const answer = await call(calendarRespond, {
          calendar: "primary",
          scope: "instance",
          event: target.event,
          response: "accepted",
        });
        expect(answer, "CALENDAR_UNREQUESTED_COMMENT_" + i).toMatchObject(
          i === 2 ? { ok: true } : { ok: false, error: { code: "outcome_unknown" } },
        );
      }
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_events: { data: { events: targets } },
        get_event: targets.flatMap((data) => [{ data }, { data }]),
        respond_to_event: targets.map((target, i) => ({
          data: {
            ...target,
            attendees: [
              {
                ...target.attendees[0],
                responseStatus: "accepted",
                comment: i === 2 ? "At dawn" : "At night",
              },
              target.attendees[1],
            ],
          },
        })),
      },
    },
  );
  expect(cards, "CALENDAR_RETAINED_COMMENT").toMatchObject([
    { payload: { response: "accepted" } },
    { payload: { response: "accepted", comment: "At dawn" } },
    { payload: { response: "accepted", comment: "At dawn" } },
  ]);
  expect(fake.callsOf("respond_to_event").map((c) => c.params.arguments)).toEqual(
    targets.map((target) => ({
      eventId: target.id,
      responseStatus: "accepted",
      notificationLevel: "NONE",
    })),
  );
}, 60000);

test("calendar checks conflicting organizer flags before approval and in the RSVP receipt", async () => {
  const conflict = {
    ...invitation,
    attendees: [
      { ...invitation.attendees[0], organizer: true },
      { ...invitation.attendees[1], organizer: false },
    ],
  };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const event = await calendarTargetHandle(call);
      expect(
        await call(calendarRespond, { ...rsvp, event }),
        "CALENDAR_ORGANIZER_FLAGS",
      ).toMatchObject({ ok: false, error: { reason: "event_ineligible" } });
      expect(
        await call(calendarRespond, { ...rsvp, event }),
        "CALENDAR_ORGANIZER_RECEIPT",
      ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_events: { data: { events: [invitation] } },
        get_event: [conflict, invitation, invitation].map((data) => ({ data })),
        respond_to_event: {
          data: {
            ...acceptedReply,
            attendees: [acceptedReply.attendees[0], conflict.attendees[1]],
          },
        },
      },
    },
  );
  expect(cards).toHaveLength(1);
  expect(fake.callsOf("respond_to_event")).toHaveLength(1);
}, 60000);

test("calendar requires the automatic owner in a primary invitation receipt", async () => {
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      expect(
        await call(calendarEvent, { ...createAssembly, attendees: [penelope] }),
        "CALENDAR_MISSING_OWNER",
      ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer: approveCalendar,
      scenario: { create_event: { data: { ...invited, attendees: [{ email: penelope }] } } },
    },
  );
  expect(fake.callsOf("create_event")).toHaveLength(1);
}, 60000);

test("calendar direct and compensating removal both check the recorded owner against the invite list", async () => {
  const saved = { ...savedAssembly, attendees: [savedAssembly.organizer] };
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, createAssembly);
      expect(created.ok).toBe(true);
      expect(
        await call(calendarEvent, {
          action: "delete",
          calendar: "primary",
          event: created.result!.event,
          scope: "instance",
        }),
      ).toMatchObject({ ok: false, error: { reason: "invitee_not_allowed" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: { create_event: { data: saved }, get_event: { data: saved } },
      async inspect(app, _reload, _frames, principal) {
        const journal = await calendarJournal(app, principal);
        const { inverseId } = ((await journal()).inverses as { inverseId: string }[])[0]!;
        expect(await journal("/compensation", { inverseId }), "CALENDAR_REMOVE_SELF").toMatchObject(
          { ok: false, error: { reason: "compensation_unavailable" } },
        );
      },
    },
  );
  expect(fake.calls).toEqual(["create_event", "get_event"]);
}, 60000);

test("calendar secondary self flags identify the selected copy on reads and receipts", async () => {
  const calendarId = "loom@example.com";
  const secondary = {
    ...savedAssembly,
    organizer: { email: calendarId, self: true },
    attendees: [{ email: hostAddress, self: false }],
  };
  const wrongPrincipal = { ...secondary, organizer: { email: calendarId, self: false } };
  const wrongGuest = { ...secondary, attendees: [{ email: hostAddress, self: true }] };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const calendars = await call(calendarRead, { target: "calendars" });
      const calendar = (calendars.result!.calendars as { calendar: string }[])[0]!.calendar;
      const list = await call(calendarRead, { target: "events", calendar, ...windowAtIthaca });
      const event = (list.result!.events as { event: string }[])[0]!.event;
      const remove = { action: "delete", calendar, event, scope: "instance" };
      for (const name of ["organizer", "attendee", "locked"]) {
        expect(await call(calendarEvent, remove), "CALENDAR_SECONDARY_SELF_" + name).toMatchObject({
          ok: false,
          error: { reason: "event_ineligible" },
        });
      }
      expect(
        await call(calendarEvent, { ...remove, action: "update", location: "Hall" }),
        "CALENDAR_SECONDARY_RECEIPT",
      ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_calendars: { data: { calendars: [{ id: calendarId }] } },
        list_events: { data: { events: [secondary] } },
        get_event: [wrongPrincipal, wrongGuest, secondary, wrongGuest, secondary, secondary].map(
          (data) => ({ data }),
        ),
        update_event: { data: { ...wrongGuest, location: "Hall" } },
      },
    },
  );
  expect(cards).toHaveLength(2);
  expect(fake.callsOf("delete_event")).toHaveLength(0);
  expect(fake.callsOf("update_event")).toHaveLength(1);
}, 60000);

test("calendar refuses hidden RSVP audiences before approval, under lock and on confirmation", async () => {
  const cards: unknown[] = [];
  const restricted = { ...invitation, guestPermissions: { guestsCanSeeGuests: false } };
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const event = await calendarTargetHandle(call);
      const input = { ...rsvp, event, notification: "all" };
      for (const phase of ["initial", "locked"]) {
        expect(await call(calendarRespond, input), "CALENDAR_HIDDEN_GUESTS_" + phase).toMatchObject(
          { ok: false, error: { reason: "event_ineligible" } },
        );
      }
      expect(await call(calendarRespond, input), "CALENDAR_HIDDEN_RECEIPT").toMatchObject({
        ok: false,
        error: { code: "outcome_unknown" },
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
        list_events: { data: { events: [invitation] } },
        get_event: [restricted, invitation, restricted, invitation, invitation].map((data) => ({
          data,
        })),
        respond_to_event: {
          data: { ...acceptedReply, guestPermissions: restricted.guestPermissions },
        },
      },
    },
  );
  expect(cards).toHaveLength(2);
  expect(fake.callsOf("respond_to_event")).toHaveLength(1);
}, 60000);

test("calendar invitation requires policy coverage of the owner even when Google adds them", async () => {
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      expect(
        await call(calendarEvent, { ...createAssembly, attendees: [penelope] }),
        "CALENDAR_OWNER_POLICY",
      ).toMatchObject({ ok: false, error: { reason: "invitee_not_allowed" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy + '\n  calendar: {invite: ["penelope@example.com"]}',
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: { create_event: { data: invited } },
    },
  );
  expect(cards).toEqual([]);
  expect(fake.callsOf("create_event")).toHaveLength(0);
}, 60000);

test("calendar shows the exact prior and proposed RSVP before overwriting a comment", async () => {
  const cards: unknown[] = [];
  const original = {
    ...invitation,
    attendees: [
      { ...invitation.attendees[0], responseStatus: "declined", comment: "At dawn" },
      invitation.attendees[1],
    ],
  };
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const event = await calendarTargetHandle(call);
      expect(await call(calendarRespond, { ...rsvp, event })).toMatchObject({ ok: true });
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
        get_event: [original, original].map((data) => ({ data })),
        respond_to_event: { data: acceptedReply },
      },
    },
  );
  expect(cards, "CALENDAR_RSVP_BEFORE").toMatchObject([
    {
      payload: {
        previousResponse: "declined",
        previousComment: "At dawn",
        response: rsvp.response,
        comment: rsvp.comment,
      },
    },
  ]);
  expect(fake.callsOf("respond_to_event").map((c) => c.params.arguments)).toEqual([
    {
      eventId: invitation.id,
      responseStatus: rsvp.response,
      responseComment: rsvp.comment,
      notificationLevel: "NONE",
    },
  ]);
}, 60000);

test("calendar allows a fresh edit and cancellation after guest replies but stops a reply during approval", async () => {
  const accepted = {
    ...invited,
    location: "Pier",
    attendees: [invited.attendees[0], { email: penelope, responseStatus: "accepted" }],
  };
  const edited = { ...accepted, location: "Hall" };
  const declined = {
    ...edited,
    attendees: [edited.attendees[0], { email: penelope, responseStatus: "declined" }],
  };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, { ...createAssembly, attendees: [penelope] });
      expect(created.ok).toBe(true);
      const target = { calendar: "primary", scope: "instance", event: created.result!.event };
      expect(
        await call(calendarEvent, { ...target, action: "update", location: "Hall" }),
        "CALENDAR_AFTER_ACCEPT",
      ).toMatchObject({ ok: true, effect: "irreversible", admission: "card" });
      const cancel = () => call(calendarEvent, { ...target, action: "delete" });
      expect(await cancel(), "CALENDAR_DURING_DECLINE").toMatchObject({
        ok: false,
        error: { reason: "prepared_changed" },
      });
      expect(await cancel(), "CALENDAR_AFTER_DECLINE").toMatchObject({
        ok: true,
        admission: "card",
      });
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      scenario: {
        create_event: { data: invited },
        get_event: [accepted, accepted, edited, declined, declined, declined].map((data) => ({
          data,
        })),
        update_event: { data: edited },
        delete_event: { data: { id: invited.id, status: "cancelled" } },
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
    },
  );
  expect(cards).toHaveLength(4);
  expect(cards[1]).toMatchObject({
    payload: {
      before: { location: "Pier" },
      after: { location: "Hall" },
      previousAttendees: [hostAddress, penelope],
    },
  });
  const digests = cards.map((card) => GOOGLE_CALENDAR_APPROVAL_SCHEMA.parse(card).payload.snapshot);
  expect(digests[2]).not.toBe(digests[3]);
  expect(fake.callsOf("update_event").map((c) => c.params.arguments)).toEqual([
    { eventId: invited.id, location: "Hall", addGoogleMeetUrl: false, notificationLevel: "NONE" },
  ]);
  expect(fake.callsOf("delete_event")).toHaveLength(1);
}, 60000);

test("calendar refuses changed journal evidence during approval even when both Google reads agree", async () => {
  const changed = { ...savedAssembly, description: "At the pier" };
  let advance: (() => void) | undefined;
  let cards = 0;
  const { fake } = await hostedTurn(
    "pi",
    async (call, _bridge, app) => {
      const created = await call(calendarEvent, createAssembly);
      expect(created.ok).toBe(true);
      // Both the old and new receipts differ from today's event. Comparing
      // just the changed flag cannot detect this replacement.
      advance = () =>
        seedServingDb(app.db, (db) =>
          db
            .query(
              "UPDATE google_inverses SET inverse_json=json_set(inverse_json,'$.result.fingerprint',?)",
            )
            .run("b".repeat(64)),
        );
      expect(
        await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          location: "Hall",
        }),
        "CALENDAR_BASELINE_LOCK",
      ).toMatchObject({ ok: false, error: { reason: "prepared_changed" } });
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
        if (frame.type === "tool_approval_request") {
          cards++;
          advance?.();
        }
        return approveCalendar(frame);
      },
    },
  );
  expect(cards).toBe(2);
  expect(fake.callsOf("update_event")).toHaveLength(0);
}, 60000);
