import { expect, setSystemTime, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initContext } from "../src/lib/context";
import { openDatabase } from "../src/lib/db";
import { mergeOperations, readOperations, recordMtimes } from "../src/lib/mtime-operations";
import { silentEditCandidates } from "../src/lib/hygiene";
import { repairDetection } from "../src/lib/hygiene-repair";
import { cleanup, makeTempBrain } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner";

const path = "notes/mast.md";
const note =
  "---\ntype: note\ntitle: Mast\ncreated: 2026-06-01\nupdated: 2026-06-01\n---\n\nTie the rope.\n";

test("accept-mtime keeps its JSON, and changed bytes on the same day return in hygiene and briefing", async () => {
  const root = makeTempBrain({ empty: true });
  try {
    mkdirSync(join(root, "notes"));
    writeFileSync(join(root, "brain.config.json"), "{}");
    const write = (text: string) => {
      writeFileSync(join(root, path), text);
      const at = new Date("2026-07-12T12:00:00Z");
      utimesSync(join(root, path), at, at);
    };
    const cli = async (...args: string[]) => {
      const result = await runCliInProcess(root, [...args, "--json"]);
      expect(result.code, result.stderr).toBe(0);
      return result.stdout;
    };
    const flagged = async (expected: boolean) => {
      const db = openDatabase(join(root, ".brain-index/brain.db"), { readonly: true });
      try {
        expect(silentEditCandidates(db).map((row) => row.path)).toEqual(expected ? [path] : []);
      } finally {
        db.close();
      }
      expect((await cli("briefing")).includes("Silently Modified")).toBe(expected);
    };
    write(note);
    await cli("index");
    await flagged(true);
    expect(await cli("accept-mtime", path)).toBe(
      '{\n  "accepted": 1,\n  "path": "notes/mast.md"\n}\n',
    );
    await flagged(false);
    write(note + "Double the knot.\n");
    await cli("index", "--force");
    await flagged(true);
    expect(await cli("accept-mtime")).toBe('{\n  "accepted": 1,\n  "path": "(all)"\n}\n');
    await flagged(false);
    expect(JSON.parse(await cli("accept-mtime", "--revoke", path))).toEqual({ revoked: 1, path });
    await cli("index", "--force");
    await flagged(true);
    await cli("accept-mtime", path);
    await flagged(false);
    expect(JSON.parse(await cli("accept-mtime", "--revoke"))).toEqual({
      revoked: 1,
      path: "(all)",
    });
    await flagged(true);
  } finally {
    cleanup(root);
  }
});

test("an unobserved revoke beats a concurrent acceptance regardless of clock and replay order", () => {
  const replica = () => {
    const db = openDatabase(":memory:");
    db.run(
      `INSERT INTO documents(path,title,type,created,updated,content,indexed_at,file_mtime,content_hash)
      VALUES (?, 'Mast', 'note', '2026-06-01', '2026-06-01', '', '2026-07-12', '2026-07-12', ?)`,
      [path, "a".repeat(64)],
    );
    return db;
  };
  const west = replica();
  const east = replica();
  try {
    setSystemTime(new Date("2026-07-12T23:00:00Z"));
    recordMtimes(west, "accept", path);
    const stale = readOperations(west);
    setSystemTime(new Date("2026-07-12T01:00:00Z"));
    recordMtimes(east, "revoke", path);
    const tombstones = readOperations(east);
    mergeOperations(west, tombstones);
    mergeOperations(east, stale);
    for (const db of [west, east]) {
      expect(silentEditCandidates(db).map((row) => row.path)).toEqual([path]);
    }
    recordMtimes(east, "accept", path);
    const observed = readOperations(east);
    expect(observed.find((op) => op.observed.length)?.observed).toEqual([tombstones[0].id]);
    mergeOperations(west, observed);
    expect(silentEditCandidates(west)).toEqual([]);
    recordMtimes(west, "revoke", path);
    const both = readOperations(west);
    mergeOperations(east, both);
    mergeOperations(east, [...observed, ...stale]);
    expect(readOperations(east)).toEqual(both);
    expect(silentEditCandidates(east).map((row) => row.path)).toEqual([path]);
    west.run("DELETE FROM documents");
    expect(readOperations(west)).toEqual(both);
  } finally {
    setSystemTime();
    west.close();
    east.close();
  }
});

test("repeating an acceptance that observes every revocation records nothing new", () => {
  const db = openDatabase(":memory:");
  try {
    db.run(
      `INSERT INTO documents(path,title,type,created,updated,content,indexed_at,file_mtime,content_hash)
      VALUES (?, 'Mast', 'note', '2026-06-01', '2026-06-01', '', '2026-07-12', '2026-07-12', ?)`,
      [path, "a".repeat(64)],
    );
    for (const expected of [1, 1, 1]) {
      expect(recordMtimes(db, "accept")).toBe(1);
      expect(readOperations(db)).toHaveLength(expected);
    }
    // A repeated revoke must still beat an acceptance that observed only the
    // first one and has not arrived yet.
    expect(recordMtimes(db, "revoke")).toBe(1);
    const [accepted, revoked] = readOperations(db).sort((a) => (a.kind === "accept" ? -1 : 1));
    expect(recordMtimes(db, "revoke")).toBe(1);
    expect(readOperations(db)).toHaveLength(3);
    mergeOperations(db, [{ ...accepted!, id: crypto.randomUUID(), observed: [revoked!.id] }]);
    expect(silentEditCandidates(db).map((row) => row.path)).toEqual([path]);
    // It observes only one revocation, so accepting again is not a repeat.
    expect(recordMtimes(db, "accept", path)).toBe(1);
    expect(readOperations(db)).toHaveLength(5);
    expect(silentEditCandidates(db)).toEqual([]);
    expect(recordMtimes(db, "accept", path)).toBe(1);
    expect(readOperations(db)).toHaveLength(5);
  } finally {
    db.close();
  }
});

test("a date baseline survives a migration that clears hashes, in the index and in repair", async () => {
  const root = makeTempBrain({ empty: true });
  try {
    mkdirSync(join(root, "notes"));
    writeFileSync(join(root, "brain.config.json"), "{}");
    const write = (text: string, day: string) => {
      writeFileSync(join(root, path), text);
      utimesSync(join(root, path), new Date(day + "T12:00:00Z"), new Date(day + "T12:00:00Z"));
    };
    const file = join(root, ".brain-index/brain.db");
    const flagged = () => {
      const db = openDatabase(file, { readonly: true });
      try {
        return silentEditCandidates(db).map((row) => row.path);
      } finally {
        db.close();
      }
    };
    const downgrade = () => {
      const old = openDatabase(file);
      old.run("UPDATE documents SET accepted_mtime = file_mtime");
      old.run("DROP TABLE mtime_operations");
      old.run("ALTER TABLE documents DROP COLUMN verification");
      old.run("UPDATE index_metadata SET value='14' WHERE key='schema_version'");
      old.close();
      openDatabase(file).close();
    };
    const repaired = async () => {
      const brain = await initContext({ root });
      const { findings } = await repairDetection(brain, new Date("2026-07-12T12:00:00Z"));
      return [...findings.values()]
        .filter((finding) => finding.category === "silent-edit")
        .map((finding) => finding.path);
    };
    write(note, "2026-07-12");
    expect((await runCliInProcess(root, ["index", "--json"])).code).toBe(0);
    expect(await repaired()).toEqual([path]);
    downgrade();
    const db = openDatabase(file, { readonly: true });
    expect(db.query("SELECT content_hash FROM documents").get()).toEqual({ content_hash: null });
    db.close();
    expect(await repaired()).toEqual([]);
    expect((await runCliInProcess(root, ["index", "--json"])).code).toBe(0);
    expect(flagged()).toEqual([]);
    // A later edit is still flagged, also when it precedes the first index run.
    downgrade();
    write(note + "Double the knot.\n", "2026-07-13");
    expect((await runCliInProcess(root, ["index", "--json"])).code).toBe(0);
    expect(flagged()).toEqual([path]);
  } finally {
    cleanup(root);
  }
});

test("upgrading a local date baseline never exports a guessed identity or hides different bytes", () => {
  const root = makeTempBrain({ empty: true });
  const file = join(root, "brain.db");
  try {
    const old = openDatabase(file);
    old.run("DROP TABLE mtime_operations");
    old.run("UPDATE index_metadata SET value='17' WHERE key='schema_version'");
    old.run(
      `INSERT INTO documents(path,title,type,created,updated,content,indexed_at,file_mtime,accepted_mtime,content_hash)
      VALUES (?, 'Mast', 'note', '2026-06-01', '2026-06-01', '', '2026-07-12', '2026-07-12','2026-07-12', ?)`,
      [path, "a".repeat(64)],
    );
    old.close();
    for (const readonly of [true, false]) {
      const db = openDatabase(file, { readonly });
      try {
        expect(silentEditCandidates(db)).toEqual([]);
        expect(readOperations(db)).toEqual([]);
        if (!readonly) {
          mergeOperations(db, [
            { id: crypto.randomUUID(), kind: "revoke", path, hash: "c".repeat(64), observed: [] },
          ]);
          expect(silentEditCandidates(db)).toEqual([]);
          recordMtimes(db, "accept", path);
          db.run("UPDATE documents SET content_hash=?", ["b".repeat(64)]);
          expect(silentEditCandidates(db).map((row) => row.path)).toEqual([path]);
        }
      } finally {
        db.close();
      }
    }
  } finally {
    cleanup(root);
  }
});

test("unsupported flags and ambiguous scope cannot acknowledge or revoke every document", async () => {
  const root = makeTempBrain({ empty: true });
  try {
    mkdirSync(join(root, "notes"));
    writeFileSync(join(root, "brain.config.json"), "{}");
    for (const name of [path, "notes/rope.md"]) writeFileSync(join(root, name), note);
    expect((await runCliInProcess(root, ["index", "--json"])).code).toBe(0);
    for (const args of [["--path", path], ["--dry-run"], [path, "notes/rope.md"], [""]]) {
      for (const verb of [["--revoke"], []]) {
        const result = await runCliInProcess(root, ["accept-mtime", ...verb, ...args, "--json"]);
        expect(result.code, JSON.stringify(args)).toBe(1);
      }
    }
    const db = openDatabase(join(root, ".brain-index/brain.db"));
    try {
      expect(readOperations(db)).toEqual([]);
    } finally {
      db.close();
    }
  } finally {
    cleanup(root);
  }
});

test("accept and revoke refuse an unusable identity without partially changing the selection", async () => {
  const root = makeTempBrain({ empty: true });
  try {
    mkdirSync(join(root, "notes"));
    writeFileSync(join(root, "brain.config.json"), "{}");
    for (const name of [path, "notes/rope.md"]) writeFileSync(join(root, name), note);
    expect((await runCliInProcess(root, ["index", "--json"])).code).toBe(0);
    const file = join(root, ".brain-index/brain.db");
    const old = openDatabase(file);
    old.run("DROP TABLE mtime_operations");
    old.run("ALTER TABLE documents DROP COLUMN verification");
    old.run("UPDATE index_metadata SET value='14' WHERE key='schema_version'");
    old.close();
    const result = await runCliInProcess(root, ["accept-mtime", path, "--json"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("brain index");
    const db = openDatabase(file);
    try {
      db.run("UPDATE documents SET content_hash=? WHERE path=?", ["a".repeat(64), path]);
      for (const hash of [null, "", "bad"]) {
        db.run("UPDATE documents SET content_hash=? WHERE path=?", [hash, "notes/rope.md"]);
        for (const kind of ["accept", "revoke"] as const) {
          expect(() => recordMtimes(db, kind)).toThrow("brain index");
          expect(readOperations(db)).toEqual([]);
          expect(
            db.query("SELECT path FROM documents WHERE accepted_mtime IS NOT NULL").all(),
          ).toEqual([]);
        }
      }
    } finally {
      db.close();
    }
    expect((await runCliInProcess(root, ["index", "--json"])).code).toBe(0);
    expect((await runCliInProcess(root, ["accept-mtime", path, "--json"])).code).toBe(0);
    const rebuilt = openDatabase(file);
    try {
      expect(readOperations(rebuilt)).toHaveLength(1);
    } finally {
      rebuilt.close();
    }
  } finally {
    cleanup(root);
  }
});
