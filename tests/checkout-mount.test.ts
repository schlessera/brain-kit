/**
 * Hosted CI keeps its checkout outside /tmp, so these run single cases of files
 * that depend on `tests/helpers/checkout-mount.ts` and `host-fixture-dir.ts` in
 * a sandbox that mounts this checkout below /tmp instead (#6712).
 */
import { test } from "bun:test";
import { runCaseWithCheckoutBelow } from "./helpers/checkout-mount";

const GOOGLE = "packages/ui-server/tests/google-credential.test.ts";

test.each([
  [
    "a probe under a private /tmp",
    "packages/ui-backend-claude/tests/native-route-qualification.test.ts",
    "unavailable native guard library leaves inactive imports working",
  ],
  [
    "a fixture on the host outside /tmp",
    GOOGLE,
    "google: a probe step that throws answers probe_failed",
  ],
  [
    "a fixture outside every temp area",
    GOOGLE,
    "google: a home inside or holding what the SSH sync transport binds",
  ],
])(
  "%s works in a checkout below /tmp",
  (_name, file, only) => runCaseWithCheckoutBelow("/tmp", file, only, { env: { TMPDIR: "/tmp" } }),
  70_000,
);
