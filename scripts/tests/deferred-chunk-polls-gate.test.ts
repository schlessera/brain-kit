import { expect, test } from "bun:test";
import { checkDeferredChunkPolls } from "../checks/check-deferred-chunk-polls.js";

const file = "packages/ui-react/tests/browser/raft.pointer.tsx";
const head = [
  'import { expect, test, vi } from "vitest";',
  'import { keepChunkCold } from "./deferred-chunks.js";',
  'const plan = keepChunkCold("raft-plan", { surface: ["[data-raft-plan]", "Lash the beams"] });',
  'const card = () => document.querySelector("[data-raft-plan] [role=button]");',
];
const check = (...body: string[]) => checkDeferredChunkPolls([...head, ...body].join("\n"), file);

test("a default-timeout wait on a held surface, with no ready() before it, is refused", () => {
  for (const wait of [
    'await expect.poll(() => document.querySelector("[data-raft-plan]")).not.toBeNull();',
    "await expect.poll(card).not.toBeNull();", // through the file's helper
    "await expect.poll(() => card(), { message: 'drawn' }).not.toBeNull();",
    'await expect.poll(() => document.body.textContent).toContain("Lash the beams");', // the matcher names it
    "await vi.waitFor(() => expect(card()).not.toBeNull());",
    'await canvas.findByText("Lash the beams");',
  ]) {
    const findings = check('test("raft", async () => {', `  ${wait}`, "});");
    expect(findings, wait).toEqual([
      `${file}:6: this wait uses the 1 s default on plan's held chunk; await plan.ready() earlier in the test (the chunk's own promise), not a longer timer`,
    ]);
  }
});

test("a wait after the chunk's ready() in the same test, through a helper or not, passes", () => {
  expect(
    check(
      'test("raft", async () => {',
      "  await plan.ready();",
      "  await expect.poll(card).not.toBeNull();",
      "});",
    ),
  ).toEqual([]);
  expect(
    check(
      "async function loaded() { await plan.ready(); }",
      'test("raft", async () => {',
      "  await loaded();",
      "  await expect.poll(card).not.toBeNull();",
      "});",
    ),
  ).toEqual([]);
});

test("ready() in another test, or after the wait, does not count", () => {
  const findings = check(
    'test("first", async () => { await plan.ready(); });',
    'test("raft", async () => {',
    "  await expect.poll(card).not.toBeNull();",
    "  await plan.ready();",
    "});",
  );
  expect(findings).toHaveLength(1);
  expect(findings[0]).toStartWith(`${file}:7:`);
});

test("an explicit or unreadable timeout, and waits on eager UI, are not the gate's", () => {
  expect(
    check(
      'test("raft", async () => {',
      "  await expect.poll(card, { timeout: 5_000 }).not.toBeNull();",
      "  await expect.poll(card, WATCHDOG).not.toBeNull();",
      "  await expect.poll(card, { ...WATCHDOG, message: 'drawn' }).not.toBeNull();",
      '  await expect.poll(() => document.querySelector("[data-composer]")).not.toBeNull();',
      "});",
    ),
  ).toEqual([]);
});

test("a file without keepChunkCold is not read", () => {
  expect(
    checkDeferredChunkPolls(
      'await expect.poll(() => document.querySelector("[data-raft-plan]")).not.toBeNull();',
      file,
    ),
  ).toEqual([]);
});

test("a declaration the gate cannot read is refused", () => {
  for (const declaration of [
    'keepChunkCold("raft-plan", { surface: ["[data-raft-plan]"] });',
    'const plan = keepChunkCold("raft-plan", { surface: SURFACES });',
    'const plan = keepChunkCold("raft-plan", { surface: [SELECTOR] });',
    'const plan = keepChunkCold("raft-plan", { surface: [] });',
  ]) {
    const findings = checkDeferredChunkPolls(declaration, file);
    expect(findings, declaration).toHaveLength(1);
    expect(findings[0]).toContain("keepChunkCold must be assigned to a const");
  }
});
