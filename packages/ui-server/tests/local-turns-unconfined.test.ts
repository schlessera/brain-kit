/**
 * Trusted local turns on a machine that cannot isolate a worker (#3137):
 * `./helpers/local-turns.ts` holds the shared cases. The `bwrap` found first
 * here answers as a kernel without namespaces makes it answer.
 */
import { expect } from "bun:test";
import { join } from "node:path";

import { offlineClaudeSuite } from "../../../tests/helpers/offline-claude-suite";
import { CAPTURED, reportedFacts } from "../../ui-react/tests/fixtures/capability-reports";
import { ISOLATION_RULES, localTurnCases } from "./helpers/local-turns";

const { test, start, repository, requests, localWorkerDirectories } = localTurnCases(
  offlineClaudeSuite(import.meta.path, {
    pathFirst: join(import.meta.dir, "fixtures/no-namespaces"),
  }),
  "unconfined",
);

test("the interface's captured report is what this server says (#3139)", async () => {
  const client = await start(repository());
  await fetch(new URL("/api/status/worker-host", client.url), { method: "POST" });
  expect(reportedFacts(CAPTURED.localTrusted), "CAPTURED_FACTS_ARE_THE_SERVERS").toEqual(
    reportedFacts(await client.report()),
  );
}, 60_000);

test.each(ISOLATION_RULES)(
  "a policy with %s refuses the turn before any process or request",
  async (rule, policy) => {
    const client = await start(repository(policy));
    const refused = await client.turn("Record who mends the sails");
    expect(refused).toMatchObject({ type: "error", code: "CAPABILITY_UNAVAILABLE" });
    expect(refused.message).toContain(rule);
    expect(requests()).toEqual([]);
    expect(localWorkerDirectories()).toEqual([]);
  },
  60_000,
);
