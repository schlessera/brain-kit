/**
 * What listing scheduled tasks, and looking one up to cancel it, stays bounded
 * by: the page or the ID asked for, however many tasks the host keeps (#6971,
 * epic #4665). The statements are the ones the service executed, planned and
 * measured with what it bound, on a fresh database and on a populated one
 * upgraded through the migration that added the indexes.
 */
import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";

import { createUiDb } from "../src/db/client.js";
import { createPrincipal, type Principal } from "../src/db/principals.js";
import { createScheduleTools } from "../src/schedules/tools.js";
import { cronDefinition, PROMPT, scheduleFixture } from "./helpers/schedule-fixture.js";
import { queryPlan, recordStatements } from "./helpers/statement-recorder.js";
import { vmSteps } from "./helpers/vm-steps.js";

const MIGRATION = "148_schedule_task_pages.sql";
const INDEXES = [
  "schedule_tasks_state_listing",
  "schedule_tasks_creator_listing",
  "schedule_tasks_creator_state_listing",
];
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Row = Record<string, string | number | null>;
type Service = ReturnType<ReturnType<typeof scheduleFixture>["service"]>;
interface Task {
  id: string;
  creator: Principal;
  state: string;
  at: number;
  prompt?: string;
}

/**
 * A ledger holding one task the service really published, for the owner, and
 * `add`, which copies its proposal, approval and task into another state. Only
 * that first task has a definition file, so a service that starts later must
 * not find a copy that is active or still being published.
 */
async function ledger() {
  const f = scheduleFixture();
  cleanups.push(() => f.close());
  const service = f.service();
  const { proposal } = await service.propose(f.owner, {
    key: "ithaca-first",
    definition: cronDefinition(),
  });
  const { fingerprint } = proposal;
  await service.approve(f.owner, proposal.id, { fingerprint, decision: "approve" });
  const { task: first } = await service.publish(f.owner, { proposalId: proposal.id });
  const only = (table: string) => f.db.query(`SELECT * FROM ${table}`).get() as Row;
  const published = {
    proposal: only("schedule_proposals"),
    approval: only("schedule_approvals"),
    task: only("schedule_tasks"),
  };
  const insert = (table: string, row: Row) => {
    const columns = Object.keys(row);
    const marks = columns.map(() => "?").join(", ");
    const sql = `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${marks})`;
    f.db.query(sql).run(...Object.values(row));
  };
  const add = ({ id, creator, state, at, prompt }: Task) => {
    const proposalId = `proposal_${id}`,
      approvalId = `approval_${id}`;
    const definition = prompt
      ? JSON.stringify({ ...JSON.parse(published.task.definition_json as string), prompt })
      : published.task.definition_json!;
    insert("schedule_proposals", {
      ...published.proposal,
      id: proposalId,
      task_id: id,
      principal_id: creator.id,
      request_key: id,
    });
    insert("schedule_approvals", {
      ...published.approval,
      id: approvalId,
      proposal_id: proposalId,
    });
    insert("schedule_tasks", {
      ...published.task,
      id,
      proposal_id: proposalId,
      approval_id: approvalId,
      creator_principal_id: creator.id,
      definition_json: definition,
      created_at: at,
      state,
      blocked_reason: state === "paused" ? "definition_drift" : null,
      publication: state === "publishing" ? "pending" : "published",
      cancelled_at: state === "cancelled" ? at : null,
    });
  };
  return { f, service, first, add };
}

const schema = (db: Database) =>
  db.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
/** Every stored task, and the page its table starts on: another one means the table was rebuilt. */
const tasks = (db: Database) => [
  db.query("SELECT rootpage FROM sqlite_master WHERE name = 'schedule_tasks'").get(),
  db.query("SELECT rowid, * FROM schedule_tasks ORDER BY rowid").all(),
];

/** The ledger's database opened again, as it is or stripped of the migration, which then runs. */
function opened(kind: "fresh" | "upgraded", f: ReturnType<typeof scheduleFixture>): Database {
  const before = tasks(f.db);
  if (kind === "upgraded") {
    for (const index of INDEXES) f.db.run(`DROP INDEX ${index}`);
    f.db.query("DELETE FROM _migrations WHERE filename = ?").run(MIGRATION);
  }
  const db = createUiDb(f.dbPath);
  cleanups.push(async () => {
    await f.closeServices();
    db.close();
  });
  const fresh = createUiDb(":memory:");
  cleanups.push(() => fresh.close());
  expect(schema(db), "UPGRADE_MATCHES_A_FRESH_SCHEMA").toEqual(schema(fresh));
  expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(tasks(db), "MIGRATION_LEAVES_THE_TASKS_IN_PLACE").toEqual(before);
  return db;
}

/** Each way to list: who asks, what for, and the index and equalities its page seeks by. */
const LISTINGS = [
  ["owner", {}, "schedule_tasks_listing", ""],
  ["owner", { state: "completed" }, "schedule_tasks_state_listing", "state=? AND "],
  ["agent", {}, "schedule_tasks_creator_listing", "creator_principal_id=? AND "],
  [
    "agent",
    { state: "completed" },
    "schedule_tasks_creator_state_listing",
    "creator_principal_id=? AND state=? AND ",
  ],
] as const;

/**
 * The same page of every listing and the same lookups, in a ledger with
 * `history` tasks before, among and after them for each reason to pass one by.
 */
async function grown(kind: "fresh" | "upgraded", history: number) {
  const { f, service: earlier, first, add } = await ledger();
  const start = f.clock.now;
  const voyage = (id: string, at: number) =>
    add({ id, creator: f.agent, state: "completed", at: start + at });
  // Pairs share their creation time, and the owner's first page ends inside one.
  voyage("task_voyage_b", 1);
  voyage("task_voyage_a", 1);
  voyage("task_voyage_d", 2);
  voyage("task_voyage_c", 2);
  f.clock.now = start + 5 * HOUR;
  const cursors: string[] = [];
  for (const [viewer, query] of LISTINGS)
    cursors.push((await earlier.list(f[viewer], { ...query, limit: "2" })).nextCursor!);
  const block = (name: string, creator: Principal, state: string, at: number) => {
    for (let i = 0; i < history; i++)
      add({ id: `task_${name}_${i}`, creator, state, at: start + at + i });
  };
  f.db.transaction(() => {
    // Another creator's tasks, then other states, lead every filtered page.
    block("foreign", f.owner, "expired", -3 * DAY);
    block("ended", f.agent, "expired", -2 * DAY);
    // What the cursor is past, then what follows its page.
    block("passed", f.agent, "completed", -1 * DAY);
    block("among", f.owner, "expired", HOUR);
    block("later", f.agent, "completed", 2 * HOUR);
  })();
  const db = opened(kind, f);
  const recorder = recordStatements(db);
  const service = f.service({}, { db: recorder.db });
  await service.ready;
  /** The one statement on the tasks `work` ran. */
  const candidates = async (work: () => Promise<unknown>) => {
    const from = recorder.statements.length;
    await work();
    const ran = recorder.statements.slice(from);
    const read = ran.filter(({ sql }) => /\bFROM schedule_tasks\b/.test(sql));
    expect(read, "ONE_CANDIDATE_READ").toHaveLength(1);
    const { steps } = vmSteps(db, read)[0]!;
    return { rows: read[0]!.rows, plan: queryPlan(db, read[0]!), steps };
  };
  return { f, recorder, service, first, cursors, candidates };
}

for (const kind of ["fresh", "upgraded"] as const) {
  test(`${kind}: a page reads its own rows and one more, whatever surrounds it (#6971)`, async () => {
    const read = async (history: number) => {
      const { f, service, cursors, candidates } = await grown(kind, history);
      const found = [];
      for (const [at, [viewer, query]] of LISTINGS.entries())
        for (const cursor of [undefined, cursors[at]!])
          found.push(
            await candidates(() => service.list(f[viewer], { ...query, cursor, limit: "2" })),
          );
      return found;
    };
    const small = await read(3);
    expect(
      small.map(({ rows }) => rows),
      "PAGE_AND_ONE_MORE_ROW",
    ).toEqual(small.map(() => 3));
    expect(
      small.map(({ plan }) => plan),
      "PAGE_SEEKS_BY_ITS_FILTERS_AND_CURSOR",
    ).toEqual(
      LISTINGS.flatMap(([, , index, filters]) => [
        [`SEARCH schedule_tasks USING INDEX ${index} (${filters}created_at<?)`],
        [
          `SEARCH schedule_tasks USING INDEX ${index} (${filters}(created_at,id)>(?,?) AND created_at<?)`,
        ],
      ]),
    );
    expect(await read(300), "OTHER_TASKS_ADD_NO_PAGE_WORK").toEqual(small);
  });

  test(`${kind}: an ID is one primary-key lookup, found, hidden or absent (#6971)`, async () => {
    const read = async (history: number) => {
      const { f, recorder, service, first, candidates } = await grown(kind, history);
      const lookups = [];
      for (const viewer of ["owner", "agent"] as const)
        for (const id of ["task_voyage_a", first.id, "task_calypso"])
          for (const state of [undefined, "completed"])
            lookups.push(await candidates(() => service.list(f[viewer], { id, state })));
      // A cancellation reads its preview the same way, and refuses what it cannot see.
      const tools = createScheduleTools(recorder.db, service);
      for (const id of [first.id, "task_calypso"])
        lookups.push(
          await candidates(async () => {
            const answer = await tools.call(
              {
                principalId: f.agent.id,
                voice: false,
                clientTimeZone: undefined,
                toolName: (name) => name,
                requestPermission: () => Promise.reject(new Error("no card was expected")),
                answered: () => undefined,
                confirmAuthority: () => Promise.resolve(),
              },
              { tool: "cancel_scheduled_task", input: { id, key: "cancel-01" } },
            );
            expect(answer, "UNSEEN_TASK_NOT_FOUND").toEqual({
              ok: false,
              error: { code: "not_found", message: "No such scheduled task." },
            });
          }),
        );
      return lookups;
    };
    const small = await read(3);
    // The owner finds the agent's completed task and its own active one. The
    // agent finds only its own, and neither of its cancellations finds a task.
    expect(
      small.map(({ rows }) => rows),
      "ONLY_A_VISIBLE_MATCH_IS_READ",
    ).toEqual([1, 1, 1, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0]);
    expect(
      small.map(({ plan }) => plan),
      "ID_SEEKS_THE_PRIMARY_KEY",
    ).toEqual(
      small.map(() => [
        "SEARCH schedule_tasks USING INDEX sqlite_autoindex_schedule_tasks_1 (id=?)",
      ]),
    );
    expect(await read(300), "OTHER_TASKS_ADD_NO_LOOKUP_WORK").toEqual(small);
  });
}

/**
 * The tasks a listing answered with before #6971: every match, then those by
 * `creator`, the only one its viewer sees, or by anyone when that is null.
 */
function everyMatch(
  db: Database,
  creator: string | null,
  cutoff: number,
  { state = null, id = null }: { state?: string | null; id?: string | null },
): string[] {
  const rows = db
    .query(
      `SELECT * FROM schedule_tasks WHERE created_at <= ?
         AND (? IS NULL OR state = ?) AND (? IS NULL OR id = ?)
       ORDER BY created_at, id`,
    )
    .all(cutoff, state, state, id, id) as Array<{ id: string; creator_principal_id: string }>;
  const visible = rows.filter((row) => creator === null || row.creator_principal_id === creator);
  return visible.map((row) => row.id);
}

/** Every page of a listing, followed by its cursors; `between` runs after the first. */
async function pages(
  service: Service,
  viewer: Principal,
  query: { state?: string; limit: string },
  between: () => void = () => {},
) {
  const answered: Array<Awaited<ReturnType<Service["list"]>>> = [];
  let cursor: string | undefined;
  do {
    const page = await service.list(viewer, { ...query, cursor });
    if (answered.push(page) === 1) between();
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return answered;
}
const ids = (page: { tasks: Array<{ id: string }> }) => page.tasks.map((task) => task.id);

const STATES = ["publishing", "active", "paused", "cancelled", "completed", "failed", "expired"];

test("every viewer, state, ID and page size gets the tasks it got before, in the same pages (#6971)", async () => {
  const { f, service, add } = await ledger();
  const eumaeus = createPrincipal(f.db, {
    authMethod: "delegated",
    label: "Eumaeus agent",
    createdBy: f.owner.id,
    ttlSeconds: 3600 * 24 * 365,
  });
  const start = f.clock.now;
  const creators = [f.owner, f.agent, eumaeus];
  // IDs run against both creation time and insertion, and every time is shared.
  // Eumaeus has made tasks in two states only.
  f.db.transaction(() => {
    for (let n = 0; n < 63; n++) {
      const creator = creators[n % 3]!;
      const state = STATES[Math.floor(n / 3) % (creator === eumaeus ? 2 : STATES.length)]!;
      const id = `task_${String((n * 37) % 101).padStart(3, "0")}`;
      add({ id, creator, state, at: start + ((n * 5) % 11) });
    }
  })();
  // One task is made at the very moment the first listing asks, one just after it.
  f.clock.now = start + 20;
  add({ id: "task_now", creator: f.agent, state: "active", at: f.clock.now });
  add({ id: "task_ahead", creator: f.agent, state: "active", at: f.clock.now + 1 });
  const viewers: Array<[string, Principal, string | null]> = [
    ["owner", f.owner, null],
    ["agent", f.agent, f.agent.id],
    ["eumaeus", eumaeus, eumaeus.id],
  ];
  let made = 0;
  const compared: number[] = [];
  for (const [name, viewer, creator] of viewers)
    for (const state of [undefined, ...STATES])
      for (const limit of [2, 7]) {
        const expected = everyMatch(f.db, creator, f.clock.now, { state });
        compared.push(expected.length);
        const chunks = [expected.slice(0, limit)];
        for (let at = limit; at < expected.length; at += limit)
          chunks.push(expected.slice(at, at + limit));
        const answered = await pages(service, viewer, { state, limit: String(limit) }, () => {
          // Made after the first page was asked for, so no later page shows it.
          f.clock.now += 1;
          const id = `task_new_${made++}`;
          add({ id, creator: viewer, state: state ?? "failed", at: f.clock.now });
        });
        expect(answered.map(ids), `SAME_PAGES ${name} ${state} by ${limit}`).toEqual(chunks);
      }
  // The comparison met empty listings, whole final pages and long ones.
  expect(compared).toContain(0);
  expect(Math.max(...compared)).toBeGreaterThan(60);

  const all = (await pages(service, f.owner, { limit: "100" })).flatMap((page) => page.tasks);
  for (const [name, viewer, creator] of viewers)
    for (const id of ["task_000", "task_037", "task_074", "task_010", "task_now", "task_calypso"])
      for (const state of [undefined, "publishing", "active", "expired"]) {
        const found = await service.list(viewer, { id, state });
        const expected = everyMatch(f.db, creator, f.clock.now, { state, id });
        expect(found, `SAME_LOOKUP ${name} ${id} ${state}`).toEqual({
          ok: true,
          tasks: all.filter((task) => expected.includes(task.id)),
          nextCursor: null,
        });
      }
});

test("pages cut short by the response limit still add up to every task (#6971)", async () => {
  const { f, service, first, add } = await ledger();
  const prompt = `${PROMPT} ${"Ithaca ".repeat(2300)}`.slice(0, 16_200);
  for (let n = 0; n < 40; n++)
    add({
      id: `task_${String((n * 7) % 40).padStart(2, "0")}`,
      creator: f.agent,
      state: "completed",
      at: f.clock.now + 1 + (n % 3),
      prompt,
    });
  f.clock.now += 10;
  for (const [viewer, creator] of [
    [f.owner, null],
    [f.agent, f.agent.id],
  ] as const) {
    const expected = everyMatch(f.db, creator, f.clock.now, {});
    expect(expected.includes(first.id)).toBe(creator === null);
    const answered = await pages(service, viewer, { limit: "100" });
    expect(answered.length, "CUT_BY_SIZE_NOT_COUNT").toBe(2);
    for (const page of answered)
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(512 * 1024);
    expect(answered.flatMap(ids), "NO_TASK_LOST_OR_REPEATED").toEqual(expected);
  }
});
