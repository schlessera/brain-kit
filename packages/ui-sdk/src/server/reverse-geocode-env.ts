import { envFlag } from "@schlessera/brain-common/internal/env";
import type { ReverseGeocodeConfig } from "./reverse-geocode.js";

const DEFAULT_URL = "https://nominatim.openstreetmap.org";
const DEFAULT_USER_AGENT = "brain-kit-ui/1.0";

/**
 * One environment variable of the location tool, as an `ENV_VARS` entry.
 *
 * @experimental Backend toolkit (#2492); may change before 1.0.
 */
export interface ReverseGeocodeEnvVar {
  name: string;
  description: string;
  default: string;
  required: false;
}

/**
 * The variables {@link resolveReverseGeocodeConfig} reads. A backend spreads
 * them into its own environment descriptor.
 *
 * @experimental Backend toolkit (#2492); may change before 1.0.
 */
export const REVERSE_GEOCODE_ENV_VARS: readonly ReverseGeocodeEnvVar[] = [
  {
    name: "BRAIN_UI_REVERSE_GEOCODE",
    description:
      '"0"/"off"/"false" disables reverse geocoding in the location tool ' +
      "(raw coordinates only).",
    default: "enabled",
    required: false,
  },
  {
    name: "NOMINATIM_PUBLIC_SERVICE_ELIGIBLE",
    description:
      "Explicit informed public Nominatim eligibility; enabled alone does not qualify. Configure a suitable endpoint for excluded uses.",
    default: "false",
    required: false,
  },
  {
    name: "NOMINATIM_URL",
    description: "Reverse-geocoding endpoint.",
    default: DEFAULT_URL,
    required: false,
  },
  {
    name: "NOMINATIM_USER_AGENT",
    description: "Identifying User-Agent for Nominatim (usage-policy requirement).",
    default: DEFAULT_USER_AGENT,
    required: false,
  },
];

/**
 * The location tool's geocoding service, from the environment the caller read.
 * An empty URL or User-Agent takes the default, as an unset one does.
 *
 * @experimental Backend toolkit (#2492); may change before 1.0.
 */
export function resolveReverseGeocodeConfig(
  env: Readonly<Record<string, string | undefined>>,
): ReverseGeocodeConfig {
  return {
    enabled: envFlag(env.BRAIN_UI_REVERSE_GEOCODE, true),
    url: env.NOMINATIM_URL || DEFAULT_URL,
    userAgent: env.NOMINATIM_USER_AGENT || DEFAULT_USER_AGENT,
    publicServiceEligible: envFlag(env.NOMINATIM_PUBLIC_SERVICE_ELIGIBLE, false),
  };
}
