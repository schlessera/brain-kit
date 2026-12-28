import { afterEach, expect, test, spyOn } from "bun:test";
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
  "unsupported pipeline stage": () =>
    write(dir + "/pylos/status.md", statusText.replace("stage: applied", "stage: unknown")),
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
  "malformed pipeline": () => write(pipeline, doc("index", "", "registry: { columns: [stage] }\n")),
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
    expect(await cli(scheduled, undefined, 1)).toMatchObject({ status: "refused", applied: [] });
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
