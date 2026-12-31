import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";

import {
  blob,
  nullable,
  number,
  oneOf,
  RowShapeError,
  rowShape,
  text,
  type RowOf,
} from "../src/sqlite-rows";

const db = new Database(":memory:");
afterAll(() => db.close());
db.run("CREATE TABLE ships (name TEXT, oars, state TEXT, log BLOB)");
db.run("INSERT INTO ships VALUES ('Raft', 2, 'afloat', x'01'), ('Swift', 50.5, 'lost', NULL)");

const shipRow = rowShape("ship", {
  name: text,
  oars: number,
  state: oneOf("afloat", "lost"),
  log: nullable(blob),
});

const refusal = (read: () => unknown): RowShapeError => {
  try {
    read();
  } catch (error) {
    if (error instanceof RowShapeError) return error;
    throw error;
  }
  throw new Error("the read accepted the row");
};
const good = { name: "Raft", oars: 2, state: "afloat", log: null };

describe("row shapes", () => {
  test("matching rows are returned as they were read, with the columns the shape does not name", () => {
    const rows = db.query("SELECT rowid AS id, * FROM ships ORDER BY rowid").all();
    const read: RowOf<typeof shipRow>[] = shipRow.all(rows);
    expect(read).toBe(rows as typeof read);
    expect(read.map((row) => row.name)).toEqual(["Raft", "Swift"]);
    expect(read[0]).toHaveProperty("id", 1);
  });

  test("a renamed column behind SELECT * is refused by name", () => {
    const rows = db.query("SELECT name, oars AS rowers, state, log FROM ships").all();
    const error = refusal(() => shipRow.all(rows));
    expect(error.code).toBe("ROW_SHAPE");
    expect(error.column).toBe("oars");
    expect(error.message).toBe(
      'The ship row\'s column "oars" must be a number, but it is missing.',
    );
  });

  test("a value of the wrong storage type is refused without repeating the value", () => {
    const cases: [object, string, string][] = [
      [{ ...good, name: null }, "name", "null"],
      [{ ...good, name: 7 }, "name", "a number"],
      [{ ...good, oars: "secret course" }, "oars", "text"],
      [{ ...good, state: "secret course" }, "state", "text"],
      [{ ...good, log: "secret course" }, "log", "text"],
      [{ ...good, name: new Uint8Array(1) }, "name", "a blob"],
    ];
    for (const [row, column, found] of cases) {
      const error = refusal(() => shipRow.one(row));
      expect([error.column, error.message.endsWith(`but it is ${found}.`)]).toEqual([column, true]);
      expect(error.message).not.toContain("secret course");
    }
  });

  test("the last row is checked as well as the first", () => {
    expect(refusal(() => shipRow.all([good, good, { ...good, oars: null }])).column).toBe("oars");
    const read = shipRow.each([good, { ...good, oars: null }]);
    expect(read.next().value).toBe(good as never);
    expect(refusal(() => read.next()).column).toBe("oars");
  });

  test("no row is null for maybe and a refusal for one", () => {
    const none = db.query("SELECT * FROM ships WHERE name = 'Argo'").get();
    expect(shipRow.maybe(none)).toBeNull();
    const error = refusal(() => shipRow.one(none));
    expect([error.column, error.message]).toEqual([null, "The ship row is missing."]);
    expect(refusal(() => shipRow.maybe({})).column).toBe("name");
  });

  test("readable keeps the other rows and reports each damaged one", () => {
    const reported: RowShapeError[] = [];
    const other = { ...good, name: "Swift" };
    const rows = [good, { ...good, name: null }, other, { ...good, oars: null }];
    expect(shipRow.readable(rows, (error) => reported.push(error))).toEqual([good, other] as never);
    expect(reported.map((error) => error.column)).toEqual(["name", "oars"]);
  });

  test("a shape cannot disagree with the row type it checks", () => {
    interface Ship {
      name: string | null;
      state: "afloat" | "lost";
    }
    // @ts-expect-error `text` refuses the NULL this row type allows.
    rowShape<Ship>("ship", { name: text, state: oneOf("afloat", "lost") });
    // @ts-expect-error one of the states is missing.
    rowShape<Ship>("ship", { name: nullable(text), state: oneOf("afloat") });
    // @ts-expect-error a column is missing.
    rowShape<Ship>("ship", { name: nullable(text) });
    expect(
      rowShape<Ship>("ship", { name: nullable(text), state: oneOf("afloat", "lost") }),
    ).toBeDefined();
  });
});
