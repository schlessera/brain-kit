import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
  closeSync,
  constants,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createJournalObjects, JournalCapacityError } from "../src/brain/journal-objects.js";

test("an object's removal waits for its directory barrier, also when the object is already gone (#6780)", () => {
  const root = mkdtempSync(join(tmpdir(), "journal-object-barrier-odysseus-")),
    directory = join(root, "objects"),
    hash = createHash("sha256").update("The raft left Ogygia.").digest("hex");
  // No SQLite takes part: a removal that reserved anything would fail.
  const objects = createJournalObjects(directory, {
    reserve() {
      throw new Error("REMOVAL_RESERVES_NOTHING");
    },
  });
  const slow = 25,
    flush = fs.fsyncSync,
    flushed: { directory: boolean; objectGone: boolean }[] = [];
  let refused = false;
  const barrier = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    const held = fs.fstatSync(fd),
      expected = fs.statSync(directory);
    flushed.push({
      directory: held.dev === expected.dev && held.ino === expected.ino,
      objectGone: !fs.existsSync(join(directory, hash)),
    });
    if (refused) throw new Error("Ithaca directory sync refused");
    Bun.sleepSync(slow);
    flush(fd);
  });
  const remove = () => {
    const started = performance.now();
    objects.removeAll([hash]);
    return performance.now() - started;
  };
  try {
    writeFileSync(join(directory, hash), "The raft left Ogygia.");
    const present = remove(),
      absent = remove();
    expect(flushed, "EVERY_REMOVAL_FLUSHES_THE_OBJECT_DIRECTORY").toEqual([
      { directory: true, objectGone: true },
      { directory: true, objectGone: true },
    ]);
    // Lower bounds only: a slower disk or host cannot fail them.
    expect(present, "REMOVAL_WAITS_FOR_A_SLOW_BARRIER").toBeGreaterThanOrEqual(slow);
    expect(absent, "ABSENT_REMOVAL_WAITS_FOR_A_SLOW_BARRIER").toBeGreaterThanOrEqual(slow);
    refused = true;
    expect(remove, "ABSENT_REMOVAL_REPORTS_A_FAILED_BARRIER").toThrow(
      "Ithaca directory sync refused",
    );
  } finally {
    barrier.mockRestore();
    objects.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("streamed private objects charge duplicate temporary bytes, deduplicate retained bytes and reject capacity before writing", async () => {
  const root = mkdtempSync(join(tmpdir(), "journal-objects-odysseus-"));
  let charged = 0,
    peak = 0;
  const objects = createJournalObjects(join(root, "objects"), {
    reserve(bytes) {
      if (charged + bytes > 12) throw new JournalCapacityError();
      charged += bytes;
      peak = Math.max(peak, charged);
      return {
        finish(_hash, _bytes, duplicate) {
          if (duplicate) charged -= bytes;
        },
        cancel() {
          charged -= bytes;
        },
      };
    },
  });
  const source = join(root, "odysseus.md");
  writeFileSync(source, "Ithaca");
  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const first = await objects.putFileAsync(fd, 6),
      again = await objects.putFileAsync(fd, 6);
    expect(first).toBe(again);
    expect(charged).toBe(6);
    expect(peak).toBe(12);
    expect(objects.read(first, 6)).toEqual(Buffer.from("Ithaca"));
    expect(readdirSync(join(root, "objects"))).toEqual([first]);
    writeFileSync(source, "Return to Ithaca");
    await expect(objects.putFileAsync(fd, 16)).rejects.toBeInstanceOf(JournalCapacityError);
    expect(charged).toBe(6);
    expect(readdirSync(join(root, "objects"))).toEqual([first]);
  } finally {
    closeSync(fd);
    objects.close();
    rmSync(root, { recursive: true, force: true });
  }
});
