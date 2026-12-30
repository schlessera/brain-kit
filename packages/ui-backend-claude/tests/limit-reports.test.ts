import { expect, test } from "bun:test";
import type { WorkerLimitHit } from "@schlessera/brain-host-runtime";
import { mergeLimitReports } from "../src/limit-reports.js";

const hit = (over: Partial<WorkerLimitHit> = {}): WorkerLimitHit =>
  ({ source: "cgroup", limit: "memory", events: 2, ...over }) as WorkerLimitHit;

test("each limit is reported once, with its events summed across workers", () => {
  const first = { hits: [hit()], fatal: false };
  const merged = mergeLimitReports([first, { hits: [hit({ events: 3 })], fatal: false }]);
  expect(merged).toEqual({ hits: [hit({ events: 5 })], fatal: false });
  expect(first.hits[0]!.events, "INPUT_REPORT_UNCHANGED").toBe(2);
});

test("an uncounted hit makes the merged count unknown, and one fatal worker makes it fatal", () => {
  expect(
    mergeLimitReports([
      { hits: [hit()], fatal: true },
      { hits: [hit({ events: null })], fatal: false },
    ]),
  ).toEqual({ hits: [hit({ events: null })], fatal: true });
});

test("the same limit from another source stays its own hit", () => {
  const other = hit({ source: "turn_temp" as WorkerLimitHit["source"] });
  expect(mergeLimitReports([{ hits: [hit(), other], fatal: false }]).hits).toHaveLength(2);
  expect(mergeLimitReports([])).toEqual({ hits: [], fatal: false });
});
