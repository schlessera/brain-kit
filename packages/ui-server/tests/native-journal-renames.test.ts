import { expect, test } from "bun:test";
import { createExcludedNames, type NamedOperation } from "../src/brain/native-journal-renames.js";

const names = (operations: NamedOperation[]) => {
  const tracked = createExcludedNames("workspaces");
  for (const operation of operations) tracked.add(operation);
  return tracked.resolve();
};
const rename = (from: string, to: string): NamedOperation => ({
  paths: [from, to],
  rename: { from, to },
});

test("a name follows the renames before and after its own operation", () => {
  const { before, after } = names([
    { paths: ["workspaces/ithaca/log.md"] },
    rename("workspaces/ithaca", "notes/scheria"),
    { paths: ["notes/scheria/source.ts", "notes/raft.md"] },
    rename("notes/scheria", "notes/ogygia"),
  ]);
  expect([...before].sort()).toEqual([
    "workspaces/ithaca",
    "workspaces/ithaca/log.md",
    "workspaces/ithaca/source.ts",
  ]);
  expect([...after].sort()).toEqual([
    "notes/ogygia",
    "notes/ogygia/log.md",
    "notes/ogygia/source.ts",
  ]);
});

test("a name used again never stands for its first owner", () => {
  const { before, after } = names([
    rename("workspaces/ithaca", "workspaces/scheria"),
    { paths: ["workspaces/ithaca"] },
    { paths: ["workspaces/ithaca/source.ts"] },
  ]);
  expect(before, "REUSED_NAME_HAS_NO_PREDECESSOR").toEqual(new Set(["workspaces/ithaca"]));
  expect(after).toEqual(
    new Set(["workspaces/scheria", "workspaces/ithaca", "workspaces/ithaca/source.ts"]),
  );
});

test("two directories that swap names keep their own contents", () => {
  const { before, after } = names([
    rename("workspaces/ithaca", "o257-6-0"),
    rename("workspaces/scheria", "workspaces/ithaca"),
    rename("o257-6-0", "workspaces/scheria"),
    { paths: ["workspaces/ithaca/oar.md"] },
  ]);
  expect(before).toEqual(
    new Set(["workspaces/ithaca", "workspaces/scheria", "workspaces/scheria/oar.md"]),
  );
  expect(after).toEqual(
    new Set(["workspaces/ithaca", "workspaces/scheria", "workspaces/ithaca/oar.md"]),
  );
});

test("the work grows with the renames, not with their square", () => {
  const steps = (count: number) =>
    names(
      Array.from({ length: count }, (_, i) => [
        rename(`workspaces/ithaca/oar-${i}`, `workspaces/ithaca/sail-${i}`),
        { paths: [`workspaces/ithaca/sail-${i}/log.md`] },
      ]).flat(),
    ).steps;
  expect(steps(2000), "RENAME_HISTORY_IS_WALKED_ONCE").toBeLessThan(2.1 * steps(1000));
  expect(steps(1000)).toBeLessThanOrEqual(1000 * 40);
});

/** A small directory tree whose files know the name they started with. */
test("every surviving file keeps its first and last name through any order of operations", () => {
  let seed = 4331;
  const pick = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
  for (let round = 0; round < 300; round++) {
    const files = new Map<string, { origin?: string; seen: boolean }>();
    for (const top of ["notes", "workspaces"])
      for (const directory of ["a", "b"])
        for (const file of ["x", "y"])
          files.set(`${top}/${directory}/${file}`, {
            origin: `${top}/${directory}/${file}`,
            seen: false,
          });
    const operations: NamedOperation[] = [];
    const within = (path: string) => path.startsWith("workspaces/");
    const touch = (path: string) => {
      const file = files.get(path)!;
      if (within(path) || (file.origin && within(file.origin))) file.seen = true;
      operations.push({ paths: [path] });
    };
    for (let step = 0; step < 14; step++) {
      const paths = [...files.keys()];
      const path = paths[pick(paths.length)] ?? "";
      const kind = pick(5);
      if (kind === 0 && path) touch(path);
      else if (kind === 1 && path) {
        operations.push({ paths: [path] });
        files.delete(path);
      } else if (kind === 2) {
        const fresh = `${["notes", "workspaces"][pick(2)]}/${"abc"[pick(3)]}/${"xyz"[pick(3)]}`;
        if (files.has(fresh)) continue;
        files.set(fresh, { seen: false });
        touch(fresh);
      } else if (path) {
        // A file, or the directory that holds it, moves to a free name.
        const from = kind === 3 ? path : path.slice(0, path.lastIndexOf("/"));
        const to =
          kind === 3
            ? `${["notes", "workspaces"][pick(2)]}/${"abc"[pick(3)]}/${"xyz"[pick(3)]}`
            : `${["notes", "workspaces"][pick(2)]}/${"abcd"[pick(4)]}`;
        if (paths.some((other) => other === to || other.startsWith(`${to}/`))) continue;
        operations.push(rename(from, to));
        for (const other of paths)
          if (other === from || other.startsWith(`${from}/`)) {
            const file = files.get(other)!;
            files.delete(other);
            files.set(to + other.slice(from.length), file);
            const origin = file.origin;
            if (kind === 3 && (within(other) || within(to) || (origin && within(origin))))
              file.seen = true;
          }
      }
    }
    const { before, after } = names(operations);
    const alive = new Map([...files.values()].map((file) => [file.origin, file]));
    for (const [path, file] of files)
      if (file.seen) {
        expect(after.has(path), `FINAL_NAME ${round} ${path}`).toBe(true);
        if (file.origin) expect(before.has(file.origin), `FIRST_NAME ${round} ${path}`).toBe(true);
      }
    // A first name reported without its file having been named would charge content that never left.
    for (const origin of before) {
      const file = alive.get(origin);
      if (file) expect(file.seen, `UNNAMED_FILE ${round} ${origin}`).toBe(true);
    }
  }
});
