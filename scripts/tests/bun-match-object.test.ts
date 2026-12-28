import { expect, test } from "bun:test";

test("Bun toMatchObject replaces nested fields with their asymmetric matchers (#5838)", () => {
  const received = { error: { message: "stored", count: 1 } };
  const message = expect.stringContaining("stored");
  const count = expect.any(Number);
  expect(received).toMatchObject({ error: { message, count } });
  // Deliberate read after matching. Compare identity so the matcher cannot
  // participate in its own verification.
  expect(Object.is(received.error.message, message)).toBe(true);
  expect(Object.is(received.error.count, count)).toBe(true);
});

test("literal partial matches and asymmetric equality leave the data intact", () => {
  const received = { message: "stored" };
  expect(received).toMatchObject({ message: "stored" });
  expect(received.message).toBe("stored");
  expect(received).toEqual({ message: expect.any(String) });
  expect(received.message).toBe("stored");
  expect(received).toStrictEqual({ message: expect.stringContaining("stored") });
  expect(received.message).toBe("stored");
  expect(received).toEqual(expect.objectContaining({ message: expect.any(String) }));
  expect(received.message).toBe("stored");
});
