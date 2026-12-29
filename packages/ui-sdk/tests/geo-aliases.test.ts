import { expect, test } from "bun:test";

import * as geo from "@schlessera/brain-geo";
import * as geoServer from "@schlessera/brain-geo/server";

import * as client from "../src/index.js";
import * as protocol from "../src/protocol.js";
import * as server from "../src/server/index.js";

// Geo names have one public home (#2770). Identity, not the name, is compared:
// the SDK may export its own function that happens to share a name.
for (const [entry, exports] of Object.entries({ client, protocol, server })) {
  test(`the ${entry} entry repeats no geo export`, () => {
    const geoValues = new Set<unknown>([...Object.values(geo), ...Object.values(geoServer)]);
    expect(geoValues.size).toBeGreaterThan(10);

    const repeated = Object.entries(exports)
      .filter(([, value]) => typeof value !== "string" && geoValues.has(value))
      .map(([name]) => name);

    expect(repeated).toEqual([]);
  });
}
