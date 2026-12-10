import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  GOOGLE_CONNECTING_MARKER,
  GOOGLE_GENERATION_FILE,
  googleConnectionDigest,
  googleConnectionMarker,
  googleConnectionProblem,
  readGoogleGeneration,
  type GoogleTokenRecord,
} from "@schlessera/brain-common/internal/google-token";
import { tempDirs } from "../../../tests/helpers/temp";

const temp = tempDirs();
const FIRST = "11111111111111111111111111111111";
const SECOND = "22222222222222222222222222222222";
const RECORD: GoogleTokenRecord = {
  version: 1,
  clientId: "ithaca-desktop",
  clientSecret: "loom-client-secret",
  refreshToken: "1//the-shroud-by-day",
  account: { email: "odysseus@example.com", subject: "ithaca-owner" },
  scopes: ["https://www.googleapis.com/auth/gmail.readonly", "openid", "email"],
  connectedAt: "2026-07-12T09:00:00.000Z",
};

test("the generation reader observes atomic replacement and never writes", () => {
  const home = temp("ithaca-generation-");
  const path = join(home, GOOGLE_GENERATION_FILE);
  writeFileSync(path, `${FIRST}\n`);
  expect(readGoogleGeneration(home)).toBe(FIRST);
  writeFileSync(join(home, "next"), `${SECOND}\n`);
  renameSync(join(home, "next"), path);
  expect(readGoogleGeneration(home)).toBe(SECOND);
  expect(readGoogleGeneration(home)).toBe(SECOND);
  expect(readFileSync(path, "utf8")).toBe(`${SECOND}\n`);
  expect(readdirSync(home)).toEqual([GOOGLE_GENERATION_FILE]);
});

test("a missing generation is legacy, but an unreadable marker is unknown", () => {
  const home = temp("ithaca-generation-");
  expect(readGoogleGeneration(home)).toBe("legacy");
  expect(readGoogleGeneration(home)).toBe("legacy");
  expect(readdirSync(home)).toEqual([]);
  mkdirSync(join(home, GOOGLE_GENERATION_FILE));
  expect(readGoogleGeneration(home)).toBeNull();
});

test("the generation reader does not follow a link", () => {
  const home = temp("ithaca-generation-");
  const target = join(home, "loom");
  writeFileSync(target, `${FIRST}\n`);
  symlinkSync(target, join(home, GOOGLE_GENERATION_FILE));
  expect(readGoogleGeneration(home)).toBeNull();
});

test.each([
  ["empty", ""],
  ["unterminated", FIRST],
  ["non-hex", `${"z".repeat(32)}\n`],
  ["extra bytes", `${FIRST}\n${SECOND}\n`],
  ["oversized", "a".repeat(65_536)],
])("a %s generation is unknown", (_name, text) => {
  const home = temp("ithaca-generation-");
  writeFileSync(join(home, GOOGLE_GENERATION_FILE), text);
  expect(readGoogleGeneration(home)).toBeNull();
});

test("only the exact connecting marker is an incomplete connect, and it is no generation (#5594)", () => {
  const home = temp("ithaca-generation-");
  const path = join(home, GOOGLE_GENERATION_FILE);
  expect(googleConnectionProblem(home), "GOOGLE_NO_MARKER_IS_NO_CONNECT").toBeNull();
  writeFileSync(path, `${GOOGLE_CONNECTING_MARKER}\n`);
  expect(
    [
      googleConnectionProblem(home),
      googleConnectionProblem(home, RECORD),
      readGoogleGeneration(home),
    ],
    "GOOGLE_CONNECTING_MARKER_IS_AN_INCOMPLETE_CONNECT",
  ).toEqual(["connect_incomplete", "connect_incomplete", null]);
  writeFileSync(path, `${FIRST}\n`);
  expect(googleConnectionProblem(home, RECORD), "GOOGLE_GENERATION_IS_NO_CONNECT").toBeNull();
});

test("a marker that cannot be read, or holds nothing connect writes, cannot say whether a connect is in progress (#5612)", () => {
  const unreadable = (home: string, label: string) =>
    expect(
      [googleConnectionProblem(home), googleConnectionProblem(home, RECORD)],
      `GOOGLE_MARKER_UNREADABLE ${label}`,
    ).toEqual(["connection_marker_unreadable", "connection_marker_unreadable"]);
  for (const text of [
    GOOGLE_CONNECTING_MARKER,
    `${GOOGLE_CONNECTING_MARKER}\n\n`,
    ` ${GOOGLE_CONNECTING_MARKER}\n`,
    "",
    FIRST,
    `${FIRST}\n${SECOND}\n`,
    `${FIRST} ${"z".repeat(64)}\n`,
    `${FIRST} ${googleConnectionDigest(RECORD).slice(1)}\n`,
    "a".repeat(65_536),
  ]) {
    const home = temp("ithaca-generation-");
    writeFileSync(join(home, GOOGLE_GENERATION_FILE), text);
    unreadable(home, JSON.stringify(text.slice(0, 80)));
  }
  // A link to the connecting marker is not followed, nor is a directory read.
  const linked = temp("ithaca-generation-");
  writeFileSync(join(linked, "loom"), `${GOOGLE_CONNECTING_MARKER}\n`);
  symlinkSync(join(linked, "loom"), join(linked, GOOGLE_GENERATION_FILE));
  unreadable(linked, "link");
  const directory = temp("ithaca-generation-");
  mkdirSync(join(directory, GOOGLE_GENERATION_FILE));
  unreadable(directory, "directory");
  if (process.getuid?.() !== 0) {
    const closed = temp("ithaca-generation-");
    writeFileSync(join(closed, GOOGLE_GENERATION_FILE), `${FIRST}\n`, { mode: 0o000 });
    chmodSync(join(closed, GOOGLE_GENERATION_FILE), 0o000);
    unreadable(closed, "mode 0000");
  }
});

test("a published marker names its token record: another record's marker is an incomplete connect, and a pre-#5612 marker names none (#5612)", () => {
  const home = temp("ithaca-generation-");
  const path = join(home, GOOGLE_GENERATION_FILE);
  const marker = googleConnectionMarker(RECORD);
  expect(marker, "GOOGLE_MARKER_FORMAT").toMatch(/^[a-f0-9]{32} [a-f0-9]{64}$/);
  expect(marker.slice(33), "GOOGLE_MARKER_NAMES_ITS_RECORD").toBe(googleConnectionDigest(RECORD));
  expect(googleConnectionMarker(RECORD).slice(0, 32), "GOOGLE_MARKER_FRESH_GENERATION").not.toBe(
    marker.slice(0, 32),
  );
  expect(marker, "GOOGLE_MARKER_HOLDS_NO_TOKEN").not.toContain(RECORD.refreshToken);
  writeFileSync(path, `${marker}\n`);
  expect(readGoogleGeneration(home), "GOOGLE_BOUND_MARKER_GENERATION").toBe(marker.slice(0, 32));
  expect(googleConnectionProblem(home, RECORD), "GOOGLE_MARKER_FOR_THIS_RECORD_OPENS").toBeNull();
  // Without a record that opened, the token file's own reason is the answer.
  expect(googleConnectionProblem(home), "GOOGLE_MARKER_WITHOUT_RECORD").toBeNull();
  const others: [field: string, other: Partial<GoogleTokenRecord>][] = [
    ["refreshToken", { refreshToken: "1//the-shroud-by-night" }],
    ["clientId", { clientId: "ithaca-laptop" }],
    ["clientSecret", { clientSecret: undefined }],
    ["account", { account: { email: "odysseus@example.com" } }],
    ["scopes", { scopes: ["openid", "email"] }],
    ["connectedAt", { connectedAt: "2026-07-12T09:00:01.000Z" }],
  ];
  for (const [field, other] of others)
    expect(
      googleConnectionProblem(home, { ...RECORD, ...other }),
      `GOOGLE_MARKER_FOR_ANOTHER_RECORD_IS_INCOMPLETE ${field}`,
    ).toBe("connect_incomplete");
  writeFileSync(path, `${FIRST}\n`);
  expect(
    googleConnectionProblem(home, { ...RECORD, refreshToken: "1//the-shroud-by-night" }),
    "GOOGLE_PRE_BINDING_MARKER_NAMES_NO_RECORD",
  ).toBeNull();
});
