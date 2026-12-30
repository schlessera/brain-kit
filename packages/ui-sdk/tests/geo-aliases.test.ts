import { expect, test } from "bun:test";

import * as geo from "@schlessera/brain-geo";
import * as geoServer from "@schlessera/brain-geo/server";

import * as client from "../src/index.js";
import * as protocol from "../src/protocol.js";
import * as server from "../src/server/index.js";

// Geo names have one public home (#2770). A function, class or object is compared
// by identity, not name: the SDK may export its own that happens to share a name.
// Two equal numbers or strings are no alias on their own, so a constant counts
// only under geo's name too.
for (const [entry, exports] of Object.entries({ client, protocol, server })) {
  test(`the ${entry} entry repeats no geo export`, () => {
    const geoExports = [...Object.entries(geo), ...Object.entries(geoServer)];
    const geoValues = new Set<unknown>(geoExports.map(([, value]) => value));
    const geoConstants = new Map<string, unknown>(geoExports);
    expect(geoValues.size).toBeGreaterThan(10);

    const repeated = Object.entries(exports)
      .filter(([name, value]) =>
        Object(value) === value ? geoValues.has(value) : geoConstants.get(name) === value,
      )
      .map(([name]) => name);

    expect(repeated).toEqual([]);
  });
}
