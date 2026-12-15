import { expect } from "bun:test";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";

/**
 * A test that asks for a governed turn asserts the profile the turn actually
 * ran under (#6216). The host records a governed turn it cannot protect as a
 * `strict_fallback` and runs it strict instead of refusing it, so a test that
 * only asks for governed stays green while exercising strict. A shared fixture
 * brain's `node_modules` link is one such cause: create it with
 * `createFixtureBrain(root, brain, { linkDependencies: false })`.
 *
 * The failure names the fallback reason the host resolved for the turn.
 */
export function expectRanGoverned(request: StartTurnRequest | undefined, label: string): void {
  const sandbox = request?.workerSandbox;
  expect(
    { profile: sandbox?.profile, fallbackReason: sandbox?.fallbackReason },
    `${label}: the turn ran governed, not a strict fallback`,
  ).toEqual({ profile: "governed", fallbackReason: undefined });
}
