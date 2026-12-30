import { expect, test } from "bun:test";
import * as claudeEnv from "../../ui-backend-claude/src/config/env.js";
import * as piEnv from "../../ui-backend-pi/src/config/env.js";
import { REVERSE_GEOCODE_ENV_VARS, resolveReverseGeocodeConfig } from "../src/server/index.js";

const DEFAULTS = {
  enabled: true,
  url: "https://nominatim.openstreetmap.org",
  userAgent: "brain-kit-ui/1.0",
  publicServiceEligible: false,
};

test("the geocoding defaults apply to an absent and to an empty environment value (#2492)", () => {
  expect(resolveReverseGeocodeConfig({})).toEqual(DEFAULTS);
  expect(
    resolveReverseGeocodeConfig(
      Object.fromEntries(REVERSE_GEOCODE_ENV_VARS.map(({ name }) => [name, ""])),
    ),
  ).toEqual(DEFAULTS);
  const documented = Object.fromEntries(
    REVERSE_GEOCODE_ENV_VARS.map((spec) => [spec.name, spec.default]),
  );
  expect(documented).toMatchObject({
    NOMINATIM_URL: DEFAULTS.url,
    NOMINATIM_USER_AGENT: DEFAULTS.userAgent,
  });
});

test("each variable overrides its own setting", () => {
  expect(
    resolveReverseGeocodeConfig({
      BRAIN_UI_REVERSE_GEOCODE: "off",
      NOMINATIM_URL: "https://maps.ithaca.example",
      NOMINATIM_USER_AGENT: "ithaca-harbour/1",
      NOMINATIM_PUBLIC_SERVICE_ELIGIBLE: "yes",
    }),
  ).toEqual({
    enabled: false,
    url: "https://maps.ithaca.example",
    userAgent: "ithaca-harbour/1",
    publicServiceEligible: true,
  });
});

test.each([
  ["claude", claudeEnv],
  ["pi", piEnv],
] as const)("the %s backend documents and resolves exactly the shared settings", (_, env) => {
  for (const spec of REVERSE_GEOCODE_ENV_VARS)
    expect(env.ENV_VARS.find((entry) => entry.name === spec.name)).toEqual(spec);
  const previous = process.env.NOMINATIM_URL;
  process.env.NOMINATIM_URL = "https://maps.ithaca.example";
  try {
    expect(env.reverseGeocodeConfig()).toEqual({
      ...resolveReverseGeocodeConfig(process.env),
      url: "https://maps.ithaca.example",
    });
    expect(env.resolveEnv().nominatimUrl).toBe("https://maps.ithaca.example");
  } finally {
    if (previous === undefined) delete process.env.NOMINATIM_URL;
    else process.env.NOMINATIM_URL = previous;
  }
});
