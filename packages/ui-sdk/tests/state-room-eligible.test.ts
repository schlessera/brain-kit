import { expect, test } from "bun:test";
import { FIRST_PARTY_FAILURE_CLASSES, stateRoomEligible } from "../src/protocol.js";

const WITHOUT_ROOM = ["session_too_large", "worker_state_busy", "worker_state_exceeded"];

test("only a turn that never ran or passed its state limit reports no state room (#2492)", () => {
  const classes: string[] = Object.values(FIRST_PARTY_FAILURE_CLASSES);
  expect(classes.length).toBeGreaterThan(30);
  expect(
    classes.filter((errorClass) => !stateRoomEligible({ errorClass })).sort(),
    "CLASSES_WITHOUT_STATE_ROOM",
  ).toEqual(WITHOUT_ROOM);
});

test("a successful turn, and one whose failure names no known class, may report it", () => {
  for (const failure of [undefined, null, {}, { errorClass: "a_later_class" }])
    expect(stateRoomEligible(failure), JSON.stringify(failure)).toBe(true);
});
