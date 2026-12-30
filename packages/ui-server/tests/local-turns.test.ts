/** Trusted local turns with an isolated worker (#3137): `./helpers/local-turns.ts` holds the shared cases. */
import { expect } from "bun:test";
import { existsSync } from "node:fs";

import { offlineClaudeSuite } from "../../../tests/helpers/offline-claude-suite";
import { createApp } from "../src/app";
import { ISOLATION_RULES, localTurnCases } from "./helpers/local-turns";
import { testServerConfig } from "./helpers/test-config";

const { describe, test, start, repository, requests, succeeded, localWorkerDirectories } =
  localTurnCases(offlineClaudeSuite(import.meta.path), "isolated");

test.each(ISOLATION_RULES)(
  "a policy with %s is enforced, not refused",
  async (_rule, policy) => {
    const client = await start(repository(policy));
    succeeded(await client.turn("Who mends the sails?"));
  },
  60_000,
);

test("the strict profile needs a native snapshot, so it refuses the turn", async () => {
  const client = await start(repository("profiles:\n  interactive: strict\n"));
  const refused = await client.turn("Record it");
  expect(refused).toMatchObject({ type: "error", code: "CAPABILITY_UNAVAILABLE" });
  expect(refused.message).toContain("profiles.interactive: strict");
  expect(requests()).toEqual([]);
}, 60_000);

describe("trust and mode", () => {
  test.each([["claude"], ["pi-anthropic"]])(
    "%s: an untrusted repository's turn starts nothing",
    async (providerId) => {
      const place = repository();
      const client = await start(place, { BRAIN_UI_LOCAL_TRUST: undefined });
      const refused = await client.turn("Record it", { providerId });
      expect(refused).toMatchObject({ type: "error", code: "CAPABILITY_UNAVAILABLE" });
      expect(requests()).toEqual([]);
      expect(existsSync(place.ran)).toBe(false);
      expect(localWorkerDirectories()).toEqual([]);
    },
    60_000,
  );
  test("a hosted server never starts without its boundary", async () => {
    await expect(
      createApp({ config: testServerConfig(repository(), { AGENT_BACKEND: "claude" }) }),
    ).rejects.toThrow(/native/iu);
  });
});
