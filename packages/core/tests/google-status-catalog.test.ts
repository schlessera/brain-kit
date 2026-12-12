/**
 * `brain google status --catalog` (#5604): an opt-in check of each Google MCP
 * server's live tool list against the allow-list. Status alone stays local;
 * the check runs through the loopback MCP fake and the token fake only.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGoogleTokenReader,
  GOOGLE_GENERATION_FILE,
  GOOGLE_REVOCATION_FILE,
  writeGoogleDisconnectIntent,
  writeGoogleTokenFile,
  type GoogleTokenReader,
} from "@schlessera/brain-common/internal/google-token";
import { googleCommandDeps } from "../src/cli/commands/google.ts";
import { createStandaloneGoogle } from "../src/lib/google/standalone.ts";
import { readGoogleToolCatalogs } from "../src/lib/google/tool-catalog.ts";
import {
  fakeMcp,
  fixture,
  type Listed,
  type Scenario,
} from "../../common/tests/support/google-mcp.ts";
import { cleanup, makeTempBrain } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner.ts";
import {
  fakeTokenFetch,
  googlePolicy,
  GOOGLE_TEST_KEY,
  GOOGLE_TEST_RECORD,
} from "./support/google.ts";

const ROOT_UID = String(statSync("/").uid);
const SUITORS = "Penelope's suitors gather in the hall";
const saved = { ...googleCommandDeps };
let brain: string, home: string;
const fakes: ReturnType<typeof fakeMcp>[] = [];
let refreshes = 0;

beforeEach(async () => {
  brain = makeTempBrain();
  home = mkdtempSync(join(tmpdir(), "brain-google-catalog-"));
  chmodSync(home, 0o700);
  googlePolicy(brain);
  await writeGoogleTokenFile(home, GOOGLE_TEST_RECORD, GOOGLE_TEST_KEY);
  refreshes = 0;
});
afterEach(async () => {
  Object.assign(googleCommandDeps, saved);
  await Promise.all(fakes.splice(0).map((fake) => fake.stop()));
  cleanup(brain);
  cleanup(home);
});

const env = () => ({
  BRAIN_GOOGLE_HOME: home,
  BRAIN_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
  BRAIN_GOOGLE_ROOT_UID: ROOT_UID,
});
const counting =
  (answer: () => Promise<Response> = fakeTokenFetch) =>
  async () => {
    refreshes++;
    return answer();
  };

/** The command's standalone service and its catalog check, both on the fakes. */
function install(scenario?: Scenario, tokenFetch = counting(), tokenReader?: GoogleTokenReader) {
  const fake = fakeMcp(scenario);
  fakes.push(fake);
  googleCommandDeps.create = (root) =>
    createStandaloneGoogle({
      terminal: null,
      root,
      env: env(),
      fetch: fake.fetch,
      tokenFetch,
      ...(tokenReader ? { tokenReader } : {}),
    });
  return fake;
}

/** A token reader whose nth read is still pending when `raise` runs: a restriction raised while the token is read. */
function heldRead(nth: number, raise: () => void) {
  const reader = createGoogleTokenReader();
  let reads = 0,
    raised = false;
  return {
    reader: {
      async read(path: string, key: string) {
        const answer = reader.read(path, key);
        if (++reads === nth) {
          raise();
          raised = true;
        }
        return answer;
      },
      forget: () => reader.forget(),
    } satisfies GoogleTokenReader,
    raised: () => raised,
  };
}

async function status(...flags: string[]) {
  const result = await runCliInProcess(brain, ["google", "status", ...flags, "--json"]);
  let out: { data: Record<string, any> } = { data: {} };
  try {
    out = JSON.parse(result.stdout);
  } catch {
    /* A refused command prints no envelope; the exit code assertion names it. */
  }
  return { code: result.code, stdout: result.stdout, out };
}

/** Status's own answer, without the catalog. */
const own = (data: Record<string, unknown>) => {
  const { catalog: _catalog, ...rest } = data;
  return rest;
};

describe("brain google status --catalog", () => {
  test("without --catalog, status sends nothing and answers no catalog", async () => {
    const fake = install();
    const plain = await status();
    expect(plain.code, "STATUS_PLAIN_EXIT").toBe(0);
    expect(plain.out.data.state, "STATUS_PLAIN_AVAILABLE").toBe("available");
    expect("catalog" in plain.out.data, "STATUS_PLAIN_NO_CATALOG").toBe(false);
    expect([fake.requests.length, refreshes], "STATUS_PLAIN_SENDS_NOTHING").toEqual([0, 0]);
  });

  test("--catalog lists Gmail's live tools through tools/list alone and keeps status's own answer", async () => {
    const fake = install();
    const plain = await status();
    const checked = await status("--catalog");
    expect(checked.code, "STATUS_CATALOG_EXIT").toBe(0);
    expect(checked.out.data.catalog, "STATUS_CATALOG_LISTED").toEqual({
      gmail: { state: "listed", reason: null, missing: [], incompatible: [], unlisted: [] },
    });
    expect(own(checked.out.data), "STATUS_CATALOG_KEEPS_STATUS").toEqual(plain.out.data);
    expect(
      fake.requests.map((request) => request.method),
      "STATUS_CATALOG_LISTS_ONLY",
    ).toEqual(["tools/list"]);
    expect(fake.calls, "STATUS_CATALOG_CALLS_NO_TOOL").toEqual([]);
  });

  test("--catalog names the allowed tools Google no longer lists and the listed tools brain-kit does not call, names only", async () => {
    const listed = (structuredClone(fixture.tools) as Listed[]).filter(
      (tool) => tool.name !== "send_message",
    );
    listed.push({ name: "delete_message", inputSchema: { type: "object" }, description: SUITORS });
    install({ tools: listed });
    const checked = await status("--catalog");
    expect(checked.out.data.catalog, "STATUS_CATALOG_DRIFT").toEqual({
      gmail: {
        state: "listed",
        reason: null,
        missing: ["send_message"],
        incompatible: [],
        unlisted: ["delete_message"],
      },
    });
    expect(checked.stdout.includes("suitors"), "STATUS_CATALOG_NAMES_ONLY").toBe(false);
  });

  test("a list Google refuses reports why for that server and changes nothing else in status", async () => {
    install({ list: [{ status: 403 }] });
    const plain = await status();
    const checked = await status("--catalog");
    expect(checked.code, "STATUS_CATALOG_FAILED_EXIT").toBe(0);
    expect(checked.out.data.catalog, "STATUS_CATALOG_FAILED").toEqual({
      gmail: {
        state: "failed",
        reason: "http_403",
        missing: null,
        incompatible: null,
        unlisted: null,
      },
    });
    expect(own(checked.out.data), "STATUS_CATALOG_FAILED_KEEPS_STATUS").toEqual(plain.out.data);
  });

  test("while status says the credential is unavailable, --catalog sends nothing and says why", async () => {
    await writeGoogleTokenFile(
      home,
      { ...GOOGLE_TEST_RECORD, account: { email: "penelope@example.com" } },
      GOOGLE_TEST_KEY,
    );
    const fake = install();
    const checked = await status("--catalog");
    expect(checked.out.data.state, "STATUS_CATALOG_UNAVAILABLE_STATE").toBe("unavailable");
    expect(checked.out.data.catalog, "STATUS_CATALOG_NOT_CHECKED").toEqual({
      gmail: {
        state: "not_checked",
        reason: "account_mismatch",
        missing: null,
        incompatible: null,
        unlisted: null,
      },
    });
    expect([fake.requests.length, refreshes], "STATUS_CATALOG_UNAVAILABLE_SENDS_NOTHING").toEqual([
      0, 0,
    ]);
  });

  test("a refresh Google refuses as revoked fails the check, and is kept as a read would keep it", async () => {
    const fake = install(
      undefined,
      counting(async () => Response.json({ error: "invalid_grant" }, { status: 400 })),
    );
    const checked = await status("--catalog");
    expect(checked.out.data.state, "STATUS_CATALOG_REVOKED_STATUS_UNCHANGED").toBe("available");
    expect(checked.out.data.catalog.gmail, "STATUS_CATALOG_REVOKED").toMatchObject({
      state: "failed",
      reason: "revoked",
    });
    expect(fake.requests.length, "STATUS_CATALOG_REVOKED_SENDS_NO_LIST").toBe(0);
    expect((await status()).out.data, "STATUS_CATALOG_REVOCATION_KEPT").toMatchObject({
      state: "unavailable",
      reason: "revoked",
      revocation: { cause: "refresh_refused", kept: true },
    });
  });
});

describe("a restriction raised while the catalog's token is read (#5604 F1)", () => {
  const RESTRICTIONS: [name: string, reason: string, raise: () => void][] = [
    [
      "a disconnect starts",
      "disconnected",
      () =>
        writeGoogleDisconnectIntent(
          home,
          {
            connection: null,
            phase: "started",
            cause: null,
            account: null,
            purges: { cli: "unfinished" },
          },
          new Date(),
        ),
    ],
    [
      "the kept revocation becomes unreadable",
      "revoked",
      () =>
        writeFileSync(join(home, GOOGLE_REVOCATION_FILE), "unravelled by night", { mode: 0o600 }),
    ],
    [
      "a connect starts replacing the token",
      "connect_incomplete",
      () => writeFileSync(join(home, GOOGLE_GENERATION_FILE), "connecting\n", { mode: 0o600 }),
    ],
    [
      "the connection marker becomes unreadable",
      "connection_marker_unreadable",
      () =>
        writeFileSync(join(home, GOOGLE_GENERATION_FILE), "unravelled by night\n", { mode: 0o600 }),
    ],
  ];
  for (const [name, reason, raise] of RESTRICTIONS)
    test(`${name} while the token is read: no refresh and no MCP request`, async () => {
      // The first read is status's own answer; the second is the one the catalog's token is loaded from.
      const held = heldRead(2, raise);
      const fake = install(undefined, counting(), held.reader);
      const checked = await status("--catalog");
      expect(held.raised(), `CATALOG_TOKEN_READ_HELD ${reason}`).toBe(true);
      expect(checked.out.data.state, `CATALOG_STATUS_JUDGED_BEFORE ${reason}`).toBe("available");
      expect(
        checked.out.data.catalog?.gmail,
        `CATALOG_RESTRICTED_MID_READ ${reason}`,
      ).toMatchObject({
        state: "failed",
        reason,
      });
      expect(
        [refreshes, fake.requests.length],
        `CATALOG_RESTRICTED_MID_READ_SENDS_NOTHING ${reason}`,
      ).toEqual([0, 0]);
    });
});

describe("the catalog check's token", () => {
  /** Status's inspection, on the fakes, before anything below changes the home. */
  async function inspected(tokenFetch = counting()) {
    const fake = fakeMcp();
    fakes.push(fake);
    const inspection = await createStandaloneGoogle({
      terminal: null,
      root: brain,
      env: env(),
      fetch: fake.fetch,
      tokenFetch,
    }).inspection();
    expect(
      (inspection.status as { data: { state: string } }).data.state,
      "CATALOG_INSPECTION_AVAILABLE",
    ).toBe("available");
    return { fake, inspection };
  }

  test("status's inspection runs again before the token: a disconnect since its answer sends nothing", async () => {
    const { fake, inspection } = await inspected();
    writeGoogleDisconnectIntent(
      home,
      {
        connection: null,
        phase: "started",
        cause: null,
        account: null,
        purges: { cli: "unfinished" },
      },
      new Date(),
    );
    expect(
      (await readGoogleToolCatalogs(inspection)).gmail,
      "CATALOG_TOKEN_RECHECKS_STATUS",
    ).toMatchObject({
      state: "failed",
      reason: "disconnected",
    });
    expect([fake.requests.length, refreshes], "CATALOG_TOKEN_RECHECK_SENDS_NOTHING").toEqual([
      0, 0,
    ]);
  });

  for (const [name, over] of [
    ["a reconnect of the same account", { connectedAt: "2026-07-12T10:00:00Z" }],
    [
      "another grant with the same account and connection time",
      { refreshToken: "shroud-refresh-token" },
    ],
  ] as const)
    test(`a token is only for the connection status judged: ${name} sends nothing`, async () => {
      const { fake, inspection } = await inspected();
      await writeGoogleTokenFile(home, { ...GOOGLE_TEST_RECORD, ...over }, GOOGLE_TEST_KEY);
      expect(
        (await readGoogleToolCatalogs(inspection)).gmail,
        `CATALOG_TOKEN_JUDGED_CONNECTION ${name}`,
      ).toMatchObject({
        state: "failed",
        reason: "connection_changed",
      });
      expect(
        [fake.requests.length, refreshes],
        `CATALOG_TOKEN_OTHER_CONNECTION_SENDS_NOTHING ${name}`,
      ).toEqual([0, 0]);
    });
});
