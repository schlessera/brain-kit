import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { cleanup, makeTempBrain, runCli } from "../../core/tests/cli-harness";
import { runCliInProcess } from "../../core/tests/cli-in-process-runner";
import { parseFrontmatter } from "@schlessera/brain/module";

const dir = "voyage/roles",
  prefix = dir + "/ithaca/",
  status = prefix + "status.md",
  prep = prefix + "interview-prep.md",
  focus = "me/priorities.md",
  pipeline = dir + "/_index.md";
const link = "[[voyage/roles/ithaca/status]]";
const on = "2026-07-12";
const scheduled = {
  id: "mast",
  kind: "scheduled",
  on,
  opportunity: "ithaca",
  roundId: "watch",
  round: "Watch",
  startsAt: "2026-07-16T19:30:00+03:00",
  timeZone: "Europe/Athens",
  contact: { name: "Penelope", role: "Steward" },
  format: "Video, 25 minutes",
};
const prose = "Odysseus keeps the sail notes,  even after a call.\n";
const history = "- 2026-07-05: Requested a return to Ithaca.";
const doc = (type: string, body: string, extra = "") =>
  "---\ntype: " +
  type +
  "\ntitle: Voyage\nstatus: active\ncreated: 2026-07-01\nupdated: '2026-07-05' # retain\n" +
  extra +
  "---\n\n" +
  body;
const statusText = doc(
  "opportunity",
  "## Timeline\n\n" +
    history +
    "\n\n## Contacts\n\n| Name | Role | Relationship | Notes |\n|---|---|---|---|\n\n## Notes\n\n" +
    prose,
  "stage: applied\n",
);
const priority = "- " + link + " — Waiting to hear back.";
let root: string;
function write(path: string, raw: string) {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, raw);
}
function brain() {
  root = makeTempBrain({ empty: true });
  write(
    "brain.config.json",
    JSON.stringify({
      modules: {
        "@schlessera/brain-module-jobs": {
          criteria: "voyage/criteria.md",
          opportunitiesDir: "voyage/other",
        },
      },
      taxonomy: { types: { opportunity: { dir } }, canonical: { currentFocus: focus } },
    }),
  );
  write(status, statusText);
  write(dir + "/pylos/status.md", statusText);
  write(focus, doc("context", "## Priorities\n\n" + priority + "\n- Keep the weaving ledger.\n"));
  write(prefix + "research.md", doc("opportunity", prose));
}
afterEach(() => cleanup(root));
const raw = (path: string) => readFileSync(join(root, path), "utf8");
const fields = (path: string) => parseFrontmatter(raw(path)).data;
const day = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : v);
function snapshot(dir = root): Record<string, [string, bigint]> {
  const files: Record<string, [string, bigint]> = {};
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, item.name);
    if (item.isDirectory()) Object.assign(files, snapshot(file));
    if (item.isFile())
      files[file] = [readFileSync(file, "utf8"), statSync(file, { bigint: true }).mtimeNs];
  }
  return files;
}
async function cli(event: object, token?: string, code = 0, run = runCliInProcess) {
  const mode = token ? ["--apply", "--expect-preview", token] : ["--dry-run"];
  const r = await run(root, [
    "jobs",
    "lifecycle",
    "--input",
    JSON.stringify(event),
    ...mode,
    "--json",
  ]);
  expect(r.code, r.stderr + " " + r.stdout).toBe(code);
  return JSON.parse(r.stdout);
}
async function apply(event: object) {
  const before = snapshot();
  const plan = await cli(event);
  expect(plan.status).toBe("preview");
  expect(plan.previewToken).toMatch(/^[a-f0-9]{64}$/);
  expect(snapshot()).toEqual(before);
  const result = await cli(event, plan.previewToken);
  expect(result.status).toBe("applied");
  expect(result.applied).toEqual(plan.paths);
  const after = snapshot();
  expect((await cli(event, plan.previewToken)).applied).toEqual([]);
  expect(snapshot()).toEqual(after);
  return result;
}
test("scheduled preview and apply coordinate the configured focus, contacts, prep and pipeline", async () => {
  brain();
  const before = snapshot();
  const plan = await cli(scheduled, undefined, 0, runCli);
  expect(snapshot()).toEqual(before);
  expect((await cli(scheduled, plan.previewToken, 0, runCli)).applied.sort()).toEqual(
    [status, prep, focus, pipeline].sort(),
  );
  expect(fields(status).stage).toBe("interviewing");
  expect(raw(status)).toContain("| Penelope | Steward |");
  expect(raw(status)).toContain("updated: '2026-07-12' # retain");
  expect(raw(status)).toContain("ithaca/interview-prep");
  expect(day(fields(prep).deadline)).toBe("2026-07-16");
  expect(raw(prep)).toContain("ithaca/research");
  expect(raw(focus)).toContain("Keep the weaving ledger.");
  for (const path of [status, prep, focus, pipeline])
    expect(raw(path)).toContain("Watch with Penelope, 2026-07-16T19:30:00+03:00 (Europe/Athens)");
  expect(raw(pipeline)).toContain("[[voyage/roles/pylos/status]]");
  expect(raw(dir + "/pylos/status.md")).toBe(statusText);
});
test("rebooking retains history and cancelling one of two rounds retains its reason", async () => {
  brain();
  write(prep, doc("opportunity", prose));
  await apply(scheduled);
  await apply({
    ...scheduled,
    id: "move-watch",
    kind: "rebooked",
    startsAt: "2026-07-17T19:30:00+03:00",
  });
  expect(raw(prep)).toContain("2026-07-16T19:30");
  await apply({
    ...scheduled,
    id: "loom",
    roundId: "loom",
    round: "Loom",
    startsAt: "2026-07-18T07:30:00+03:00",
  });
  expect(day(fields(status).deadline)).toBe("2026-07-17");
  await apply({
    id: "cancel-watch",
    kind: "cancelled",
    opportunity: "ithaca",
    on,
    roundId: "watch",
    reason: "The loom takes priority",
    resumeStage: "applied",
  });
  expect(raw(status)).toContain("The loom takes priority");
  expect(raw(status)).toContain(history);
  expect(raw(status).match(/\| Penelope \|/g)).toHaveLength(1);
  expect(raw(prep)).toContain(prose);
  expect(raw(prep)).toContain("2026-07-17T19:30");
  for (const p of [status, prep]) expect(day(fields(p).deadline)).toBe("2026-07-18");
  for (const p of [focus, pipeline]) expect(raw(p)).toContain("Loom with Penelope");
  await apply({
    id: "cancel-loom",
    kind: "cancelled",
    opportunity: "ithaca",
    on,
    roundId: "loom",
    reason: "Departure postponed",
    resumeStage: "applied",
  });
  expect(fields(status).stage).toBe("applied");
  expect(fields(prep).deadline).toBeUndefined();
  expect(raw(focus)).not.toContain(link);
});
test("offer and closure retire sibling deadlines without losing authored bytes", async () => {
  brain();
  await apply(scheduled);
  write(prefix + "questions.md", doc("opportunity", prose, "deadline: 2026-07-20\n"));
  await apply({
    id: "offer",
    kind: "offer",
    opportunity: "ithaca",
    on,
    nextStep: "Read the charter",
    deadline: "2026-07-26",
  });
  for (const p of [status, focus, pipeline]) expect(raw(p)).toContain("Read the charter");
  for (const p of [prep, prefix + "questions.md"]) expect(fields(p).deadline).toBeUndefined();
  expect(raw(prefix + "questions.md")).toContain(prose);
  expect(raw(prefix + "questions.md")).toContain("2026-07-20");
  await apply({
    id: "close",
    kind: "closed",
    opportunity: "ithaca",
    on,
    reason: "Charter declined",
  });
  expect(fields(status)).toMatchObject({
    stage: "closed",
    relevance: "historical",
    closed_reason: "Charter declined",
  });
  expect(fields(status).next_step).toBeUndefined();
  expect(fields(status).deadline).toBeUndefined();
  expect(raw(status)).toContain(history);
  expect(raw(focus)).not.toContain(link);
  expect(raw(pipeline)).toContain(link + " | closed |");
});
test("ambiguous current focus refuses without touching any file", async () => {
  brain();
  write(focus, raw(focus) + priority + "\n");
  const before = snapshot();
  expect(await cli(scheduled, undefined, 1)).toMatchObject({
    status: "refused",
    reason: "ambiguous-focus",
  });
  expect(snapshot()).toEqual(before);
});

for (const [name, event] of Object.entries({
  "missing timezone": { ...scheduled, timeZone: undefined },
  "missing contact": { ...scheduled, contact: { name: "Penelope" } },
  "missing round": { ...scheduled, round: undefined },
  "missing format": { ...scheduled, format: " " },
  "unknown target": { ...scheduled, opportunity: "sparta" },
  "unsafe target": { ...scheduled, opportunity: "../pylos" },
  "offset disagrees with zone": { ...scheduled, timeZone: "UTC" },
  "same clock but wrong local day": {
    ...scheduled,
    startsAt: "2026-07-18T07:30:00+14:00",
    timeZone: "Pacific/Honolulu",
  },
  "unknown timezone": { ...scheduled, timeZone: "Ithaca/Palace" },
  "unknown rebooking": { ...scheduled, kind: "rebooked" },
  "unknown cancellation": {
    id: "sail",
    opportunity: "ithaca",
    kind: "cancelled",
    roundId: "watch",
    on,
    resumeStage: "applied",
    reason: "Delayed",
  },
  "missing close reason": { id: "close", opportunity: "ithaca", kind: "closed", on },
  "deadline without offer step": {
    id: "offer",
    opportunity: "ithaca",
    kind: "offer",
    on,
    nextStep: null,
    deadline: "2026-07-28",
  },
  "control in contact": { ...scheduled, contact: { name: "Mentor\n## Notes", role: "Steward" } },
})) {
  test(name + " is refused before writing", async () => {
    brain();
    const before = snapshot();
    expect(await cli(event, undefined, 1)).toMatchObject({ status: "refused", applied: [] });
    expect(snapshot()).toEqual(before);
  });
}

for (const [name, damage] of Object.entries({
  "duplicate target": () => write(dir + "/Ithaca/status.md", statusText),
  "missing canonical focus": () => unlinkSync(join(root, focus)),
  "no linked priority": () => write(focus, raw(focus).replace(priority, "- Weaving")),
  "quoted priority": () => write(focus, raw(focus).replace(priority, "~~~\n" + priority + "\n~~~")),
  "mixed focus link spellings": () =>
    write(focus, raw(focus) + "- [[voyage/roles/ithaca]] — Waiting to hear back.\n"),
  "unrelated text on priority": () =>
    write(focus, raw(focus).replace(priority, priority + " Preserve this remark.")),
  "status alias in focus": () =>
    write(focus, raw(focus) + "- [[voyage/roles/ithaca/status.md|Ithaca]]\n"),
  "earlier event than latest update": () =>
    write(status, statusText.replace("2026-07-05", "2026-07-13")),
  "deadline without a tracked call": () =>
    write(prep, doc("opportunity", prose, "deadline: 2026-07-18\n")),
  "unknown prep format": () => write(prep, doc("opportunity", "## The call\n\nWatch at noon.\n")),
  "malformed next step": () =>
    write(status, statusText.replace("stage: applied", "stage: applied\nnext_step: [watch]")),
  "incomplete pipeline source": () => write(dir + "/pylos/status.md", "---\nstage: applied\n"),
  "generated focus": () =>
    write(
      focus,
      raw(focus).replace(
        priority,
        "<!-- brain:generated:priorities -->\n\n" +
          priority +
          "\n\n<!-- /brain:generated:priorities -->",
      ),
    ),
  "malformed contacts": () => write(status, raw(status).replace("Relationship", "Extra")),
  "duplicate timeline": () => write(status, raw(status) + "\n## Timeline\n"),
  "malformed calls": () =>
    write(prep, doc("opportunity", "## Upcoming calls\n\n- Watch, perhaps.\n")),
  "unclosed Markdown fence": () => write(status, raw(status) + "\n~~~\n"),
  "malformed pipeline": () => write(pipeline, doc("index", "", "registry: { columns: [] }\n")),
  "malformed status": () =>
    write(status, raw(status).replace("stage: applied", "stage: [applied]")),
  "prep symlink": () => symlinkSync(join(root, focus), join(root, prep)),
  "pipeline symlink": () => symlinkSync(join(root, focus), join(root, pipeline)),
  "focus symlink": () => {
    unlinkSync(join(root, focus));
    symlinkSync(join(root, status), join(root, focus));
  },
})) {
  test(name + " prevents a partial projection", async () => {
    brain();
    damage();
    const before = snapshot();
    const res = await cli(scheduled, undefined, 1);
    expect(res).toMatchObject({ status: "refused", applied: [] });
    if (name === "malformed status") {
      expect(res).toMatchObject({ reason: "invalid-stage", path: status });
    }
    expect(snapshot()).toEqual(before);
  });
}

for (const path of [status, focus, "brain.config.json", dir + "/pylos/status.md", prep, pipeline]) {
  test("preview binds " + path, async () => {
    brain();
    const { previewToken } = await cli(scheduled);
    write(
      path,
      [prep, pipeline].includes(path)
        ? doc(path === pipeline ? "index" : "opportunity", prose)
        : raw(path) + "\n",
    );
    const before = snapshot();
    expect(await cli(scheduled, previewToken, 1)).toMatchObject({
      status: "refused",
      reason: "stale-preview",
      applied: [],
    });
    expect(snapshot()).toEqual(before);
  });
}

test("a later save stops publication and reports the exact completed prefix", async () => {
  brain();
  const plan = await cli(scheduled);
  const real = fs.renameSync;
  let edited = false;
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    real(from, to);
    if (to === join(root, plan.paths[0]) && !edited) {
      edited = true;
      write(status, statusText + "Owner edit.\n");
    }
  });
  try {
    expect(await cli(scheduled, plan.previewToken, 1)).toMatchObject({
      status: "interrupted",
      reason: "stale-source",
      path: status,
      applied: [plan.paths[0]],
    });
    expect(edited).toBe(true);
    expect(raw(status)).toBe(statusText + "Owner edit.\n");
    expect(raw(plan.paths[0])).toContain("Watch with Penelope");
    for (const path of [prep, pipeline]) expect(fs.existsSync(join(root, path))).toBe(false);
  } finally {
    spy.mockRestore();
  }
});

test("advisory mapping without a key is unclear and cannot apply", async () => {
  brain();
  const before = snapshot();
  const mapped = await runCliInProcess(root, [
    "jobs",
    "lifecycle",
    "--map",
    "No new Ithaca booking",
    "--json",
  ]);
  expect(mapped.code, mapped.stderr).toBe(0);
  expect(JSON.parse(mapped.stdout)).toEqual({
    status: "suggestion",
    kind: "unclear",
    opportunity: "unclear",
  });
  const mixed = await runCliInProcess(root, [
    "jobs",
    "lifecycle",
    "--map",
    "Ithaca",
    "--apply",
    "--json",
  ]);
  expect(mixed.code).toBe(1);
  expect(snapshot()).toEqual(before);
});

test("conflicting event id and duplicate round are refused independently of a later valid round", async () => {
  brain();
  await apply(scheduled);
  const before = snapshot();
  for (const event of [
    { ...scheduled, round: "Sail" },
    { ...scheduled, id: "repeat" },
  ])
    expect((await cli(event, undefined, 1)).status).toBe("refused");
  expect(snapshot()).toEqual(before);
  await apply({
    ...scheduled,
    id: "sail",
    roundId: "sail",
    round: "Sail",
    startsAt: "2026-07-18T08:30:00+03:00",
  });
  expect(raw(prep)).toContain("Sail with Penelope");
});

test("configured module directory works without a taxonomy override", async () => {
  brain();
  const config = JSON.parse(raw("brain.config.json"));
  delete config.taxonomy.types;
  config.modules["@schlessera/brain-module-jobs"].opportunitiesDir = dir;
  write("brain.config.json", JSON.stringify(config));
  const notes = doc("opportunity", prose);
  write(prep, notes);
  await apply({
    kind: "offer",
    id: "charter",
    opportunity: "ithaca",
    on,
    nextStep: null,
    deadline: null,
  });
  expect(raw(prep)).toBe(notes);
  expect(fields(status).stage).toBe("offer");
  expect(raw(focus)).toContain("Offer received, next step unknown");
  expect(raw(pipeline)).toContain(link + " | offer |");
});

test("mapping sends just the two choices and accepts a negative answer without editing", async () => {
  brain();
  const before = snapshot();
  const message = "No new Ithaca booking";
  const saved = Object.getOwnPropertyDescriptor(globalThis, "fetch")!;
  const requests: {
    model: string;
    state: unknown;
    questions: Record<string, { criteria: Record<string, string> }>;
  }[] = [];
  Object.defineProperty(globalThis, "fetch", {
    ...saved,
    value: async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      requests.push(request);
      const answers = Object.fromEntries(
        Object.keys(request.questions).map((id) => [
          id,
          {
            type: "choice",
            choice: "none",
            confidence: 1,
            probabilities: Object.fromEntries(
              Object.keys(request.questions[id].criteria).map((option) => [
                option,
                Number(option === "none"),
              ]),
            ),
          },
        ]),
      );
      return Response.json({ model: "jev-1.13.0", answers });
    },
  });
  try {
    const mapped = await runCliInProcess(root, ["jobs", "lifecycle", "--map", message, "--json"], {
      TYPESAFE_API_KEY: "fixture",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0].model).toBe("jev-1.13.0");
    expect(requests[0].state).toEqual({ message, targets: ["ithaca", "pylos"] });
    expect(Object.keys(requests[0].questions)).toEqual(["kind", "opportunity"]);
    expect(mapped.code).toBe(0);
    expect(JSON.parse(mapped.stdout)).toEqual({
      status: "suggestion",
      kind: "none",
      opportunity: "none",
    });
    expect(snapshot()).toEqual(before);
  } finally {
    Object.defineProperty(globalThis, "fetch", saved);
  }
});

// --- F1: Past calls archive neutrally without blocking later rounds or late updates ---

test("scheduling round 2 after round 1 passed archives round 1 neutrally and promotes round 2", async () => {
  brain();
  await apply({
    ...scheduled,
    id: "r1",
    roundId: "r1",
    round: "Screen",
    startsAt: "2026-07-14T10:00:00Z",
    timeZone: "UTC",
  });
  await apply({
    ...scheduled,
    id: "r2",
    on: "2026-07-15",
    roundId: "r2",
    round: "Panel",
    startsAt: "2026-07-18T14:00:00Z",
    timeZone: "UTC",
  });
  expect(fields(status).stage).toBe("interviewing");
  expect(day(fields(status).deadline)).toBe("2026-07-18");
  expect(day(fields(prep).deadline)).toBe("2026-07-18");
  for (const p of [status, prep, focus, pipeline])
    expect(raw(p)).toContain("Panel with Penelope, 2026-07-18T14:00:00Z (UTC)");
  expect(raw(prep)).toContain(
    "- 2026-07-15 passed [r1] Screen with Penelope, 2026-07-14T10:00:00Z (UTC); Video, 25 minutes (outcome not recorded)",
  );
  expect(raw(prep)).not.toMatch(/\bheld\b|\bcompleted\b/i);
  const upcoming = raw(prep).split("## Upcoming calls")[1]!.split("## ")[0]!;
  expect(upcoming).not.toContain("[r1]");
  expect(upcoming).toContain("[r2]");
});

test("cancelling round 2 after round 1 passed applies resumeStage and archives both", async () => {
  brain();
  await apply({
    ...scheduled,
    id: "r1",
    roundId: "r1",
    round: "Screen",
    startsAt: "2026-07-14T10:00:00Z",
    timeZone: "UTC",
  });
  await apply({
    ...scheduled,
    id: "r2",
    roundId: "r2",
    round: "Panel",
    startsAt: "2026-07-18T14:00:00Z",
    timeZone: "UTC",
  });
  await apply({
    id: "cancel-r2",
    kind: "cancelled",
    opportunity: "ithaca",
    on: "2026-07-15",
    roundId: "r2",
    reason: "Panel called off",
    resumeStage: "screening",
  });
  expect(fields(status).stage).toBe("screening");
  expect(fields(status).deadline).toBeUndefined();
  expect(fields(prep).deadline).toBeUndefined();
  expect(raw(focus)).not.toContain(link);
  expect(raw(prep)).toContain("2026-07-15 cancelled [r2]");
  expect(raw(prep)).toContain("2026-07-15 passed [r1]");
  expect(raw(prep)).toContain("(outcome not recorded)");
});

test("late cancellation and late rebooking of a passed round still succeed, same-day stays upcoming, new past call refuses", async () => {
  brain();
  await apply({
    ...scheduled,
    id: "r1",
    roundId: "r1",
    round: "Screen",
    startsAt: "2026-07-14T10:00:00Z",
    timeZone: "UTC",
  });
  // Same-day call stays upcoming when booking round 2 on 2026-07-14.
  await apply({
    ...scheduled,
    id: "r2",
    on: "2026-07-14",
    roundId: "r2",
    round: "Panel",
    startsAt: "2026-07-18T10:00:00Z",
    timeZone: "UTC",
  });
  expect(day(fields(status).deadline)).toBe("2026-07-14");
  const upcomingSameDay = raw(prep).split("## Upcoming calls")[1]!.split("## ")[0]!;
  expect(upcomingSameDay).toContain("[r1]");
  expect(upcomingSameDay).toContain("[r2]");

  // A new past call is still refused with no writes.
  const beforePast = snapshot();
  expect(
    await cli(
      {
        ...scheduled,
        id: "r3-past",
        on: "2026-07-15",
        roundId: "r3",
        round: "Past",
        startsAt: "2026-07-13T10:00:00Z",
        timeZone: "UTC",
      },
      undefined,
      1,
    ),
  ).toMatchObject({ status: "refused", reason: "past-call", applied: [] });
  expect(snapshot()).toEqual(beforePast);

  // Late rebooking of passed round r1 succeeds on 2026-07-15.
  await apply({
    ...scheduled,
    id: "rebook-r1",
    kind: "rebooked",
    on: "2026-07-15",
    roundId: "r1",
    round: "Screen",
    startsAt: "2026-07-19T10:00:00Z",
    timeZone: "UTC",
  });
  expect(day(fields(status).deadline)).toBe("2026-07-18");
  expect(raw(prep)).toContain("2026-07-15 rebooked [r1]");

  // Late cancellation of a passed round directly succeeds.
  cleanup(root);
  brain();
  await apply({
    ...scheduled,
    id: "r1",
    roundId: "r1",
    round: "Screen",
    startsAt: "2026-07-14T10:00:00Z",
    timeZone: "UTC",
  });
  await apply({
    id: "late-cancel",
    kind: "cancelled",
    opportunity: "ithaca",
    on: "2026-07-15",
    roundId: "r1",
    reason: "Interviewer unavailable",
    resumeStage: "applied",
  });
  expect(fields(status).stage).toBe("applied");
  expect(raw(prep)).toContain("2026-07-15 cancelled [r1]");
});

// --- F2: Safe focus handling after cancellation (no auto-restore, no-op removal, strict link check) ---

test("closing after final cancellation succeeds with focus bytes and updated unchanged", async () => {
  brain();
  await apply(scheduled);
  await apply({
    id: "cancel-only",
    kind: "cancelled",
    opportunity: "ithaca",
    on,
    roundId: "watch",
    reason: "Role paused",
    resumeStage: "applied",
  });
  expect(raw(focus)).not.toContain(link);
  const focusBefore = raw(focus);
  const closePlan = await cli({
    id: "close-after-cancel",
    kind: "closed",
    opportunity: "ithaca",
    on: "2026-07-13",
    reason: "Withdrew",
  });
  expect(closePlan.paths).not.toContain(focus);
  await cli(
    {
      id: "close-after-cancel",
      kind: "closed",
      opportunity: "ithaca",
      on: "2026-07-13",
      reason: "Withdrew",
    },
    closePlan.previewToken,
  );
  expect(raw(focus)).toBe(focusBefore);
  expect(fields(status).stage).toBe("closed");
});

test("scheduling after final cancellation refuses unlinked-focus with recovery guidance until relinked", async () => {
  brain();
  await apply(scheduled);
  await apply({
    id: "cancel-only",
    kind: "cancelled",
    opportunity: "ithaca",
    on,
    roundId: "watch",
    reason: "Role paused",
    resumeStage: "applied",
  });
  const before = snapshot();
  const nextBooking = {
    ...scheduled,
    id: "reschedule",
    on: "2026-07-13",
    roundId: "watch-2",
    startsAt: "2026-07-18T19:30:00+03:00",
  };
  const refused = await cli(nextBooking, undefined, 1);
  expect(refused).toMatchObject({
    status: "refused",
    reason: "unlinked-focus",
    path: focus,
    applied: [],
    recovery: expect.stringContaining("- [[" + prefix + "status]] — Awaiting next steps"),
  });
  expect(snapshot()).toEqual(before);

  // Once the owner explicitly relinks the priority line, booking succeeds.
  write(focus, raw(focus) + "- [[" + prefix + "status]] — Awaiting next steps\n");
  await apply(nextBooking);
  expect(raw(focus)).toContain("Watch with Penelope, 2026-07-18T19:30:00+03:00 (Europe/Athens)");
});

test("duplicate, Markdown-link and short-wiki-link focus entries are refused for both scheduling and closure", async () => {
  const closeEvent = {
    id: "close-check",
    kind: "closed",
    opportunity: "ithaca",
    on,
    reason: "Role filled",
  };
  const casesToRefuse: [string, () => void, string][] = [
    ["duplicate links", () => write(focus, raw(focus) + priority + "\n"), "ambiguous-focus"],
    [
      "markdown link",
      () =>
        write(
          focus,
          raw(focus).replace(priority, "- [Ithaca](voyage/roles/ithaca/status.md) — Waiting."),
        ),
      "unsupported-focus",
    ],
    [
      "short wiki link",
      () => write(focus, raw(focus).replace(priority, "- [[ithaca]] — Waiting.")),
      "unsupported-focus",
    ],
    [
      "short status wiki link",
      () => write(focus, raw(focus).replace(priority, "- [[ithaca/status]] — Waiting.")),
      "unsupported-focus",
    ],
  ];
  for (const [label, mutate, expectedReason] of casesToRefuse) {
    for (const event of [scheduled, closeEvent]) {
      cleanup(root);
      brain();
      mutate();
      const before = snapshot();
      const res = await cli(event, undefined, 1);
      expect(res, `${label} (${event.kind})`).toMatchObject({
        status: "refused",
        reason: expectedReason,
        path: focus,
        applied: [],
      });
      expect(snapshot()).toEqual(before);
    }
  }
});

// --- F6: Offer and closure retire deadlines across all non-archived sibling files ---

test("offer and closure retire type: note deadlines while preserving prose, archived, null and unrelated notes", async () => {
  brain();
  const notePath = prefix + "take-home.md";
  const archivedPath = prefix + "old-notes.md";
  const nullDeadlinePath = prefix + "memo.md";
  const pylosNote = dir + "/pylos/notes.md";
  const outsideNote = "notes/outside.md";
  const noteDoc = (extra: string, statusVal = "draft") =>
    `---\ntype: note\ntitle: Note\nstatus: ${statusVal}\ncreated: 2026-07-01\nupdated: 2026-07-05\n${extra}---\n\n${prose}`;

  write(notePath, noteDoc("deadline: 2026-07-20\n"));
  write(archivedPath, noteDoc("deadline: 2026-07-20\n", "archived"));
  write(nullDeadlinePath, noteDoc("deadline: null\n"));
  write(pylosNote, noteDoc("deadline: 2026-07-20\n"));
  write(outsideNote, noteDoc("deadline: 2026-07-20\n"));

  const beforeArchived = raw(archivedPath);
  const beforeNull = raw(nullDeadlinePath);
  const beforePylos = raw(pylosNote);
  const beforeOutside = raw(outsideNote);

  await apply({
    id: "offer-note",
    kind: "offer",
    opportunity: "ithaca",
    on,
    nextStep: "Review contract",
    deadline: "2026-07-25",
  });
  expect(fields(notePath).deadline).toBeUndefined();
  expect(fields(notePath).type).toBe("note");
  expect(fields(notePath).status).toBe("draft");
  expect(day(fields(notePath).updated)).toBe(on);
  expect(raw(notePath)).toContain(prose);
  expect(raw(notePath)).toContain("Previous deadline 2026-07-20 retired on 2026-07-12 (offer).");
  expect(raw(archivedPath)).toBe(beforeArchived);
  expect(raw(nullDeadlinePath)).toBe(beforeNull);
  expect(raw(pylosNote)).toBe(beforePylos);
  expect(raw(outsideNote)).toBe(beforeOutside);

  // Closure also retires a type: note deadline.
  const closeNote = prefix + "checklist.md";
  write(closeNote, noteDoc("deadline: 2026-07-22\n"));
  await apply({
    id: "close-note",
    kind: "closed",
    opportunity: "ithaca",
    on,
    reason: "Declined",
  });
  expect(fields(closeNote).deadline).toBeUndefined();
  expect(raw(closeNote)).toContain(prose);
  expect(raw(closeNote)).toContain("Previous deadline 2026-07-22 retired on 2026-07-12 (closed).");
});

test("generated, invalid-deadline or future-dated sibling with deadline refuses whole event naming path", async () => {
  const closeEvent = {
    id: "close-bad-sibling",
    kind: "closed",
    opportunity: "ithaca",
    on,
    reason: "Declined",
  };
  const badPath = prefix + "extra.md";
  for (const [label, body, reason] of [
    [
      "generated sibling",
      "---\ntype: note\ntitle: Extra\nstatus: active\ncreated: 2026-07-01\nupdated: 2026-07-05\ndeadline: 2026-07-20\n---\n\n<!-- brain:generated:x -->\nText\n<!-- /brain:generated:x -->\n",
      "generated-content",
    ],
    [
      "invalid deadline sibling",
      "---\ntype: note\ntitle: Extra\nstatus: active\ncreated: 2026-07-01\nupdated: 2026-07-05\ndeadline: next-tuesday\n---\n\nText\n",
      "invalid-deadline",
    ],
    [
      "future-dated sibling",
      "---\ntype: note\ntitle: Extra\nstatus: active\ncreated: 2026-07-01\nupdated: 2026-07-20\ndeadline: 2026-07-25\n---\n\nText\n",
      "invalid-document",
    ],
  ] as const) {
    cleanup(root);
    brain();
    write(badPath, body);
    const before = snapshot();
    expect(await cli(closeEvent, undefined, 1), label).toMatchObject({
      status: "refused",
      reason,
      path: badPath,
      applied: [],
    });
    expect(snapshot()).toEqual(before);
  }
});

// --- F7: Generated pipeline index updated date does not block earlier confirmed events ---

test("generated pipeline index newer than event date succeeds without moving index date backwards", async () => {
  brain();
  const pipeRun = await runCliInProcess(root, ["jobs", "pipeline", "--json"]);
  expect(pipeRun.code, pipeRun.stderr).toBe(0);
  // Real pipeline run (stamped with today) does not block an earlier confirmed event.
  const todayPipe = String(day(fields(pipeline).updated));
  await apply(scheduled);
  expect(day(fields(pipeline).updated)).toBe(todayPipe >= on ? todayPipe : on);
  expect(day(fields(status).updated)).toBe(on);
  expect(day(fields(prep).updated)).toBe(on);
  expect(day(fields(focus).updated)).toBe(on);
  expect(raw(pipeline)).toContain("Watch with Penelope");

  // Explicit index at 2026-07-15 with event at 2026-07-12 stays 2026-07-15.
  write(
    pipeline,
    raw(pipeline)
      .replace(/created: \d{4}-\d{2}-\d{2}/, "created: 2026-07-01")
      .replace(/updated: \d{4}-\d{2}-\d{2}/, "updated: 2026-07-15"),
  );
  await apply({
    ...scheduled,
    id: "rebook-pipe-15",
    kind: "rebooked",
    startsAt: "2026-07-17T19:30:00+03:00",
  });
  expect(day(fields(pipeline).updated)).toBe("2026-07-15");

  // An older pipeline index moves forward to `on`.
  write(pipeline, raw(pipeline).replace("updated: 2026-07-15", "updated: 2026-07-05"));
  await apply({
    ...scheduled,
    id: "rebook-pipe-05",
    kind: "rebooked",
    startsAt: "2026-07-18T19:30:00+03:00",
  });
  expect(day(fields(pipeline).updated)).toBe("2026-07-12");

  // Authored status or focus newer than `on` is still refused naming its path.
  write(focus, raw(focus).replace("updated: '2026-07-12'", "updated: '2026-07-15'"));
  expect(
    await cli(
      {
        ...scheduled,
        id: "after-focus",
        on: "2026-07-12",
        roundId: "r2",
        startsAt: "2026-07-19T19:30:00+03:00",
      },
      undefined,
      1,
    ),
  ).toMatchObject({ status: "refused", reason: "invalid-document", path: focus, applied: [] });
});

// --- F8: Per-file refusals name the exact root-relative path without echoing content ---

test("malformed file in another opportunity names its exact path and clears once fixed", async () => {
  brain();
  const broken = dir + "/pylos/notes.md";
  write(broken, "---\ntitle: [unterminated\n---\n\nSecret note.\n");
  const before = snapshot();
  const refused = await cli(scheduled, undefined, 1);
  expect(refused).toMatchObject({
    status: "refused",
    reason: "invalid-source",
    path: broken,
    applied: [],
    recovery: expect.stringContaining("brain validate"),
  });
  expect(JSON.stringify(refused)).not.toContain("Secret note");
  expect(JSON.stringify(refused)).not.toContain("unterminated");
  expect(snapshot()).toEqual(before);

  // Fixing the file immediately allows the same event to preview without any other reset.
  write(broken, doc("note", "Fixed note.\n"));
  const plan = await cli(scheduled);
  expect(plan.status).toBe("preview");
});

test("invalid encoding and invalid focus name their own paths while input/config refusals omit path", async () => {
  brain();
  const badBytes = dir + "/pylos/bad.md";
  writeFileSync(join(root, badBytes), Buffer.from([0xff, 0xfe, 0xfd]));
  expect(await cli(scheduled, undefined, 1)).toMatchObject({
    status: "refused",
    reason: "invalid-encoding",
    path: badBytes,
    applied: [],
  });
  unlinkSync(join(root, badBytes));

  write(
    focus,
    doc("context", "## Priorities\n\n" + priority + "\n", "status: archived\n").replace(
      "status: active\n",
      "",
    ),
  );
  expect(await cli(scheduled, undefined, 1)).toMatchObject({
    status: "refused",
    reason: "invalid-document",
    path: focus,
    applied: [],
  });

  // Event-input refusals carry no file path.
  const badInput = await cli({ ...scheduled, opportunity: "sparta" }, undefined, 1);
  expect(badInput).toMatchObject({ status: "refused", reason: "unknown-target", applied: [] });
  expect(badInput.path).toBeUndefined();
});

// --- F1: Optional omitted/null/blank status accepted without inserting status ---

test("shipped research-opportunity step 7 template without status works end to end without inventing status", async () => {
  brain();
  const skillTemplate = [
    "---",
    "type: opportunity",
    'title: "Ithaca — Navigator"',
    "created: 2026-07-01",
    "updated: 2026-07-05",
    "tags: [job-search]",
    "relevance: primary",
    "stage: researching",
    "fit: strong",
    'summary: "Navigator at Ithaca — helm and watch"',
    "---",
    "",
    "## Overview",
    "",
    "Company: Ithaca. Role: Navigator. Location: Remote. Source: referral.",
    "",
    "## Fit Assessment",
    "",
    "Strong match on route planning.",
    "",
    "### Alignment",
    "",
    "- Ten years navigating coastal routes.",
    "",
    "### Gaps",
    "",
    "- Night-watch tooling is new.",
    "",
    "## Materials Sent",
    "",
    "| Date | Material | Notes |",
    "| --- | --- | --- |",
    "",
    "## Contacts",
    "",
    "| Name | Role | Relationship | Notes |",
    "| --- | --- | --- | --- |",
    "",
    "## Timeline",
    "",
    "- 2026-07-01: Opportunity identified.",
    "",
    "## Notes",
    "",
    "Odysseus keeps the chart notes.",
    "",
    "## Full Job Description",
    "",
    "Lead navigation for the coastal return.",
    "",
  ].join("\n");
  write(status, skillTemplate);
  await apply(scheduled);
  expect("status" in fields(status)).toBe(false);
  expect(raw(status)).not.toContain("\nstatus:");
  expect(fields(status).stage).toBe("interviewing");
  expect(raw(status)).toContain("| Penelope | Steward | Interview | unknown |");
  expect(raw(status)).toContain("Lead navigation for the coastal return.");
});

test("missing, null and blank status work on status, prep, focus and index while explicit non-active statuses refuse", async () => {
  brain();
  write(status, raw(status).replace("status: active\n", ""));
  write(focus, raw(focus).replace("status: active\n", ""));
  write(prep, doc("opportunity", prose).replace("status: active\n", ""));
  write(
    pipeline,
    [
      "---",
      "type: index",
      'title: "Opportunity Pipeline"',
      "created: 2026-07-01",
      "updated: 2026-07-05",
      "tags: [job-search]",
      "relevance: primary",
      "registry:",
      "  columns: [link, stage, fit, next_step, deadline, updated]",
      "  where: { stage: [researching, applied, screening, interviewing, offer, closed] }",
      "  sort: -updated",
      "  split: { key: stage, tables: { Active: [researching, applied, screening, interviewing, offer], Closed: [closed] } }",
      "---",
      "",
    ].join("\n"),
  );
  await apply(scheduled);
  for (const p of [status, focus, prep, pipeline]) expect("status" in fields(p)).toBe(false);

  // Null and empty-string status are also treated as active.
  for (const statusLine of ["status:\n", 'status: ""\n']) {
    cleanup(root);
    brain();
    write(status, raw(status).replace("status: active\n", statusLine));
    await apply(scheduled);
    expect(fields(status).stage).toBe("interviewing");
  }

  // Explicit non-active statuses refuse invalid-document with the path and unchanged bytes.
  for (const badStatus of [
    "status: draft\n",
    "status: archived\n",
    "status: unknown\n",
    "status: false\n",
    "status: 0\n",
    "status: [active]\n",
  ]) {
    cleanup(root);
    brain();
    write(status, raw(status).replace("status: active\n", badStatus));
    const before = snapshot();
    expect(await cli(scheduled, undefined, 1), badStatus.trim()).toMatchObject({
      status: "refused",
      reason: "invalid-document",
      path: status,
      applied: [],
    });
    expect(snapshot()).toEqual(before);
  }
});

// --- F3: Conservative opportunity-only focus link matching ---

test("unrelated paths, sibling docs and remote/scheme links ending with the slug survive scheduling and closure", async () => {
  const closeEvent = {
    id: "close-unrelated",
    kind: "closed",
    opportunity: "ithaca",
    on,
    reason: "Withdrew",
  };
  const unrelatedLines = [
    "- [[people/ithaca]] — Check in with friend.",
    "- [[other/roles/ithaca/status]] — Unrelated archive note.",
    "- [[voyage/roles/ithaca-two]] — Different role.",
    "- [[voyage/roles/ithaca/research]] — Read research note.",
    "- [Example](https://example.com/ithaca) — External site.",
    "- [Proto](//example.com/voyage/roles/ithaca) — Protocol-relative link.",
    "- [Scheme](x:/../../voyage/roles/ithaca) — Custom URI scheme.",
    "- [Anchor](#ithaca) — Local heading.",
    "- [Person](people/ithaca.md) — Unrelated markdown link.",
    "- [RelPerson](../people/ithaca.md) — Unrelated relative link.",
  ];

  // Next to a valid priority line: both scheduling and closure succeed and preserve every unrelated line verbatim.
  for (const extraLine of unrelatedLines) {
    cleanup(root);
    brain();
    write(focus, raw(focus) + extraLine + "\n");
    await apply(scheduled);
    expect(raw(focus), "scheduled keeps " + extraLine).toContain(extraLine);
    await apply(closeEvent);
    expect(raw(focus), "closed keeps " + extraLine).toContain(extraLine);
    expect(raw(focus)).not.toContain(link);
  }

  // Alone (no opportunity link): closure leaves focus byte-identical, scheduling refuses unlinked-focus.
  for (const extraLine of unrelatedLines) {
    cleanup(root);
    brain();
    write(focus, raw(focus).replace(priority, extraLine));
    const focusBefore = raw(focus);
    const schedRefused = await cli(scheduled, undefined, 1);
    expect(schedRefused, "scheduled alone " + extraLine).toMatchObject({
      status: "refused",
      reason: "unlinked-focus",
      path: focus,
      applied: [],
    });
    expect(raw(focus)).toBe(focusBefore);
    await apply(closeEvent);
    expect(raw(focus), "closed alone " + extraLine).toBe(focusBefore);
  }
});

test("relative, root, short, display, heading, markdown and alias links to the opportunity refuse as unsupported or ambiguous", async () => {
  const closeEvent = {
    id: "close-unsupported",
    kind: "closed",
    opportunity: "ithaca",
    on,
    reason: "Withdrew",
  };
  const unsupportedLines: [string, string][] = [
    ["bare slug", "- [[ithaca]] — Waiting."],
    ["slug/status", "- [[ithaca/status]] — Waiting."],
    ["roles/slug", "- [[roles/ithaca]] — Waiting."],
    ["roles/slug/status", "- [[roles/ithaca/status]] — Waiting."],
    ["display text", "- [[ithaca|Ithaca Role]] — Waiting."],
    ["heading", "- [[ithaca#notes]] — Waiting."],
    ["relative wiki dir", "- [[../voyage/roles/ithaca]] — Waiting."],
    ["relative wiki status", "- [[../voyage/roles/ithaca/status.md]] — Waiting."],
    ["status frontmatter alias", "- [[ithaca watch|Watch]] — Waiting."],
    ["focus-relative markdown", "- [Ithaca](../voyage/roles/ithaca/status.md) — Waiting."],
    ["root-relative markdown", "- [Ithaca](voyage/roles/ithaca/status.md#timeline) — Waiting."],
    ["leading-slash markdown", "- [Ithaca](/voyage/roles/ithaca/status.md) — Waiting."],
  ];

  for (const [label, badLine] of unsupportedLines) {
    for (const event of [scheduled, closeEvent]) {
      // Alone -> unsupported-focus with recovery asking for full path.
      cleanup(root);
      brain();
      write(
        status,
        raw(status).replace("stage: applied\n", 'stage: applied\naliases: ["Ithaca Watch"]\n'),
      );
      write(focus, raw(focus).replace(priority, badLine));
      const beforeAlone = snapshot();
      expect(await cli(event, undefined, 1), `${label} alone (${event.kind})`).toMatchObject({
        status: "refused",
        reason: "unsupported-focus",
        path: focus,
        applied: [],
        recovery: expect.stringContaining(link),
      });
      expect(snapshot()).toEqual(beforeAlone);

      // Alongside the valid priority -> ambiguous-focus.
      cleanup(root);
      brain();
      write(
        status,
        raw(status).replace("stage: applied\n", 'stage: applied\naliases: ["Ithaca Watch"]\n'),
      );
      write(focus, raw(focus) + badLine + "\n");
      const beforeBoth = snapshot();
      expect(await cli(event, undefined, 1), `${label} beside valid (${event.kind})`).toMatchObject(
        {
          status: "refused",
          reason: "ambiguous-focus",
          path: focus,
          applied: [],
        },
      );
      expect(snapshot()).toEqual(beforeBoth);
    }
  }
});

// --- F4: Valid custom pipeline registries regenerate with parity to brain jobs pipeline ---

test("valid custom pipeline specs regenerate with byte-for-byte parity to brain jobs pipeline", async () => {
  // 1. Custom columns with no `where` includes non-stage research.md.
  brain();
  write(status, raw(status).replace("stage: applied\n", "stage: applied\nfit: strong\n"));
  write(
    pipeline,
    [
      "---",
      "type: index",
      "title: Custom fit view",
      "status: active",
      "created: 2026-07-01",
      "updated: '2026-07-05' # keep comment",
      "registry:",
      "  columns: [link, fit]",
      "---",
      "",
      "Owner intro stays verbatim.",
      "",
      "| Note | Kind |",
      "| --- | --- |",
      "| Hand table | kept |",
      "",
    ].join("\n"),
  );
  await apply(scheduled);
  const afterFit = raw(pipeline);
  expect(afterFit).toContain("updated: '2026-07-12' # keep comment");
  expect(afterFit).toContain("Owner intro stays verbatim.");
  expect(afterFit).toContain("| Hand table | kept |");
  expect(afterFit).toContain("| link | fit |");
  expect(afterFit).toContain("ithaca/research");
  expect(afterFit).toContain("<!-- brain:generated:registry -->");
  const pipeFit = await runCliInProcess(root, ["jobs", "pipeline", "--json"]);
  expect(pipeFit.code, pipeFit.stderr).toBe(0);
  expect(raw(pipeline)).toBe(afterFit);

  // 2. Custom where, sort and split with CRLF line endings matches brain jobs pipeline byte-for-byte.
  cleanup(root);
  brain();
  const crlfIndex = [
    "---",
    "type: index",
    "title: Active stages",
    "status: active",
    "created: 2026-07-01",
    "updated: 2026-07-05",
    "registry:",
    "  columns: [link, stage, updated]",
    "  where: { stage: [interviewing, applied] }",
    "  sort: path",
    "  split: stage",
    "---",
    "",
    "CRLF prose stays intact.",
    "",
  ].join("\r\n");
  write(pipeline, crlfIndex);
  await apply(scheduled);
  const afterCustom = raw(pipeline);
  expect(afterCustom).toContain("\r\n");
  expect(afterCustom).toContain("CRLF prose stays intact.");
  expect(afterCustom).toContain("**stage: interviewing**");
  const pipeCustom = await runCliInProcess(root, ["jobs", "pipeline", "--json"]);
  expect(pipeCustom.code, pipeCustom.stderr).toBe(0);
  expect(raw(pipeline)).toBe(afterCustom);

  // 3. Excluded child files stay out of custom registries with parity to brain jobs pipeline.
  cleanup(root);
  brain();
  const cfg = JSON.parse(raw("brain.config.json"));
  cfg.exclude = { files: [prefix + "ignored.md"] };
  write("brain.config.json", JSON.stringify(cfg));
  write(prefix + "ignored.md", doc("note", "Excluded note.\n", "fit: hidden\n"));
  write(pipeline, doc("index", "Custom excluded view.\n", "registry:\n  columns: [link, fit]\n"));
  await apply(scheduled);
  const afterExcluded = raw(pipeline);
  expect(afterExcluded).not.toContain("ignored");
  expect(afterExcluded).toContain("ithaca/research");
  const pipeExcluded = await runCliInProcess(root, ["jobs", "pipeline", "--json"]);
  expect(pipeExcluded.code, pipeExcluded.stderr).toBe(0);
  expect(raw(pipeline)).toBe(afterExcluded);
});

test("editing custom registry spec after preview is stale, and invalid specs or malformed markers refuse with path and recovery", async () => {
  brain();
  write(pipeline, doc("index", "Custom view.\n", "registry:\n  columns: [link, stage]\n"));
  const plan = await cli(scheduled);
  expect(plan.status).toBe("preview");
  // Editing the spec after preview must refuse stale-preview with no writes.
  write(
    pipeline,
    raw(pipeline).replace("columns: [link, stage]", "columns: [link, stage, updated]"),
  );
  const beforeStale = snapshot();
  expect(await cli(scheduled, plan.previewToken, 1)).toMatchObject({
    status: "refused",
    reason: "stale-preview",
    applied: [],
  });
  expect(snapshot()).toEqual(beforeStale);

  // Invalid spec refuses unsupported-registry with path and brain registry --check recovery.
  cleanup(root);
  brain();
  write(pipeline, doc("index", "Broken spec.\n", "registry:\n  columns: []\n"));
  const beforeBadSpec = snapshot();
  expect(await cli(scheduled, undefined, 1)).toMatchObject({
    status: "refused",
    reason: "unsupported-registry",
    path: pipeline,
    applied: [],
    recovery: expect.stringContaining("brain registry --check"),
  });
  expect(snapshot()).toEqual(beforeBadSpec);

  // Duplicate region markers refuse invalid-registry-region with path and brain registry --check recovery.
  cleanup(root);
  brain();
  write(
    pipeline,
    doc(
      "index",
      "<!-- brain:generated:registry -->\n\n<!-- brain:generated:registry -->\n\n<!-- /brain:generated:registry -->\n",
      "registry:\n  columns: [link, stage]\n",
    ),
  );
  const beforeBadMarkers = snapshot();
  expect(await cli(scheduled, undefined, 1)).toMatchObject({
    status: "refused",
    reason: "invalid-registry-region",
    path: pipeline,
    applied: [],
    recovery: expect.stringContaining("brain registry --check"),
  });
  expect(snapshot()).toEqual(beforeBadMarkers);
});

test("blank optional next_step and deadline normalize across status, prep, focus, index and siblings", async () => {
  const offer = {
    id: "offer-blank",
    kind: "offer",
    on,
    opportunity: "ithaca",
    nextStep: "Review offer terms",
    deadline: "2026-07-20",
  };
  const close = {
    id: "close-blank",
    kind: "closed",
    on,
    opportunity: "ithaca",
    reason: "Selected another voyage",
  };

  // 1. Null, "" and whitespace-only next_step work for scheduling, offer and closure with Previous step: none.
  for (const nextStepLine of ["next_step:", 'next_step: ""', 'next_step: "   "']) {
    for (const ev of [scheduled, offer, close]) {
      cleanup(root);
      brain();
      write(status, statusText.replace("stage: applied\n", `stage: applied\n${nextStepLine}\n`));
      await apply(ev);
      expect(raw(status)).toContain("Previous step: none, deadline: none.");
    }
  }

  // 2. Null and "" prep deadlines with no calls work for scheduling, offer and closure.
  for (const deadlineLine of ["deadline:", 'deadline: ""']) {
    for (const ev of [scheduled, offer, close]) {
      cleanup(root);
      brain();
      write(prep, doc("opportunity", prose, `${deadlineLine}\n`));
      await apply(ev);
    }
  }

  // 3. deadline: "" on status, focus, index and sibling works; sibling stays byte-identical on closure.
  cleanup(root);
  brain();
  const siblingPath = prefix + "research.md";
  const siblingBlank = doc("opportunity", prose, 'deadline: ""\n');
  write(status, statusText.replace("stage: applied\n", 'stage: applied\ndeadline: ""\n'));
  write(
    focus,
    raw(focus).replace(
      "updated: '2026-07-05' # retain\n",
      "updated: '2026-07-05' # retain\ndeadline: \"\"\n",
    ),
  );
  write(
    pipeline,
    doc("index", "Custom view.\n", 'deadline: ""\nregistry:\n  columns: [link, stage]\n'),
  );
  write(siblingPath, siblingBlank);
  await apply(close);
  expect(raw(siblingPath)).toBe(siblingBlank);
  expect(raw(status)).toContain("Previous step: none, deadline: none.");
});

test("blank optional fields keep consistency, focus and non-string/falsy refusal guards", async () => {
  // 1. Blank next_step beside an empty focus text still refuses unsupported-focus (catches raw next_step pass-through).
  brain();
  write(status, statusText.replace("stage: applied\n", 'stage: applied\nnext_step: ""\n'));
  write(focus, raw(focus).replace(priority, "- " + link + " — "));
  const beforeEmptyFocus = snapshot();
  expect(await cli(scheduled, undefined, 1)).toMatchObject({
    status: "refused",
    reason: "unsupported-focus",
    path: focus,
    applied: [],
  });
  expect(snapshot()).toEqual(beforeEmptyFocus);

  // 2. Tracked call with blank prep deadline refuses inconsistent-prep; blank status deadline/next_step refuses inconsistent-status.
  cleanup(root);
  brain();
  await apply(scheduled);
  const rebook = {
    ...scheduled,
    id: "rebook-blank",
    kind: "rebooked",
    startsAt: "2026-07-17T19:30:00+03:00",
  };
  const prepWithBlank = raw(prep).replace(/^deadline:.*$/m, 'deadline: ""');
  write(prep, prepWithBlank);
  expect(await cli(rebook, undefined, 1)).toMatchObject({
    status: "refused",
    reason: "inconsistent-prep",
    path: prep,
    applied: [],
  });

  cleanup(root);
  brain();
  await apply(scheduled);
  write(status, raw(status).replace(/^deadline:.*$/m, 'deadline: ""'));
  expect(await cli(rebook, undefined, 1)).toMatchObject({
    status: "refused",
    reason: "inconsistent-status",
    path: status,
    applied: [],
  });

  cleanup(root);
  brain();
  await apply(scheduled);
  write(status, raw(status).replace(/^next_step:.*$/m, 'next_step: ""'));
  expect(await cli(rebook, undefined, 1)).toMatchObject({
    status: "refused",
    reason: "inconsistent-status",
    path: status,
    applied: [],
  });

  // 3. Prep deadline with no tracked call still refuses inconsistent-prep even on offer/closure.
  for (const ev of [
    {
      id: "offer-prep-d",
      kind: "offer",
      on,
      opportunity: "ithaca",
      nextStep: "Review",
      deadline: null,
    },
    { id: "close-prep-d", kind: "closed", on, opportunity: "ithaca", reason: "Done" },
  ]) {
    cleanup(root);
    brain();
    write(prep, doc("opportunity", prose, "deadline: 2026-07-18\n"));
    expect(await cli(ev, undefined, 1)).toMatchObject({
      status: "refused",
      reason: "inconsistent-prep",
      path: prep,
      applied: [],
    });
  }

  // 4. Falsy non-empty/non-null values (false, 0) and blank created/updated still refuse.
  for (const [extra, expectedReason] of [
    ["next_step: false\n", "invalid-next-step"],
    ["next_step: 0\n", "invalid-next-step"],
    ["deadline: 0\n", "invalid-deadline"],
    ["deadline: false\n", "invalid-deadline"],
  ] as const) {
    cleanup(root);
    brain();
    write(status, statusText.replace("stage: applied\n", `stage: applied\n${extra}`));
    expect(await cli(scheduled, undefined, 1)).toMatchObject({
      status: "refused",
      reason: expectedReason,
      path: status,
      applied: [],
    });
  }
  cleanup(root);
  brain();
  write(status, statusText.replace("created: 2026-07-01", 'created: ""'));
  expect(await cli(scheduled, undefined, 1)).toMatchObject({
    status: "refused",
    reason: "invalid-document",
    path: status,
    applied: [],
  });
});

test("contact placeholder notes enrich in place while preserving relationship, spacing, CRLF and earlier sections", async () => {
  // 1. Book without details (writes unknown), then rebook with details -> enriches Notes cell only.
  brain();
  await apply(scheduled);
  expect(raw(status)).toContain("| Penelope | Steward | Interview | unknown |");
  const rebookWithDetails = {
    ...scheduled,
    id: "rebook-details",
    kind: "rebooked",
    startsAt: "2026-07-17T19:30:00+03:00",
    contact: { name: "Penelope", role: "Steward", details: "Prefers video link" },
  };
  await apply(rebookWithDetails);
  expect(raw(status)).toContain("| Penelope | Steward | Interview | Prefers video link |");
  expect(raw(status)).not.toContain("| Penelope | Steward | Interview | unknown |");

  // 2. Book without details, then schedule a second round with details -> enriches Notes cell only.
  cleanup(root);
  brain();
  await apply(scheduled);
  const secondRound = {
    ...scheduled,
    id: "second-round-details",
    roundId: "loom",
    round: "Loom",
    startsAt: "2026-07-18T19:30:00+03:00",
    contact: { name: "Penelope", role: "Steward", details: "Leads technical screen" },
  };
  await apply(secondRound);
  expect(raw(status)).toContain("| Penelope | Steward | Interview | Leads technical screen |");

  // 3. Blank Notes cell with custom Relationship ("Recruiter"), extra spacing, CRLF, and identical row in an earlier section.
  cleanup(root);
  brain();
  const identicalRow = "| Penelope  | Steward | Recruiter |   |";
  const otherRow = "| Mentor | Adviser | Sponsor | Knows the crew |";
  const crlfStatus = [
    "---",
    "type: opportunity",
    "title: Voyage",
    "status: active",
    "created: 2026-07-01",
    "updated: '2026-07-05' # retain",
    "stage: applied",
    "---",
    "",
    "## Earlier table",
    "",
    "| Name | Role | Relationship | Notes |",
    "| --- | --- | --- | --- |",
    identicalRow,
    "",
    "## Timeline",
    "",
    history,
    "",
    "## Contacts",
    "",
    "| Name | Role | Relationship | Notes |",
    "| --- | --- | --- | --- |",
    otherRow,
    identicalRow,
    "",
    "## Notes",
    "",
    "Odysseus keeps the sail notes.",
    "",
  ].join("\r\n");
  write(status, crlfStatus);
  await apply({
    ...scheduled,
    id: "crlf-enrich",
    contact: { name: "Penelope", role: "Steward", details: "Direct calendar invite" },
  });
  const afterCrlf = raw(status);
  expect(afterCrlf).toContain("\r\n");
  // Earlier section's identical row is completely untouched.
  expect(afterCrlf).toContain(
    "## Earlier table\r\n\r\n| Name | Role | Relationship | Notes |\r\n| --- | --- | --- | --- |\r\n" +
      identicalRow +
      "\r\n",
  );
  // Contacts row keeps Relationship "Recruiter", original Name/Role spacing, other row, and CRLF.
  expect(afterCrlf).toContain(
    otherRow + "\r\n| Penelope  | Steward | Recruiter | Direct calendar invite |\r\n",
  );

  // 4. Omitting or null details never erases an existing Notes value; matching details leaves row unchanged.
  await apply({
    ...scheduled,
    id: "keep-notes-null",
    roundId: "keep1",
    startsAt: "2026-07-18T19:30:00+03:00",
    contact: { name: "Penelope", role: "Steward", details: null },
  });
  expect(raw(status)).toContain("| Penelope  | Steward | Recruiter | Direct calendar invite |");
  await apply({
    ...scheduled,
    id: "keep-notes-same",
    roundId: "keep2",
    startsAt: "2026-07-19T19:30:00+03:00",
    contact: { name: "Penelope", role: "Steward", details: "Direct calendar invite" },
  });
  expect(raw(status)).toContain("| Penelope  | Steward | Recruiter | Direct calendar invite |");
});

test("non-placeholder contact notes, wrong role and duplicate rows refuse conflicting-contact with recovery", async () => {
  const detailsEvent = {
    ...scheduled,
    id: "conflict-details",
    contact: { name: "Penelope", role: "Steward", details: "New note" },
  };
  for (const existingNote of ["Unknown", "TBD", "—", "unknown; ask Mentor"]) {
    cleanup(root);
    brain();
    write(
      status,
      statusText.replace(
        "|---|---|---|---|\n",
        `|---|---|---|---|\n| Penelope | Steward | Recruiter | ${existingNote} |\n`,
      ),
    );
    const before = snapshot();
    const res = await cli(detailsEvent, undefined, 1);
    expect(res).toMatchObject({
      status: "refused",
      reason: "conflicting-contact",
      path: status,
      applied: [],
      recovery: expect.stringContaining("contact.details"),
    });
    // Never echo the existing Notes content in the refusal/recovery.
    expect(JSON.stringify(res)).not.toContain(existingNote);
    expect(snapshot()).toEqual(before);

    // Omitting contact.details then succeeds and preserves the existing Notes text.
    await apply({ ...scheduled, id: "omit-details" });
    expect(raw(status)).toContain(`| Penelope | Steward | Recruiter | ${existingNote} |`);
  }

  // Different role and duplicate rows (even when one is a placeholder) refuse conflicting-contact.
  for (const rows of [
    "| Penelope | Captain | Interview | unknown |\n",
    "| Penelope | Steward | Interview | unknown |\n| Penelope | Steward | Recruiter | unknown |\n",
  ]) {
    cleanup(root);
    brain();
    write(status, statusText.replace("|---|---|---|---|\n", "|---|---|---|---|\n" + rows));
    const before = snapshot();
    expect(await cli(detailsEvent, undefined, 1)).toMatchObject({
      status: "refused",
      reason: "conflicting-contact",
      path: status,
      applied: [],
      recovery: expect.any(String),
    });
    expect(snapshot()).toEqual(before);
  }
});

test("anomalous default-spec pipeline children proceed with pipeline parity, warnings and recovery", async () => {
  setSystemTime(new Date("2026-07-12T12:00:00Z"));
  try {
    // 1. Seed default pipeline via brain jobs pipeline with owner prose & table outside markers.
    brain();
    const pipeInit = await runCliInProcess(root, ["jobs", "pipeline", "--json"]);
    expect(pipeInit.code, pipeInit.stderr).toBe(0);
    const ownerProse =
      "\nOwner note outside region.\n\n| Col | Val |\n| --- | --- |\n| Keep | me |\n";
    write(
      pipeline,
      raw(pipeline).replace(
        "<!-- brain:generated:registry -->",
        ownerProse + "\n<!-- brain:generated:registry -->",
      ),
    );
    expect(raw(pipeline)).toContain("voyage/roles/pylos/status");

    // Change pylos stage to unsupported "aplied": ithaca event succeeds with warning, pylos stays byte-identical.
    const pylosPath = dir + "/pylos/status.md";
    const badPylos = statusText.replace("stage: applied", "stage: aplied");
    write(pylosPath, badPylos);
    const plan = await cli(scheduled);
    expect(plan.status).toBe("preview");
    expect(plan.warnings).toEqual([{ path: pylosPath, reason: "review-pipeline-stage" }]);
    expect(Object.keys(plan.warnings[0]).sort()).toEqual(["path", "reason"]);
    expect(JSON.stringify(plan)).not.toContain("aplied");

    const applied = await cli(scheduled, plan.previewToken);
    expect(applied.status).toBe("applied");
    expect(applied.warnings).toEqual([{ path: pylosPath, reason: "review-pipeline-stage" }]);
    expect(raw(pylosPath)).toBe(badPylos);
    const afterApply = raw(pipeline);
    expect(afterApply).not.toContain("voyage/roles/pylos/status");
    expect(afterApply).toContain("Owner note outside region.");
    expect(afterApply).toContain("| Keep | me |");

    // Parity: brain jobs pipeline leaves _index.md byte-identical.
    const pipeAfter = await runCliInProcess(root, ["jobs", "pipeline", "--json"]);
    expect(pipeAfter.code, pipeAfter.stderr).toBe(0);
    expect(raw(pipeline)).toBe(afterApply);

    // Restoring pylos stage and running brain jobs pipeline restores the generated row.
    write(pylosPath, statusText);
    const pipeRestored = await runCliInProcess(root, ["jobs", "pipeline", "--json"]);
    expect(pipeRestored.code, pipeRestored.stderr).toBe(0);
    expect(raw(pipeline)).toContain("voyage/roles/pylos/status");

    // 2. Missing, null and blank "" stage on another child emit NO warnings and match pipeline parity.
    for (const stageReplacement of ["", "stage:\n", 'stage: ""\n']) {
      cleanup(root);
      brain();
      write(pylosPath, statusText.replace("stage: applied\n", stageReplacement));
      const p = await cli(scheduled);
      expect(p.status).toBe("preview");
      expect(p.warnings).toBeUndefined();
      const a = await cli(scheduled, p.previewToken);
      expect(a.status).toBe("applied");
      expect(a.warnings).toBeUndefined();
      const beforePipe = raw(pipeline);
      expect(beforePipe).not.toContain("voyage/roles/pylos/status");
      const pipeCheck = await runCliInProcess(root, ["jobs", "pipeline", "--json"]);
      expect(pipeCheck.code, pipeCheck.stderr).toBe(0);
      expect(raw(pipeline)).toBe(beforePipe);
    }

    // 3. List stage on another opportunity and non-status notes with supported stage in both target & sibling dirs.
    cleanup(root);
    brain();
    const ithacaNote = prefix + "notes.md";
    const pylosNote = dir + "/pylos/notes.md";
    const hiddenNote = dir + "/hidden-bad.md";
    const cfg = JSON.parse(raw("brain.config.json"));
    cfg.exclude = { files: [hiddenNote] };
    write("brain.config.json", JSON.stringify(cfg));
    write(pylosPath, statusText.replace("stage: applied", "stage: [applied]"));
    write(ithacaNote, doc("note", "Target note.\n", "stage: applied\n"));
    write(pylosNote, doc("note", "Other note.\n", "stage: applied\n"));
    write(hiddenNote, doc("note", "Excluded bad stage.\n", "stage: aplied\n"));
    const expectedWarnings = [ithacaNote, pylosNote, pylosPath]
      .sort()
      .map((path) => ({ path, reason: "review-pipeline-stage" }));
    const multiPlan = await cli(scheduled);
    expect(multiPlan.status).toBe("preview");
    expect(multiPlan.warnings).toEqual(expectedWarnings);
    expect(JSON.stringify(multiPlan)).not.toContain(hiddenNote);
    const multiApplied = await cli(scheduled, multiPlan.previewToken);
    expect(multiApplied.status).toBe("applied");
    expect(multiApplied.warnings).toEqual(expectedWarnings);
    const afterMulti = raw(pipeline);
    expect(afterMulti).toContain("voyage/roles/ithaca/notes");
    expect(afterMulti).toContain("voyage/roles/pylos/notes");
    expect(afterMulti).not.toContain("hidden-bad");
    const pipeMulti = await runCliInProcess(root, ["jobs", "pipeline", "--json"]);
    expect(pipeMulti.code, pipeMulti.stderr).toBe(0);
    expect(raw(pipeline)).toBe(afterMulti);

    // 4. Custom registry spec emits NO warnings even when another child has an unsupported stage.
    cleanup(root);
    brain();
    write(pylosPath, badPylos);
    write(pipeline, doc("index", "Custom view.\n", "registry:\n  columns: [link, stage]\n"));
    const customPlan = await cli(scheduled);
    expect(customPlan.status).toBe("preview");
    expect(customPlan.warnings).toBeUndefined();
    const customApplied = await cli(scheduled, customPlan.previewToken);
    expect(customApplied.status).toBe("applied");
    expect(customApplied.warnings).toBeUndefined();
  } finally {
    setSystemTime();
  }
});

test("anomalous default-spec child stays stale-bound and warnings propagate on interrupted publication", async () => {
  brain();
  const pylosPath = dir + "/pylos/status.md";
  write(pylosPath, statusText.replace("stage: applied", "stage: aplied"));
  const plan = await cli(scheduled);
  expect(plan.status).toBe("preview");
  expect(plan.warnings).toEqual([{ path: pylosPath, reason: "review-pipeline-stage" }]);

  // Editing the anomalous child after preview refuses stale-preview with no writes.
  write(pylosPath, statusText.replace("stage: applied", "stage: aplied\nfit: strong"));
  const beforeStale = snapshot();
  const staleRes = await cli(scheduled, plan.previewToken, 1);
  expect(staleRes).toMatchObject({ status: "refused", reason: "stale-preview", applied: [] });
  expect(staleRes.warnings).toBeUndefined();
  expect(snapshot()).toEqual(beforeStale);

  // Interrupted publication includes the deterministic warning alongside completed paths.
  const freshPlan = await cli(scheduled);
  const real = fs.renameSync;
  let tripped = false;
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    real(from, to);
    if (to === join(root, freshPlan.paths[0]) && !tripped) {
      tripped = true;
      write(status, raw(status) + "\nConcurrent edit.\n");
    }
  });
  try {
    const interrupted = await cli(scheduled, freshPlan.previewToken, 1);
    expect(interrupted).toMatchObject({
      status: "interrupted",
      reason: "stale-source",
      path: status,
      applied: [freshPlan.paths[0]],
      warnings: [{ path: pylosPath, reason: "review-pipeline-stage" }],
    });
  } finally {
    spy.mockRestore();
  }
});

test("booking links research.md only when present in non-excluded inventory, without breaking validation or owner links", async () => {
  const researchPath = prefix + "research.md";
  const researchLink = "[[" + prefix + "research]]";

  // 1. Book without research.md: status link added, research link omitted, brain validate reports no unresolved wiki-link.
  brain();
  unlinkSync(join(root, researchPath));
  await apply(scheduled);
  expect(raw(prep)).toContain(link);
  expect(raw(prep)).not.toContain(researchLink);
  const validated = await runCliInProcess(root, ["validate", "--json"]);
  expect(validated.code, validated.stderr).toBe(0);
  const valReport = JSON.parse(validated.stdout);
  const unresolved = (valReport.issues ?? []).filter((i: { message?: string }) =>
    String(i.message ?? "").includes("Unresolved wiki-link"),
  );
  expect(unresolved).toEqual([]);

  // 2. Add research.md later and rebook: adds exactly one research link; a subsequent rebook does not duplicate it.
  write(researchPath, doc("opportunity", prose));
  const rebook1 = {
    ...scheduled,
    id: "rebook-add-research",
    kind: "rebooked",
    startsAt: "2026-07-17T19:30:00+03:00",
  };
  await apply(rebook1);
  expect(raw(prep).split(researchLink).length - 1).toBe(1);
  await apply({
    ...rebook1,
    id: "rebook-keep-research-once",
    startsAt: "2026-07-18T19:30:00+03:00",
  });
  expect(raw(prep).split(researchLink).length - 1).toBe(1);

  // 3. Adding research.md between preview and apply refuses stale-preview with no writes.
  cleanup(root);
  brain();
  unlinkSync(join(root, researchPath));
  const plan = await cli(scheduled);
  expect(plan.status).toBe("preview");
  write(researchPath, doc("opportunity", prose));
  const beforeStale = snapshot();
  expect(await cli(scheduled, plan.previewToken, 1)).toMatchObject({
    status: "refused",
    reason: "stale-preview",
    applied: [],
  });
  expect(snapshot()).toEqual(beforeStale);

  // 4. Excluded research.md is not linked.
  cleanup(root);
  brain();
  const cfg = JSON.parse(raw("brain.config.json"));
  cfg.exclude = { files: [researchPath] };
  write("brain.config.json", JSON.stringify(cfg));
  await apply(scheduled);
  expect(raw(prep)).toContain(link);
  expect(raw(prep)).not.toContain(researchLink);

  // 5. An owner-authored research link in interview-prep.md is preserved even when research.md is absent.
  cleanup(root);
  brain();
  unlinkSync(join(root, researchPath));
  write(prep, doc("opportunity", `## Related\n\n- ${researchLink}\n\n## Notes\n\nOwner notes.\n`));
  await apply(scheduled);
  expect(raw(prep)).toContain(`- ${researchLink}`);
  expect(raw(prep)).toContain(link);
});

test("EROFS exits 2 with read_only_brain before writes, preserves interrupted envelope after partial write, and keeps EACCES exit 1", async () => {
  const erofs = (target: unknown) =>
    Object.assign(new Error(`EROFS: read-only file system, open '${String(target)}'`), {
      code: "EROFS",
      path: String(target),
    });
  const eacces = (target: unknown) =>
    Object.assign(new Error(`EACCES: permission denied, open '${String(target)}'`), {
      code: "EACCES",
      path: String(target),
    });

  // 1. EROFS on first staged write: exit 2, core read_only_brain envelope, every byte unchanged.
  brain();
  const plan1 = await cli(scheduled);
  const before1 = snapshot();
  const realOpen = fs.openSync;
  const spyOpen1 = spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
    if (String(target).endsWith(".tmp")) throw erofs(target);
    return realOpen(target, flags, mode as never);
  });
  try {
    const res = await runCliInProcess(root, [
      "jobs",
      "lifecycle",
      "--input",
      JSON.stringify(scheduled),
      "--apply",
      "--expect-preview",
      plan1.previewToken,
      "--json",
    ]);
    expect(res.code, res.stderr).toBe(2);
    const parsed = JSON.parse(res.stdout);
    expect(parsed).toMatchObject({
      schema_version: 1,
      ok: false,
      error: { code: "read_only_brain" },
    });
  } finally {
    spyOpen1.mockRestore();
  }
  expect(snapshot()).toEqual(before1);

  // 2. EROFS after first published file: exit 2, single interrupted JSON with applied prefix, failing path and warnings.
  cleanup(root);
  brain();
  const pylosPath = dir + "/pylos/status.md";
  write(pylosPath, statusText.replace("stage: applied", "stage: aplied"));
  const plan2 = await cli(scheduled);
  expect(plan2.paths.length).toBeGreaterThanOrEqual(2);
  let staged = 0;
  const spyOpen2 = spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
    if (String(target).endsWith(".tmp")) {
      if (staged >= 1) throw erofs(target);
      staged++;
    }
    return realOpen(target, flags, mode as never);
  });
  try {
    const res = await runCliInProcess(root, [
      "jobs",
      "lifecycle",
      "--input",
      JSON.stringify(scheduled),
      "--apply",
      "--expect-preview",
      plan2.previewToken,
      "--json",
    ]);
    expect(res.code, res.stderr).toBe(2);
    const parsed = JSON.parse(res.stdout);
    expect(parsed).toMatchObject({
      status: "interrupted",
      reason: "read-only-path",
      applied: [plan2.paths[0]],
      path: plan2.paths[1],
      warnings: [{ path: pylosPath, reason: "review-pipeline-stage" }],
    });
  } finally {
    spyOpen2.mockRestore();
  }

  // 3. EACCES on first staged write: still exit 1 with refused / publication-failed.
  cleanup(root);
  brain();
  const plan3 = await cli(scheduled);
  const before3 = snapshot();
  const spyOpen3 = spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
    if (String(target).endsWith(".tmp")) throw eacces(target);
    return realOpen(target, flags, mode as never);
  });
  try {
    const res = await runCliInProcess(root, [
      "jobs",
      "lifecycle",
      "--input",
      JSON.stringify(scheduled),
      "--apply",
      "--expect-preview",
      plan3.previewToken,
      "--json",
    ]);
    expect(res.code, res.stderr).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({
      status: "refused",
      reason: "publication-failed",
      applied: [],
    });
  } finally {
    spyOpen3.mockRestore();
  }
  expect(snapshot()).toEqual(before3);
});

test("pre-offer existing deadline refuses existing-deadline with recovery and no echo, while interviewing keeps untracked-round and offer refuses offer-stage", async () => {
  // 1. applied with next_step "Send portfolio" and deadline 2026-07-14 refuses existing-deadline without echoing text.
  brain();
  const portfolioStatus = statusText.replace(
    "stage: applied\n",
    "stage: applied\nnext_step: Send portfolio\ndeadline: 2026-07-14\n",
  );
  write(status, portfolioStatus);
  const beforePortfolio = snapshot();
  const refused = await cli(scheduled, undefined, 1);
  expect(JSON.stringify(refused)).not.toContain("Send portfolio");
  expect(JSON.stringify(refused)).not.toContain("2026-07-14");
  expect(refused).toMatchObject({
    status: "refused",
    reason: "existing-deadline",
    path: status,
    applied: [],
  });
  expect(typeof refused.recovery).toBe("string");
  expect(refused.recovery).toContain(prefix);
  expect(refused.recovery).toContain("deadline");
  expect(refused.recovery).toContain("## Timeline");
  expect(refused.recovery).toContain("## Upcoming calls");
  expect(snapshot()).toEqual(beforePortfolio);

  // 2. Follow the "still due" recovery: move task + deadline to sibling file, clear deadline in status.md, keep next_step.
  const taskPath = prefix + "portfolio-task.md";
  const taskDoc = doc("note", "Send portfolio before voyage.\n", "deadline: 2026-07-14\n");
  write(taskPath, taskDoc);
  write(status, portfolioStatus.replace("deadline: 2026-07-14\n", ""));
  write(focus, raw(focus).replace("Waiting to hear back.", "Send portfolio"));
  await apply(scheduled);
  expect(raw(taskPath)).toBe(taskDoc);
  expect(raw(status)).toContain("Previous step: Send portfolio, deadline: none.");

  // 3. Same dated step in researching and screening (including call-like text) refuses existing-deadline without echo.
  for (const [stage, step] of [
    ["researching", "Send portfolio"],
    ["screening", "Technical interview with Mentor"],
  ] as const) {
    cleanup(root);
    brain();
    write(
      status,
      statusText.replace(
        "stage: applied\n",
        `stage: ${stage}\nnext_step: ${step}\ndeadline: 2026-07-14\n`,
      ),
    );
    const before = snapshot();
    const res = await cli(scheduled, undefined, 1);
    expect(JSON.stringify(res)).not.toContain(step);
    expect(res).toMatchObject({
      status: "refused",
      reason: "existing-deadline",
      path: status,
      applied: [],
    });
    expect(typeof res.recovery).toBe("string");
    expect(res.recovery).toContain("## Upcoming calls");
    expect(snapshot()).toEqual(before);
  }

  // 4. interviewing with no tracked call keeps untracked-round with recovery.
  cleanup(root);
  brain();
  write(status, statusText.replace("stage: applied\n", "stage: interviewing\n"));
  expect(await cli(scheduled, undefined, 1)).toMatchObject({
    status: "refused",
    reason: "untracked-round",
    path: status,
    applied: [],
    recovery: expect.stringContaining("## Upcoming calls"),
  });

  // 5. rebooked/cancelled with a deadline and no tracked call keeps untracked-round with recovery.
  for (const ev of [
    { ...scheduled, id: "rebook-untracked", kind: "rebooked" },
    {
      id: "cancel-untracked",
      kind: "cancelled",
      on,
      opportunity: "ithaca",
      roundId: "watch",
      reason: "Rescheduled",
      resumeStage: "applied",
    },
  ]) {
    cleanup(root);
    brain();
    write(status, statusText.replace("stage: applied\n", "stage: applied\ndeadline: 2026-07-14\n"));
    expect(await cli(ev, undefined, 1)).toMatchObject({
      status: "refused",
      reason: "untracked-round",
      path: status,
      applied: [],
      recovery: expect.stringContaining("## Upcoming calls"),
    });
  }

  // 6. offer stage refuses offer-stage with recovery.
  cleanup(root);
  brain();
  write(status, statusText.replace("stage: applied\n", "stage: offer\n"));
  expect(await cli(scheduled, undefined, 1)).toMatchObject({
    status: "refused",
    reason: "offer-stage",
    path: status,
    applied: [],
    recovery: expect.stringContaining("stage"),
  });

  // 7. Offer and closure still proceed with an existing status deadline and record it in Timeline.
  for (const ev of [
    {
      id: "offer-with-dl",
      kind: "offer",
      on,
      opportunity: "ithaca",
      nextStep: "Review",
      deadline: null,
    },
    { id: "close-with-dl", kind: "closed", on, opportunity: "ithaca", reason: "Done" },
  ]) {
    cleanup(root);
    brain();
    write(status, portfolioStatus);
    write(focus, raw(focus).replace("Waiting to hear back.", "Send portfolio"));
    await apply(ev);
    expect(raw(status)).toContain("Previous step: Send portfolio, deadline: 2026-07-14.");
  }
});

test("call lines with commas, parentheses and semicolons in format, round and contact round-trip while rejecting invalid clocks and ambiguous timestamps", async () => {
  // 1. Booking and rebooking with comma/parenthesis/semicolon format strings round-trip cleanly.
  brain();
  const zoomBooking = {
    ...scheduled,
    id: "zoom-book",
    format: "Video, Zoom (link to follow); 45 minutes",
  };
  await apply(zoomBooking);
  expect(raw(prep)).toContain(
    "- [watch] Watch with Penelope, 2026-07-16T19:30:00+03:00 (Europe/Athens); Video, Zoom (link to follow); 45 minutes",
  );
  const dialInRebook = {
    ...scheduled,
    id: "dialin-rebook",
    kind: "rebooked",
    startsAt: "2026-07-17T19:30:00+03:00",
    format: "Phone, dial-in (code 1234); 30 minutes",
  };
  await apply(dialInRebook);
  expect(raw(prep)).toContain(
    "- [watch] Watch with Penelope, 2026-07-17T19:30:00+03:00 (Europe/Athens); Phone, dial-in (code 1234); 30 minutes",
  );
  await apply({
    id: "dialin-cancel",
    kind: "cancelled",
    on,
    opportunity: "ithaca",
    roundId: "watch",
    reason: "Rescheduled later",
    resumeStage: "applied",
  });
  expect(raw(prep)).toContain("No scheduled calls.");

  // 2. Adjacent allowed fields (round and contact.name) with commas, parentheses, semicolons and "with" round-trip too.
  cleanup(root);
  brain();
  const richFields = {
    ...scheduled,
    id: "rich-book",
    round: "Sync with Lead (Pt. 1), core; review",
    contact: { name: "Penelope, Steward (Ithaca); lead", role: "Steward" },
    format: "Video, Zoom (room 2); 45 minutes",
  };
  await apply(richFields);
  await apply({
    ...richFields,
    id: "rich-rebook",
    kind: "rebooked",
    startsAt: "2026-07-18T19:30:00+03:00",
    format: "Phone, bridge (pin 99); 20 minutes",
  });
  expect(raw(prep)).toContain(
    "- [watch] Sync with Lead (Pt. 1), core; review with Penelope, Steward (Ithaca); lead, 2026-07-18T19:30:00+03:00 (Europe/Athens); Phone, bridge (pin 99); 20 minutes",
  );

  // 3. Invalid clocks in interview-prep.md (bad offset, unknown zone, non-ISO timestamp) still refuse invalid-clock.
  for (const badLine of [
    "- [watch] Watch with Penelope, 2026-07-16T19:30:00+02:00 (Europe/Athens); Video, Zoom (link to follow); 45 minutes",
    "- [watch] Watch with Penelope, 2026-07-16T19:30:00+03:00 (Mars/Olympus); Video, Zoom (link to follow); 45 minutes",
    "- [watch] Watch with Penelope, 2026-07-16 (UTC); Video, 25 minutes",
  ]) {
    cleanup(root);
    brain();
    write(prep, doc("opportunity", `## Upcoming calls\n\n${badLine}\n`, "deadline: 2026-07-16\n"));
    const before = snapshot();
    expect(await cli(scheduled, undefined, 1)).toMatchObject({
      status: "refused",
      reason: "invalid-clock",
      path: prep,
      applied: [],
    });
    expect(snapshot()).toEqual(before);
  }

  // 4. Genuinely ambiguous input containing two ISO timestamp+zone clauses refuses invalid-calls without guessing.
  cleanup(root);
  brain();
  const ambiguousFormat = {
    ...scheduled,
    id: "ambiguous-format",
    format: "Moved from, 2026-07-15T10:00:00Z (UTC); Video",
  };
  const beforeAmb = snapshot();
  expect(await cli(ambiguousFormat, undefined, 1)).toMatchObject({
    status: "refused",
    reason: "invalid-calls",
    path: prep,
    applied: [],
  });
  expect(snapshot()).toEqual(beforeAmb);
});

test("configured opportunities directory with a trailing slash canonicalizes across taxonomy, fallback, links and previews while refusing unsafe dirs", async () => {
  // 1. taxonomy.types.opportunity.dir with trailing slash.
  brain();
  const cfg1 = JSON.parse(raw("brain.config.json"));
  cfg1.taxonomy.types.opportunity.dir = dir + "/";
  write("brain.config.json", JSON.stringify(cfg1));
  const applied1 = await apply(scheduled);
  expect(applied1.paths.every((p: string) => !p.includes("//"))).toBe(true);
  expect(raw(prep)).toContain(`[[${dir}/ithaca/status]]`);
  expect(raw(prep)).toContain(`[[${dir}/ithaca/research]]`);
  expect(raw(status)).toContain(`[[${dir}/ithaca/interview-prep]]`);
  expect(raw(pipeline)).toContain(`[[${dir}/ithaca/status]]`);
  const beforePipe = raw(pipeline);
  const pipeCheck = await runCliInProcess(root, ["jobs", "pipeline", "--json"]);
  expect(pipeCheck.code, pipeCheck.stderr).toBe(0);
  expect(raw(pipeline)).toBe(beforePipe);

  // 2. Module opportunitiesDir fallback with trailing slash (both omitted taxonomy override and dir: null).
  for (const taxonomyTypes of [undefined, { opportunity: { dir: null } }]) {
    cleanup(root);
    brain();
    write(
      "brain.config.json",
      JSON.stringify({
        modules: {
          "@schlessera/brain-module-jobs": {
            criteria: "voyage/criteria.md",
            opportunitiesDir: dir + "/",
          },
        },
        taxonomy: {
          ...(taxonomyTypes ? { types: taxonomyTypes } : {}),
          canonical: { currentFocus: focus },
        },
      }),
    );
    const applied2 = await apply(scheduled);
    expect(applied2.paths.every((p: string) => !p.includes("//"))).toBe(true);
    expect(raw(prep)).toContain(`[[${dir}/ithaca/status]]`);
    expect(raw(status)).toContain(`[[${dir}/ithaca/interview-prep]]`);
  }

  // 3. Unsafe directory paths (root-relative ".", "./", dotfile dir, double trailing slash) still refuse unsafe-path.
  for (const badDir of [".", "./", ".hidden/", dir + "//"]) {
    cleanup(root);
    brain();
    const cfgBad = JSON.parse(raw("brain.config.json"));
    cfgBad.taxonomy.types.opportunity.dir = badDir;
    write("brain.config.json", JSON.stringify(cfgBad));
    const beforeBad = snapshot();
    expect(await cli(scheduled, undefined, 1)).toMatchObject({
      status: "refused",
      reason: "unsafe-path",
      applied: [],
    });
    expect(snapshot()).toEqual(beforeBad);
  }
});
