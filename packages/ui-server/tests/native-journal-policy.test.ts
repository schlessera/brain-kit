import { expect, test } from "bun:test";
import { freezeNativeJournalPolicy, journalPathScope } from "../src/brain/native-journal-policy.js";
import { NativeJournalPrivateRead } from "../src/brain/native-journal-read.js";

const file = (path: string) => ({ path, kind: "file" as const, bytes: 20 });
test("native admission reads only bounded ignore inputs and freezes them across later edits", async () => {
  const reads: string[] = [];
  const entries = [
    file(".gitignore"),
    file("notes/odysseus.md"),
    file("secret.txt"),
    file("workspaces/voyage/.gitignore"),
    file("workspaces/voyage/draft.tmp"),
  ];
  const original = await freezeNativeJournalPolicy(entries, async (path) => {
    reads.push(path);
    return Buffer.from(path === ".gitignore" ? "secret.txt\n" : "*.tmp\n");
  });
  expect(reads, "NATIVE_ADMISSION_NO_CONTENT_BASELINE").toEqual([
    ".gitignore",
    "workspaces/voyage/.gitignore",
  ]);
  expect(original.ignored("secret.txt")).toBe(true);
  expect(original.ignored("workspaces/voyage/draft.tmp")).toBe(true);
  expect(original.ignored("workspaces/voyage/secret.txt")).toBe(false);
  const subsequent = await freezeNativeJournalPolicy(entries, async () => Buffer.from("notes/\n"));
  expect(subsequent.ignored("secret.txt")).toBe(false);
  expect(subsequent.ignored("notes/odysseus.md")).toBe(true);
  expect(original.ignored("notes/odysseus.md"), "NATIVE_RULES_FROZEN_PER_TURN").toBe(false);
  original.cover(["secret.txt"]);
  expect(original.ignored("secret.txt")).toBe(false);
});

test("ignored parent directories remain excluded, while raw Git reference coverage is retained", async () => {
  const policy = await freezeNativeJournalPolicy(
    [file(".gitignore"), file("hidden/.gitignore")],
    async (path) => Buffer.from(path === ".gitignore" ? "hidden/\n.git/\n" : "!odysseus.md\n"),
  );
  expect(policy.ignored("hidden/odysseus.md"), "NATIVE_IGNORE_PARENT_NOT_RESURRECTED").toBe(true);
  expect(policy.ignored(".git/HEAD")).toBe(false);
  expect(policy.ignored("workspaces/voyage/.git/refs/heads/main")).toBe(false);
  expect(journalPathScope(".git/objects/aa/bb")).toBeNull();
  expect(journalPathScope("notes/.git/HEAD")).toBeNull();
});

test("a refused checkout's rules leave the brain's rules and other checkouts in force", async () => {
  const entries = [
    file(".gitignore"),
    { path: "workspaces/raft/.gitignore", kind: "symlink" as const, bytes: 12 },
    file("workspaces/raft/hold/.gitignore"),
    file("workspaces/voyage/.gitignore"),
  ];
  const read = async (path: string) =>
    Buffer.from(path === ".gitignore" ? "secret.txt\n" : "*.tmp\n");
  await expect(
    freezeNativeJournalPolicy(entries, read),
    "ISOLATION_IS_THE_CALLERS_CHOICE",
  ).rejects.toThrow("bounded regular file");
  const policy = await freezeNativeJournalPolicy(entries, read, [], { isolateCheckouts: true });
  expect([...policy.refusedCheckouts.keys()], "REFUSED_CHECKOUT_NAMED").toEqual([
    "workspaces/raft",
  ]);
  expect(policy.ignored("workspaces/raft/hold/a.tmp"), "REFUSED_CHECKOUT_IGNORES_NOTHING").toBe(
    false,
  );
  expect(policy.ignored("workspaces/voyage/a.tmp"), "OTHER_CHECKOUT_RULES_HOLD").toBe(true);
  expect(policy.ignored("secret.txt"), "BRAIN_RULES_HOLD").toBe(true);
  await expect(
    freezeNativeJournalPolicy([{ path: ".gitignore", kind: "symlink", bytes: 12 }], read, [], {
      isolateCheckouts: true,
    }),
    "BRAIN_RULES_STILL_REFUSE",
  ).rejects.toThrow("bounded regular file");
});

test("native ignore inputs reject symlinks and excessive sizes before reading", async () => {
  let reads = 0;
  const read = async () => {
    reads++;
    return Buffer.alloc(0);
  };
  await expect(
    freezeNativeJournalPolicy([{ path: ".gitignore", kind: "symlink", bytes: 12 }], read),
  ).rejects.toThrow("bounded regular file");
  await expect(
    freezeNativeJournalPolicy([{ path: ".gitignore", kind: "file", bytes: 1024 * 1024 + 1 }], read),
  ).rejects.toThrow("bounded regular file");
  expect(reads).toBe(0);
});

test("inspect workspace policy reads no checkout ignore files and cannot be covered back in", async () => {
  const reads: string[] = [];
  const policy = await freezeNativeJournalPolicy(
    [
      file(".gitignore"),
      file("workspaces/ithaca/.gitignore"),
      { path: "workspaces/ithaca/nested/.gitignore", kind: "symlink", bytes: 0 },
    ],
    async (path) => {
      reads.push(path);
      return Buffer.from("");
    },
    [],
    { workspaces: false },
  );
  expect(reads, "INSPECT_NEVER_READS_CHECKOUT_POLICY").toEqual([".gitignore"]);
  expect(policy.excluded("workspaces/ithaca/note.md"), "INSPECT_WORKSPACE_EXCLUDED").toBe(true);
  policy.cover(["workspaces/ithaca/note.md"]);
  expect(policy.excluded("workspaces/ithaca/note.md")).toBe(true);
  expect(policy.excluded("workspaces-old/note.md")).toBe(false);
});

test("absent-area workspace names use ordinary root scope before Git exclusions", async () => {
  const policy = await freezeNativeJournalPolicy([], async () => Buffer.alloc(0), [], {
    ordinaryWorkspaces: true,
  });
  for (const path of ["workspaces/ithaca/.git/HEAD", "notes/ithaca/.git/HEAD"])
    expect(policy.location(path), "ORDINARY_NESTED_GIT_HAS_NO_CHECKOUT_EXEMPTION").toBeNull();
  expect(
    policy.location("workspaces/ithaca/source.md"),
    "ORDINARY_WORKSPACE_ROWS_USE_ROOT_SCOPE",
  ).toEqual({ scope: "", local: "workspaces/ithaca/source.md", refs: false });
});

test("ignore reads overlap within a bound and nested rules still win in directory order", async () => {
  const rules = new Map([
    ["notes/voyage/.gitignore", "!sail.tmp\n"],
    [".gitignore", "*.tmp\n"],
    ["notes/.gitignore", "!raft.tmp\n"],
    ...Array.from({ length: 24 }, (_, i) => [`notes/island-${i}/.gitignore`, "*.md\n"] as const),
  ]);
  let active = 0,
    peak = 0;
  const policy = await freezeNativeJournalPolicy([...rules.keys()].map(file), async (path) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return Buffer.from(rules.get(path)!);
  });
  expect(policy.ignored("notes/voyage/sail.tmp")).toBe(false);
  expect(policy.ignored("notes/voyage/raft.tmp")).toBe(false);
  expect(policy.ignored("notes/voyage/ship.tmp")).toBe(true);
  expect(policy.ignored("notes/island-1/ship.md")).toBe(true);
  expect(policy.ignored("notes/island-100/ship.md")).toBe(false);
  expect(peak, "IGNORE_INPUTS_OVERLAP").toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(8);
});

test("private ignore copies run one at a time after the direct reads settle", async () => {
  const paths = [".gitignore", "notes/.gitignore", "notes/voyage/.gitignore"];
  const copies: string[] = [];
  let active = 0;
  const policy = await freezeNativeJournalPolicy(paths.map(file), async (path, _, defer) => {
    if (defer && path !== paths[2]) throw new NativeJournalPrivateRead();
    if (!defer) {
      expect(active, "PRIVATE_READ_HAS_EXCLUSIVE_RESERVATION").toBe(0);
      copies.push(path);
    }
    active++;
    await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
    return Buffer.from(path === paths[0] ? "*.tmp" : "!raft.tmp");
  });
  expect(copies).toEqual(paths.slice(0, 2));
  expect(policy.ignored("notes/raft.tmp")).toBe(false);
  expect(policy.ignored("notes/sail.tmp")).toBe(true);
});

for (const reason of ["abort", "read error"]) {
  test(`an ignore ${reason} drains outstanding reads before releasing the checkpoint`, async () => {
    const controller = new AbortController();
    let settled = false;
    const pending = freezeNativeJournalPolicy(
      [file(".gitignore"), file("notes/.gitignore")],
      async (path) => {
        if (path === ".gitignore") {
          await Promise.resolve();
          if (reason === "abort") controller.abort(new Error(reason));
          else throw new Error(reason);
        } else {
          await new Promise<void>((resolve) => setImmediate(resolve));
          settled = true;
        }
        return Buffer.alloc(0);
      },
      [],
      { signal: controller.signal },
    );
    await expect(pending).rejects.toThrow(reason);
    expect(settled, "IGNORE_BATCH_DRAINED_ON_FAILURE").toBe(true);
  });
}
