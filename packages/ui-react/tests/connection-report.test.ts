/**
 * The connection report's text (#1720): an allowlist, one line per fact, with
 * unknowns kept unknown. Times are 2026-07-12 UTC.
 */
import { describe, expect, test } from "bun:test";

import type { HostBuild } from "../src/lib/build-identity.js";
import { hostBuild } from "../src/lib/build-identity.js";
import { browserCopy, connectionReport } from "../src/lib/connection-report.js";
import { createConnectionLog } from "../src/stores/connection-log.js";

type Log = ReturnType<typeof createConnectionLog>;
type Step = [string, (log: Log) => void];
const at = (time: string) => Date.parse(`2026-07-12T${time}Z`);
const mono = (ms: number) => ms - at("08:00:00");
const PHONE = {
  userAgent:
    "Mozilla/5.0 (Linux; Android 16; Oikos 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.7390.55 Mobile Safari/537.36",
  coarse: true,
  shortSide: 412,
};
const CLIENT = {
  release: "0.41.2",
  sourceCommit: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
};
const HOST: HostBuild = { state: "known", build: CLIENT };

function report(steps: Step[], until: string, host = HOST) {
  let now = at("09:12:04");
  const log = createConnectionLog({
    clock: { now: () => now, mono: () => mono(now) },
    page: { hidden: false, online: true },
  });
  for (const [time, step] of steps) {
    now = at(time);
    step(log);
  }
  return connectionReport(
    log.store.getState(),
    { at: at(until), mono: mono(at(until)) },
    CLIENT,
    host,
    PHONE,
  );
}
const open = (log: Log) => log.transport("connected");
const ready = (log: Log) => log.session("ready");
const resync = (log: Log) => log.session("resync");
const lost = (log: Log) => log.closed({ code: 1006, opened: true });
const failed = (log: Log) => log.closed({ code: 1006, opened: false });
const hide = (log: Log) => log.visibility(true);
const show = (log: Log) => log.visibility(false);
const settled: Step[] = [
  ["09:12:05", (log) => log.host("connected")],
  ["09:12:06", open],
  ["09:12:06", resync],
  ["09:12:07", ready],
];
/** Example B of the approved design: lost in the background, found on resume. */
const exampleB: Step[] = [
  ...settled,
  ["10:40:00", hide],
  ["10:46:05", show],
  ["10:46:05", lost],
  ["10:46:20", failed],
  ["10:46:40", open],
  ["10:46:40", resync],
  ["10:47:18", ready],
  ["11:25:30", (log) => log.host("connected")],
];

describe("the connection report", () => {
  test("Clear leaves the report no surer than the evidence", () => {
    const clear = (log: Log) => log.clear();
    expect(
      report([...settled, ["10:40:00", hide], ["10:46:05", show], ["10:46:06", clear]], "10:47:00")
        .text,
    ).toContain("live connection   open · not confirmed since this tab came back\n");
  });

  test("example B reads as approved, whole", () => {
    const parse = (log: Log) => log.error("PARSE_ERROR");
    const { text, filename } = report(
      [...exampleB, ["11:25:40", parse], ["11:25:41", parse]],
      "11:26:10",
    );
    expect(filename).toBe("brain-connection-2026-07-12.txt");
    expect(text).toBe(
      `Brain connection report · 2026-07-12 11:26 UTC
This tab only · window 09:12:04–11:26:10 (2h 14m) · unobserved 6m 05s (background)
Now
  browser network   says online
  host (http)       reachable · checked 11:25:30
  live connection   open
  session           in sync
This window
  disconnects 1 · failed attempts 1
  down 35s observed · 1 loss not observed
  recovery (to session ready) last ≥ 1m 13s · longest ≥ 1m 13s
  last loss · lost while in background (10:40:00–10:46:05) · down 35s observed · span unknown · recovery ≥ 1m 13s · from resume; loss time not observed
Events (newest first)
  10:47:18  session ready
  10:46:40  session resynchronising
  10:46:40  socket open
  10:46:20  attempt failed · close 1006
  10:46:05  socket closed · close 1006 · noticed on resume
  10:40:00  tab hidden → 10:46:05 visible (not observed)
  09:12:07  session ready
  09:12:06  session resynchronising
  09:12:06  socket open
  09:12:05  host probe · reachable
Errors seen (codes only): PARSE_ERROR ×2
Build: tab 0.41.2 a1b2c3d · host 0.41.2 a1b2c3d
Browser: Chromium 141 · phone
Host: ‹host› (address not included)`,
    );
  });

  test("a session that reports nothing leaves recovery not measured, and the host's build unreported", () => {
    const { text } = report(
      [
        ["09:12:06", open],
        ["10:00:00", lost],
        ["10:00:30", open],
      ],
      "10:10:00",
      { state: "signed-out" },
    );
    expect(text).toContain("  recovery not measured (session readiness not reported)\n");
    expect(text).toContain("  session           not reported\n");
    expect(text).toContain("  host (http)       not observed\n");
    expect(text).toContain("Errors seen (codes only): none\n");
    expect(text).toContain("host not read (signed out)\n");
  });

  test("dropped events move the figures' start, and an open gap has no end", () => {
    const steps: Step[] = [...settled];
    for (let i = 0; i < 240; i++) steps.push(["10:00:00", failed]);
    steps.push(["10:30:00", hide]);
    const { text } = report(steps, "10:31:00");
    expect(text).toContain("\nOlder events dropped · 200 kept · figures since 10:00:00\n");
    expect(text).toContain("\n  10:30:00  tab hidden → now (not observed)\n");
  });

  test("nothing a host or a page could plant reaches the text", () => {
    const planted = [
      "https://penelope:olive-tree@ithaca.example/ws?token=scylla#charybdis",
      "/srv/ithaca/oikos/letters.md",
      "Bearer scylla-charybdis",
      "The suitors are eating the stores.",
    ];
    const { text } = report(
      [...settled, ...planted.map((value): Step => ["10:00:00", (log) => log.error(value)])],
      "10:10:00",
      hostBuild({
        software: { release: planted[0], sourceCommit: planted[1], path: planted[1] },
        version: planted[2],
        cronJobs: [{ name: "loom", lastStderr: planted[3] }],
      }),
    );
    for (const value of planted) expect(text).not.toContain(value);
    expect(text).not.toMatch(/https?:|:\/\/|\/srv|ithaca|penelope|scylla|suitors|Oikos|Android/i);
    expect(text).toContain("Errors seen (codes only): OTHER ×4\n");
    expect(text).toContain("host not reported\n");
    // The one slash belongs to no path.
    expect(text).not.toContain("/");
  });

  test("the browser is a family, a major version and a form factor", () => {
    const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ";
    const cases: Array<[string, boolean, number, string]> = [
      [PHONE.userAgent, true, 412, "Chromium 141 · phone"],
      [
        `${mac}AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0`,
        false,
        900,
        "Chromium 140 · desktop",
      ],
      [`${mac}Gecko/20100101 Firefox/143.0`, false, 900, "Firefox 143 · desktop"],
      [
        `${mac}AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15`,
        false,
        900,
        "Safari 19 · desktop",
      ],
      [
        "Mozilla/5.0 (iPad; CPU OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/141.0 Mobile/15E148 Safari/604.1",
        true,
        820,
        "iOS WebKit 18 · tablet",
      ],
      ["Penelope's loom /srv/ithaca", true, 390, "other · phone"],
    ];
    for (const [userAgent, coarse, shortSide, copy] of cases)
      expect(browserCopy({ userAgent, coarse, shortSide })).toBe(copy);
  });
});
