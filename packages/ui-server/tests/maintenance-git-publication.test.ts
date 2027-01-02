import { expect, test } from "bun:test";
import {
  routineMaintenance,
  captureMaintenanceStdout,
  maintenanceResult,
  routineMaintenanceRequest,
} from "../src/brain/maintenance-git-publication.js";
const ok = JSON.stringify([{ step: "git", result: "ok — packed 7 loose object(s)" }]);
test("maintain argv matches the executable and immediate subcommand only", () => {
  for (const argv of [
    ["brain", "maintain", "--json"],
    ["/ithaca/.bin/brain", "maintain"],
    ["bun", "scripts/brain-cli.ts", "maintain"],
    [process.execPath, "--config=/dev/null", "--no-env-file", "/ithaca/brain.ts", "maintain"],
    ["bun", "run", "scripts/brain-cli.ts", "maintain"],
    ["bun", "--no-env-file", "run", "--config=/dev/null", "scripts/brain-cli.ts", "maintain"],
  ])
    expect(routineMaintenance(argv), "MAINTAIN_ARGV_ACCEPTS_CLI").toBe(true);
  for (const argv of [
    ["git", "-C", "/ithaca/brain", "tag", "maintain"],
    ["brain", "read", "maintain"],
    ["bun", "-e", "brain", "maintain"],
    ["bun", "other.ts", "brain", "maintain"],
    ["brain", "module", "maintain"],
    ["bun", "run", "other.ts", "brain", "maintain"],
    ["bun", "run", "run", "scripts/brain-cli.ts", "maintain"],
    ["bun", "run", "scripts/brain-cli.ts", "index", "maintain"],
    ["brain", "run", "maintain"],
  ])
    expect(routineMaintenance(argv), "MAINTAIN_ARGV_REJECTS_OTHER_COMMANDS").toBe(false);
});
test("only a zero exit and a complete parsed Git-ok report permit Git publication", () => {
  expect(maintenanceResult(0, ok).reason === null).toBe(true);
  for (const [code, output] of [
    [1, ok],
    [2, ok],
    [0, ok.slice(0, -2)],
    [0, '{"step":"git","result":"ok — packed 7 loose object(s)'],
    [0, "Maintenance run:\n  git        ok — packed 7 loose object(s)"],
    [0, JSON.stringify([{ step: "git", result: "skipped — packing_headroom" }])],
    [0, JSON.stringify([{ step: "git", result: "FAILED — refused" }])],
    [
      0,
      JSON.stringify([
        { step: "git", result: "ok — packed 7 loose object(s)" },
        { step: "git", result: "FAILED" },
      ]),
    ],
  ] as const)
    expect(
      maintenanceResult(code, output).reason === null,
      "GIT_PUBLICATION_REQUIRES_COMPLETE_ZERO_EXIT",
    ).toBe(false);
});
test("host requests JSON while preserving explicit human presentation", () => {
  expect(routineMaintenanceRequest(["brain", "maintain"])?.argv).toEqual([
    "brain",
    "maintain",
    "--json",
  ]);
  expect(routineMaintenanceRequest(["brain", "maintain", "--human", "--"])?.argv).toEqual([
    "brain",
    "maintain",
    "--human",
    "--json",
    "--",
  ]);
  const report = JSON.stringify([
    { step: "git", result: "ok — packed 7 loose object(s)" },
    {
      step: "stats",
      result: "ok",
      trends: { verdicts: [{ state: "warning", message: "Ithaca awaits supplies" }] },
    },
  ]);
  expect(maintenanceResult(0, report, true).stdout, "HUMAN_MAINTENANCE_OUTPUT_UNCHANGED").toBe(
    "Maintenance run:\n\n  git        ok — packed 7 loose object(s)\n  stats      ok\n    Ithaca awaits supplies\n",
  );
});
test("capture waits for completed output independently of the caller's reader", async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const report = captureMaintenanceStdout(
    new ReadableStream({
      start(value) {
        controller = value;
      },
    }),
  );
  const finished = report.finish(0, false);
  controller.enqueue(new TextEncoder().encode(ok));
  controller.close();
  const result = await finished;
  expect(result.reason, "DRAIN_COMPLETION_AUTHORIZES_GIT").toBeNull();
  report.send(result.stdout);
  expect(await new Response(report.stream).text()).toBe(ok);
});
const streamed = (...chunks: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  });
const MIB = 1024 * 1024;
test("a report past the host's bound is held in fixed memory and named, never shown as a prefix", async () => {
  let left = 192;
  const large = captureMaintenanceStdout(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (left-- > 0) controller.enqueue(new Uint8Array(MIB).fill(32));
        else controller.close();
      },
    }),
  );
  Bun.gc(true);
  const before = process.memoryUsage().rss;
  const oversized = await large.finish(0, false);
  Bun.gc(true);
  expect(process.memoryUsage().rss - before, "REPORT_CAPTURE_HAS_FIXED_BYTE_BOUND").toBeLessThan(
    96 * MIB,
  );
  expect(left, "OVERSIZED_REPORT_IS_STILL_DRAINED").toBeLessThan(0);
  expect(oversized.reason).toBe("maintenance_report_too_large");
  expect(JSON.parse(oversized.stdout), "OVERSIZED_REPORT_IS_NAMED").toEqual([
    {
      step: "report",
      result: `FAILED — maintenance_report_too_large: the report is larger than ${MIB} bytes`,
    },
  ]);
});
test("a report the host cannot use replaces the held prefix in both presentations", async () => {
  const prefix = new TextEncoder().encode(ok.slice(0, 20)),
    failing = () =>
      new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(prefix),
        pull: (controller) => controller.error(new Error("the harbour chain broke")),
      });
  for (const human of [false, true])
    for (const [stream, reason, cause] of [
      [
        failing(),
        "maintenance_report_read_failed",
        "the host could not read all of the command's output",
      ],
      [
        streamed(new Uint8Array(MIB).fill(32), new TextEncoder().encode(ok)),
        "maintenance_report_too_large",
        `the report is larger than ${MIB} bytes`,
      ],
    ] as const) {
      const report = await captureMaintenanceStdout(stream).finish(0, human),
        result = `FAILED — ${reason}: ${cause}`;
      expect(report.reason).toBe(reason);
      expect(report.stdout, "UNUSABLE_REPORT_IS_NAMED").toBe(
        human
          ? `Maintenance run:\n\n  report     ${result}\n`
          : JSON.stringify([{ step: "report", result }]),
      );
    }
  // A caller that got the whole output keeps it as JSON; the human form is not rendered from it.
  const whole = JSON.stringify([
    { step: "stats", result: "a".repeat(MIB) },
    { step: "git", result: "ok — packed 7 loose object(s)" },
  ]);
  expect(maintenanceResult(0, whole).stdout, "WHOLE_LARGE_JSON_IS_KEPT").toBe(whole);
  expect(maintenanceResult(0, whole, true).stdout, "LARGE_HUMAN_REPORT_IS_NAMED").toContain(
    "report     FAILED — maintenance_report_too_large",
  );
});
test("a report without exactly one Git step is invalid, and a skipped step is not", () => {
  const packed = { step: "git", result: "ok — packed 7 loose object(s)" },
    index = { step: "index", result: "ok" };
  for (const [rows, reason] of [
    [[], "maintenance_report_invalid"],
    [[index], "maintenance_report_invalid"],
    [[index, packed, packed], "maintenance_report_invalid"],
    [[index, { step: "git", result: "skipped — packing_headroom" }], "git_step_not_ok"],
    [[index, { step: "git", result: "FAILED — refused" }], "git_step_not_ok"],
    [[index, packed], null],
  ] as const)
    expect(
      maintenanceResult(0, JSON.stringify(rows)).reason,
      "GIT_STEP_COUNT_NAMES_THE_REPORT",
    ).toBe(reason);
  expect(maintenanceResult(2, "[]").reason, "EXIT_CODE_STILL_NAMES_THE_FAILURE").toBe(
    "maintenance_failed",
  );
});
