/** The application policy both backends build from the shared operation table (#2491). */
import { expect, test } from "bun:test";
import {
  BRAIN_APPLICATION_TOOLS,
  brainApplicationPolicyFor,
  createKeyedLock,
  type BrainApplicationOperation,
  type StartTurnRequest,
} from "@schlessera/brain-ui-sdk/server";

const operations = Object.keys(BRAIN_APPLICATION_TOOLS) as BrainApplicationOperation[];
const lock = createKeyedLock();
/** A backend with a prefix of its own and one older alias. */
const namesFor = (operation: BrainApplicationOperation) => [
  `lyre__${BRAIN_APPLICATION_TOOLS[operation]}`,
  ...(operation === "write" ? ["Write"] : []),
];
const policy = (
  req: Partial<StartTurnRequest>,
  allowed: readonly string[] = ["lyre__brain_add", "Write", "brain_archive", "Read"],
) => brainApplicationPolicyFor({ allowed: new Set(allowed), namesFor, req, lock });

test("an ordinary request runs the granted operations and may ask for the rest", () => {
  const result = policy({});
  // Only the backend's own names grant: the bare `brain_archive` does not.
  expect(result.autoAllowed).toEqual(["add", "write"]);
  expect(result.available).toEqual(operations);
  expect(result.enforceAllowedTools).toBeUndefined();
  expect(result.lock).toBe(lock);
});

test("a request nothing can answer is offered only what is granted", () => {
  expect(policy({ noGrantSurface: true })).toMatchObject({
    autoAllowed: ["add", "write"],
    available: ["add", "write"],
  });
  expect(policy({ noGrantSurface: true }, []).available).toEqual([]);
});

test("an autonomous request is offered only what is granted", () => {
  const autonomous = { allowedTools: ["lyre__brain_add"] } as never;
  expect(policy({ autonomous }, ["lyre__brain_add"])).toMatchObject({
    autoAllowed: ["add"],
    available: ["add"],
  });
});

test("a voice request keeps its enforced membership", () => {
  const voice = { posture: "voice", noGrantSurface: true, enforceAllowedTools: true } as const;
  expect(policy(voice, ["lyre__brain_add", "lyre__brain_update"])).toMatchObject({
    autoAllowed: ["add", "update"],
    available: ["add", "update"],
    enforceAllowedTools: true,
  });
});
