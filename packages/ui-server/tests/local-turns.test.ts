/** Trusted local turns with an isolated worker (#3137): `./helpers/local-turns.ts` holds the shared cases. */
import { expect, spyOn } from "bun:test";
import { existsSync, linkSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { offlineClaudeSuite } from "../../../tests/helpers/offline-claude-suite";
import { createApp } from "../src/app";
import * as resolver from "../src/capabilities/resolver";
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

test("packages shared with a package cache keep isolation; a linked protected file is refused by name (#3140)", async () => {
  const place = repository(),
    cache = join(place.brain, "../cache");
  mkdirSync(cache);
  mkdirSync(join(place.brain, "node_modules/zod"));
  writeFileSync(join(cache, "index.js"), "export {};\n");
  linkSync(join(cache, "index.js"), join(place.brain, "node_modules/zod/index.js"));
  writeFileSync(join(cache, "config.ts"), "export default {};\n");
  const config = join(place.brain, "brain.config.ts");
  symlinkSync(join(cache, "config.ts"), config);
  const client = await start(place);
  const refused = await client.turn("Who mends the sails?");
  expect(refused).toMatchObject({ type: "error", code: "CAPABILITY_UNAVAILABLE" });
  expect(refused.message).toBe(
    "This repository's protected files could not be checked, so an isolated agent cannot start. brain.config.ts is a symlink",
  );
  expect(requests()).toEqual([]);
  expect(localWorkerDirectories()).toEqual([]);

  rmSync(config);
  succeeded(await client.turn("Who mends the sails?"));
  expect(requests()).toHaveLength(1);
}, 90_000);

test("a turn whose live checks pass is still refused when its own capability is not available (#3135)", async () => {
  const create = resolver.createCapabilityResolver,
    asked: string[] = [];
  let refuse = true;
  const spy = spyOn(resolver, "createCapabilityResolver").mockImplementation((options) => {
    const real = create(options);
    return {
      ...real,
      async require(id, signal) {
        asked.push(id);
        if (refuse && id === "agent_turns")
          throw new resolver.CapabilityUnavailableError(id, "probe_timeout");
        return real.require(id, signal);
      },
    };
  });
  try {
    const client = await start(repository());
    const refused = await client.turn("Who mends the sails?");
    expect(refused, "LOCAL_TURN_ASKS_FOR_ITS_CAPABILITY").toMatchObject({
      type: "error",
      code: "CAPABILITY_UNAVAILABLE",
    });
    expect(asked).toContain("agent_turns");
    expect(requests()).toEqual([]);
    expect(localWorkerDirectories()).toEqual([]);
    refuse = false;
    succeeded(await client.turn("Who mends the sails?"));
  } finally {
    spy.mockRestore();
  }
}, 90_000);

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
