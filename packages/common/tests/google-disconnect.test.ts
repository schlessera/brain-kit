/**
 * Disconnect and definite revocation in common (#5124, #5571; plan
 * docs/plans/google-workspace.md §10, "Disconnect, revocation and where
 * Google data lives"): revoking a grant at Google's revocation endpoint, the
 * revocation kept beside the token file, the disconnect kept in the home,
 * emptying a Google home, and the token session's durable restriction and
 * memory. Offline: the endpoints are fake `fetch` functions; Odysseus
 * fixtures only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { until } from "../../../tests/helpers/until";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGoogleTokenReader,
  createGoogleTokenSession,
  GOOGLE_DISCONNECT_FILE,
  GOOGLE_GENERATION_FILE,
  GOOGLE_HOME_FILES,
  GOOGLE_PENDING_FILE,
  GOOGLE_REVOCATION_FILE,
  GOOGLE_REVOKE_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
  GOOGLE_TOKEN_FILE,
  googleGrantDigest,
  googleHomePurgeNames,
  GoogleTokenError,
  completeGoogleDisconnectPurge,
  googleDisconnectPendingLedger,
  purgeGoogleHome,
  readGoogleDisconnectIntent,
  readGoogleRevocation,
  removeGoogleDisconnectIntent,
  removeGoogleRevocation,
  reviseGoogleDisconnectIntent,
  revokeGoogleGrant,
  startedGoogleDisconnect,
  writeGoogleDisconnectIntent,
  writeGoogleRevocation,
  writeGoogleTokenFile,
  type GoogleTokenEvent,
  type GoogleTokenFetch,
  type GoogleTokenRecord,
} from "@schlessera/brain-common/internal/google-token";

const REFRESH = "1//odysseus-refresh-marker-ithaca-loom-0412";
const record = (overrides: Partial<GoogleTokenRecord> = {}): GoogleTokenRecord => ({
  version: 1,
  clientId: "ithaca-client.apps.example.com",
  clientSecret: "GOCSPX-telemachus-client-secret",
  refreshToken: REFRESH,
  account: { email: "odysseus@example.com", subject: "110248495921238986420" },
  scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
  connectedAt: "2026-07-12T09:00:00.000Z",
  ...overrides,
});
const AT = new Date("2026-07-12T09:30:00.000Z");
const KEY = "penelope-weaves-by-day-unweaves-by-night-0123";
/** The account a kept disconnect's purge is for (#5775), as the token named it. */
const ODYSSEUS = "Odysseus@Example.com";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      chmodSync(root, 0o700);
    } catch {
      /* gone */
    }
    rmSync(root, { recursive: true, force: true });
  }
});
function home(): string {
  const root = mkdtempSync(join(tmpdir(), "odysseus-google-disconnect-"));
  roots.push(root);
  chmodSync(root, 0o700);
  return root;
}

/** A fake OAuth endpoint: records each call, answers the next scripted response. */
function endpoint(...answers: (() => Response | Promise<Response>)[]) {
  const calls: { url: string; form: URLSearchParams; init: RequestInit }[] = [];
  const fetch: GoogleTokenFetch = async (url, init) => {
    calls.push({ url, form: new URLSearchParams(String(init.body)), init });
    const answer = answers.shift();
    if (!answer) throw new Error("no scripted answer");
    return answer();
  };
  return { fetch, calls };
}

describe("revoking a grant at Google", () => {
  test("google revoke: a 200 revokes; the refresh token alone is posted to the revocation endpoint, never a client secret", async () => {
    const google = endpoint(() => new Response(null, { status: 200 }));
    expect(await revokeGoogleGrant(record(), { fetch: google.fetch }), "GOOGLE_REVOKED").toEqual({
      ok: true,
      state: "revoked",
    });
    expect(
      google.calls.map((call) => call.url),
      "GOOGLE_REVOKE_ENDPOINT_ONLY",
    ).toEqual([GOOGLE_REVOKE_ENDPOINT]);
    expect(
      Object.fromEntries(google.calls[0]!.form),
      "GOOGLE_REVOKE_SENDS_THE_REFRESH_TOKEN_ONLY",
    ).toEqual({ token: REFRESH });
    expect(
      google.calls[0]!.init,
      "GOOGLE_REVOKE_IS_A_FORM_POST_THAT_FOLLOWS_NO_REDIRECT",
    ).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
  });

  test("google revoke: a 400 naming invalid_token is nothing left to revoke; any other answer, a 5xx, a 429 or a network failure fails", async () => {
    const answer = async (response: () => Response | Promise<Response>) =>
      revokeGoogleGrant(record(), { fetch: endpoint(response).fetch });
    expect(
      await answer(() =>
        Response.json(
          { error: "invalid_token", error_description: "Calypso kept it" },
          { status: 400 },
        ),
      ),
      "GOOGLE_ALREADY_INVALID",
    ).toEqual({ ok: true, state: "already_invalid" });
    expect(
      await answer(() => Response.json({ error: "invalid_request" }, { status: 400 })),
      "GOOGLE_OTHER_400_REFUSED",
    ).toEqual({ ok: false, reason: "revoke_refused" });
    expect(
      await answer(() => new Response("not json", { status: 400 })),
      "GOOGLE_UNREADABLE_400_REFUSED",
    ).toEqual({ ok: false, reason: "revoke_refused" });
    expect(
      await answer(() => Response.json({ error: "invalid_token" }, { status: 401 })),
      "GOOGLE_401_REFUSED",
    ).toEqual({ ok: false, reason: "revoke_refused" });
    expect(
      await answer(() => new Response(null, { status: 503 })),
      "GOOGLE_5XX_UNAVAILABLE",
    ).toEqual({ ok: false, reason: "revoke_unavailable" });
    expect(
      await answer(() => new Response(null, { status: 429 })),
      "GOOGLE_429_UNAVAILABLE",
    ).toEqual({ ok: false, reason: "revoke_unavailable" });
    expect(
      await answer(() => {
        throw new Error("the wine-dark sea");
      }),
      "GOOGLE_NETWORK_UNAVAILABLE",
    ).toEqual({ ok: false, reason: "revoke_unavailable" });
    const slow = await revokeGoogleGrant(record(), {
      timeoutMs: 20,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    });
    expect(slow, "GOOGLE_TIMEOUT_UNAVAILABLE").toEqual({ ok: false, reason: "revoke_unavailable" });
  });
});

describe("the revocation kept beside the token file", () => {
  test("google revocation record: written 0600 for the grant, read back for it, other grants are not restricted, and removal leaves none", () => {
    const dir = home();
    expect(readGoogleRevocation(dir, record()), "GOOGLE_NO_RECORD").toEqual({ state: "none" });
    writeGoogleRevocation(dir, record(), AT);
    expect(statSync(join(dir, GOOGLE_REVOCATION_FILE)).mode & 0o777, "GOOGLE_RECORD_0600").toBe(
      0o600,
    );
    expect(readGoogleRevocation(dir, record()), "GOOGLE_RECORD_READ_BACK").toEqual({
      state: "revoked",
      revocation: { at: AT.toISOString(), cause: "refresh_refused" },
    });
    // A reconnect replaced the grant: another refresh token, or another client.
    expect(
      readGoogleRevocation(dir, record({ refreshToken: "1//telemachus-new-grant" })),
      "GOOGLE_RECORD_OTHER_GRANT",
    ).toEqual({ state: "other_grant" });
    expect(
      readGoogleRevocation(dir, record({ clientId: "pylos-client" })),
      "GOOGLE_RECORD_OTHER_CLIENT",
    ).toEqual({ state: "other_grant" });
    const text = readFileSync(join(dir, GOOGLE_REVOCATION_FILE), "utf8");
    expect(text.includes(REFRESH), "GOOGLE_RECORD_HOLDS_NO_TOKEN").toBe(false);
    expect(JSON.parse(text).grant, "GOOGLE_RECORD_NAMES_THE_GRANT_BY_DIGEST").toBe(
      googleGrantDigest(record()),
    );
    expect(readdirSync(dir), "GOOGLE_RECORD_LEAVES_NO_TEMPORARY").toEqual([GOOGLE_REVOCATION_FILE]);
    removeGoogleRevocation(dir);
    removeGoogleRevocation(dir);
    expect(readGoogleRevocation(dir, record()), "GOOGLE_RECORD_REMOVED").toEqual({ state: "none" });
  });

  test("google revocation record: one that cannot be read, is malformed, is a link or a directory is unknown, which is never clean", () => {
    const dir = home(),
      path = join(dir, GOOGLE_REVOCATION_FILE);
    mkdirSync(join(dir, "elsewhere"), { mode: 0o700 });
    const valid = {
      kind: "google-revocation-v1",
      grant: googleGrantDigest(record()),
      at: AT.toISOString(),
      cause: "refresh_refused",
    };
    const rows: [string, () => void][] = [
      ["not json", () => writeFileSync(path, "Odysseus was here")],
      ["another shape", () => writeFileSync(path, JSON.stringify({ ...valid, extra: 1 }))],
      ["another cause", () => writeFileSync(path, JSON.stringify({ ...valid, cause: "clock" }))],
      ["oversized", () => writeFileSync(path, "x".repeat(8192))],
      [
        "a link",
        () => {
          writeGoogleRevocation(join(dir, "elsewhere"), record(), AT);
          symlinkSync(join(dir, "elsewhere", GOOGLE_REVOCATION_FILE), path);
        },
      ],
      ["a directory", () => mkdirSync(path)],
    ];
    for (const [name, prepare] of rows) {
      rmSync(path, { recursive: true, force: true });
      prepare();
      expect(readGoogleRevocation(dir, record()), `GOOGLE_RECORD_UNKNOWN: ${name}`).toEqual({
        state: "unknown",
      });
    }
    // The control: the same file, well formed, reads as revoked.
    rmSync(path, { recursive: true, force: true });
    writeFileSync(path, JSON.stringify(valid));
    expect(readGoogleRevocation(dir, record()), "GOOGLE_RECORD_UNKNOWN_CONTROL").toMatchObject({
      state: "revoked",
    });
  });
});

describe("the disconnect kept in the home (#5571)", () => {
  const MARKER = "0123456789abcdef0123456789abcdef";

  test("google disconnect record: written 0600 and content-free, read back, removed only on request, and never one of the purge's names", () => {
    const dir = home();
    expect(readGoogleDisconnectIntent(dir), "GOOGLE_NO_DISCONNECT_RECORD").toEqual({
      state: "none",
    });
    writeGoogleDisconnectIntent(
      dir,
      {
        connection: MARKER,
        phase: "started",
        cause: null,
        account: ODYSSEUS,
        purges: { host: "unfinished" },
      },
      AT,
    );
    expect(readGoogleDisconnectIntent(dir), "GOOGLE_DISCONNECT_RECORD_READ").toEqual({
      state: "kept",
      intent: {
        connection: MARKER,
        phase: "started",
        cause: null,
        at: AT.toISOString(),
        account: ODYSSEUS,
        purges: { host: "unfinished" },
      },
    });
    expect(
      statSync(join(dir, GOOGLE_DISCONNECT_FILE)).mode & 0o777,
      "GOOGLE_DISCONNECT_RECORD_MODE",
    ).toBe(0o600);
    // Its kind, the connection marker, the phase, the cause, the time, the account its purge is for and each purge
    // path's completion (#5775): no token, and nothing Google returned.
    expect(
      Object.keys(JSON.parse(readFileSync(join(dir, GOOGLE_DISCONNECT_FILE), "utf8"))).sort(),
      "GOOGLE_DISCONNECT_RECORD_CONTENT_FREE",
    ).toEqual(["account", "at", "cause", "connection", "kind", "phase", "purges"]);
    writeGoogleDisconnectIntent(
      dir,
      { connection: null, phase: "ended", cause: "token_not_removed", account: null, purges: {} },
      AT,
    );
    expect(readGoogleDisconnectIntent(dir), "GOOGLE_DISCONNECT_RECORD_ENDED").toMatchObject({
      state: "kept",
      intent: { connection: null, phase: "ended", cause: "token_not_removed" },
    });
    expect(
      () =>
        writeGoogleDisconnectIntent(
          dir,
          { connection: REFRESH, phase: "started", cause: null, account: null, purges: {} },
          AT,
        ),
      "GOOGLE_DISCONNECT_RECORD_HOLDS_ONLY_A_MARKER",
    ).toThrow();
    // The purge leaves it, with everything else that is not connect's or the session's: a restart keeps Google closed.
    for (const name of [...GOOGLE_HOME_FILES, ".disconnect-0123456789abcdef01234567.tmp"])
      writeFileSync(join(dir, name), "sealed");
    expect(
      googleHomePurgeNames(dir).includes(GOOGLE_DISCONNECT_FILE),
      "GOOGLE_DISCONNECT_RECORD_NOT_PLANNED",
    ).toBe(false);
    purgeGoogleHome(dir);
    expect(readdirSync(dir), "GOOGLE_DISCONNECT_RECORD_SURVIVES_THE_PURGE").toEqual([
      GOOGLE_DISCONNECT_FILE,
    ]);
    removeGoogleDisconnectIntent(dir);
    removeGoogleDisconnectIntent(dir);
    expect(readGoogleDisconnectIntent(dir), "GOOGLE_DISCONNECT_RECORD_REMOVED").toEqual({
      state: "none",
    });
  });

  test("google disconnect record: one that cannot be read, is malformed, is a link or a directory is unknown, which is never clean", () => {
    const dir = home(),
      path = join(dir, GOOGLE_DISCONNECT_FILE);
    mkdirSync(join(dir, "elsewhere"), { mode: 0o700 });
    const valid = {
      kind: "google-disconnect-v1",
      connection: MARKER,
      phase: "ended",
      cause: null,
      at: AT.toISOString(),
    };
    const rows: [string, () => void][] = [
      ["not json", () => writeFileSync(path, "Odysseus was here")],
      ["another shape", () => writeFileSync(path, JSON.stringify({ ...valid, extra: 1 }))],
      ["another phase", () => writeFileSync(path, JSON.stringify({ ...valid, phase: "woven" }))],
      [
        "a token for a marker",
        () => writeFileSync(path, JSON.stringify({ ...valid, connection: REFRESH })),
      ],
      ["oversized", () => writeFileSync(path, "x".repeat(8192))],
      [
        "unreadable",
        () => {
          writeFileSync(path, JSON.stringify(valid));
          chmodSync(path, 0o000);
        },
      ],
      [
        "a link",
        () => {
          writeGoogleDisconnectIntent(
            join(dir, "elsewhere"),
            { connection: MARKER, phase: "ended", cause: null, account: null, purges: {} },
            AT,
          );
          symlinkSync(join(dir, "elsewhere", GOOGLE_DISCONNECT_FILE), path);
        },
      ],
      ["a directory", () => mkdirSync(path)],
    ];
    for (const [name, prepare] of rows) {
      rmSync(path, { recursive: true, force: true });
      prepare();
      expect(readGoogleDisconnectIntent(dir), `GOOGLE_DISCONNECT_RECORD_UNKNOWN: ${name}`).toEqual({
        state: "unknown",
      });
    }
    // The control: the same file, well formed, reads as kept.
    rmSync(path, { recursive: true, force: true });
    writeFileSync(path, JSON.stringify(valid));
    expect(
      readGoogleDisconnectIntent(dir),
      "GOOGLE_DISCONNECT_RECORD_UNKNOWN_CONTROL",
    ).toMatchObject({ state: "kept" });
  });

  test("google disconnect record: keeps the account its purge is for and each purge path's completion; one written before them reads as unfinished, for an unknown account (#5775)", () => {
    const dir = home(),
      path = join(dir, GOOGLE_DISCONNECT_FILE);
    writeGoogleDisconnectIntent(
      dir,
      {
        connection: MARKER,
        phase: "ended",
        cause: "revocation_failed",
        account: ODYSSEUS,
        purges: { host: "complete", cli: "unfinished" },
      },
      AT,
    );
    expect(readGoogleDisconnectIntent(dir), "DISCONNECT_RECORD_KEEPS_ACCOUNT_AND_PURGES").toEqual({
      state: "kept",
      intent: {
        connection: MARKER,
        phase: "ended",
        cause: "revocation_failed",
        at: AT.toISOString(),
        account: ODYSSEUS,
        purges: { host: "complete", cli: "unfinished" },
      },
    });
    // A disconnect kept before #5775 says nothing of its purge: it reads as kept, for an account it never named, and
    // with no purge recorded complete.
    writeFileSync(
      path,
      JSON.stringify({
        kind: "google-disconnect-v1",
        connection: MARKER,
        phase: "ended",
        cause: null,
        at: AT.toISOString(),
      }),
    );
    expect(readGoogleDisconnectIntent(dir), "DISCONNECT_RECORD_LEGACY_IS_UNFINISHED").toEqual({
      state: "kept",
      intent: {
        connection: MARKER,
        phase: "ended",
        cause: null,
        at: AT.toISOString(),
        account: null,
        purges: {},
      },
    });
    const valid = {
      kind: "google-disconnect-v2",
      connection: MARKER,
      phase: "ended",
      cause: null,
      at: AT.toISOString(),
      account: ODYSSEUS,
      purges: { host: "complete" },
    };
    const rows: [string, Record<string, unknown>][] = [
      ["no account", { ...valid, account: undefined }],
      ["no purges", { ...valid, purges: undefined }],
      ["an account that is no address", { ...valid, account: "Odysseus of Ithaca" }],
      ["an account that is not text", { ...valid, account: 7 }],
      ["a purge path nobody runs", { ...valid, purges: { voyage: "complete" } }],
      ["a purge state nobody writes", { ...valid, purges: { host: "woven" } }],
      ["purges that are a list", { ...valid, purges: ["host"] }],
      ["the old kind with the new fields", { ...valid, kind: "google-disconnect-v1" }],
    ];
    for (const [name, shape] of rows) {
      writeFileSync(path, JSON.stringify(shape));
      expect(readGoogleDisconnectIntent(dir), `DISCONNECT_RECORD_V2_UNKNOWN: ${name}`).toEqual({
        state: "unknown",
      });
    }
    writeFileSync(path, JSON.stringify(valid));
    expect(readGoogleDisconnectIntent(dir), "DISCONNECT_RECORD_V2_CONTROL").toMatchObject({
      state: "kept",
      intent: { account: ODYSSEUS, purges: { host: "complete" } },
    });
    expect(
      () =>
        writeGoogleDisconnectIntent(
          dir,
          {
            connection: MARKER,
            phase: "started",
            cause: null,
            account: REFRESH,
            purges: { host: "unfinished" },
          },
          AT,
        ),
      "DISCONNECT_RECORD_ACCOUNT_IS_AN_ADDRESS",
    ).toThrow();
  });

  test("google disconnect record: names the ledger brain google disconnect's purge is for, and finishes that purge only in a run that emptied it; one that names none waits for a run with a ledger (#5775)", () => {
    const dir = home(),
      path = join(dir, GOOGLE_DISCONNECT_FILE);
    const ITHACA = "/srv/ithaca/google-ledger.sqlite",
      SCHERIA = "/srv/scheria/google-ledger.sqlite";
    const base = {
      connection: MARKER,
      phase: "ended" as const,
      cause: null,
      account: ODYSSEUS,
      purges: { cli: "unfinished" as const },
    };
    writeGoogleDisconnectIntent(dir, { ...base, ledger: ITHACA }, AT);
    expect(readGoogleDisconnectIntent(dir), "DISCONNECT_RECORD_KEEPS_THE_LEDGER").toEqual({
      state: "kept",
      intent: { ...base, at: AT.toISOString(), ledger: ITHACA },
    });
    writeGoogleDisconnectIntent(dir, { ...base, ledger: null }, AT);
    expect(
      [readGoogleDisconnectIntent(dir), JSON.parse(readFileSync(path, "utf8")).ledger],
      "DISCONNECT_RECORD_KEEPS_NO_LEDGER",
    ).toEqual([{ state: "kept", intent: { ...base, at: AT.toISOString(), ledger: null } }, null]);
    // A record kept before the field: readable, and it says nothing of the ledger.
    writeGoogleDisconnectIntent(dir, base, AT);
    const unnamed = readGoogleDisconnectIntent(dir);
    expect(
      [unnamed.state, unnamed.state === "kept" && "ledger" in unnamed.intent],
      "DISCONNECT_RECORD_WITHOUT_LEDGER_READS",
    ).toEqual(["kept", false]);
    const valid = { kind: "google-disconnect-v2", ...base, at: AT.toISOString() };
    const rows: [string, unknown][] = [
      ["a relative path", "google-ledger.sqlite"],
      ["not text", 7],
      ["a control character", "/srv/ithaca/\u0007ledger.sqlite"],
      ["longer than any path", `/${"a".repeat(4096)}`],
    ];
    for (const [name, ledger] of rows) {
      writeFileSync(path, JSON.stringify({ ...valid, ledger }));
      expect(readGoogleDisconnectIntent(dir), `DISCONNECT_RECORD_LEDGER_UNKNOWN: ${name}`).toEqual({
        state: "unknown",
      });
      expect(
        () => writeGoogleDisconnectIntent(dir, { ...base, ledger: ledger as string }, AT),
        `DISCONNECT_RECORD_LEDGER_REFUSED: ${name}`,
      ).toThrow();
    }
    // The longest path Linux allows fits.
    writeGoogleDisconnectIntent(dir, { ...base, ledger: `/${"a".repeat(4095)}` }, AT);
    expect(readGoogleDisconnectIntent(dir).state, "DISCONNECT_RECORD_LONGEST_LEDGER").toBe("kept");

    // Which ledger a start names: this run's, unless an unfinished purge already waits for one.
    const kept = (intent: Partial<typeof base> & { ledger?: string | null }) =>
      ({ state: "kept", intent: { ...base, at: AT.toISOString(), ...intent } }) as const;
    const started = (
      prior: Parameters<typeof startedGoogleDisconnect>[0],
      who: "host" | "cli",
      ledger?: string | null,
    ) => startedGoogleDisconnect(prior, who, MARKER, ODYSSEUS, ledger).ledger;
    expect(
      [
        started({ state: "none" }, "cli", ITHACA),
        started({ state: "none" }, "cli", null),
        started({ state: "none" }, "cli", undefined),
        started(kept({ ledger: ITHACA }), "cli", SCHERIA),
        started(kept({ ledger: ITHACA }), "cli", null),
        started(kept({ ledger: null }), "cli", SCHERIA),
        started(kept({ purges: { cli: "complete" } as never, ledger: ITHACA }), "cli", null),
        started(kept({}), "cli", SCHERIA),
        started({ state: "unknown" }, "cli", SCHERIA),
        started(kept({ ledger: ITHACA }), "host"),
      ],
      "DISCONNECT_START_NAMES_THE_LEDGER",
    ).toEqual([
      ITHACA,
      null,
      undefined,
      ITHACA,
      ITHACA,
      SCHERIA,
      null,
      undefined,
      undefined,
      ITHACA,
    ]);

    // Whether a run that emptied a ledger (or none) covers the one the purge waits for.
    const intent = (ledger?: string | null, cli: "unfinished" | "complete" = "unfinished") => ({
      ...base,
      purges: { cli },
      ...(ledger !== undefined ? { ledger } : {}),
    });
    expect(
      [
        googleDisconnectPendingLedger(intent(ITHACA), ITHACA),
        googleDisconnectPendingLedger(intent(ITHACA), null),
        googleDisconnectPendingLedger(intent(ITHACA), SCHERIA),
        googleDisconnectPendingLedger(intent(null), null),
        googleDisconnectPendingLedger(intent(), null),
        googleDisconnectPendingLedger(intent(), SCHERIA),
        googleDisconnectPendingLedger(intent(ITHACA, "complete"), null),
        googleDisconnectPendingLedger({ ...base, purges: { host: "unfinished" } }, null),
      ],
      "DISCONNECT_PENDING_LEDGER",
    ).toEqual([null, { path: ITHACA }, { path: ITHACA }, null, { path: null }, null, null, null]);

    // Completion: refused, and the record left as it was, for a run that did not empty the named ledger.
    writeGoogleDisconnectIntent(dir, { ...base, ledger: ITHACA }, AT);
    const before = readFileSync(path, "utf8");
    expect(
      [completeGoogleDisconnectPurge(dir, "cli", AT, SCHERIA), readFileSync(path, "utf8")],
      "DISCONNECT_COMPLETION_WAITS_FOR_THE_LEDGER",
    ).toEqual([{ path: ITHACA }, before]);
    expect(
      [completeGoogleDisconnectPurge(dir, "cli", AT, ITHACA), readGoogleDisconnectIntent(dir)],
      "DISCONNECT_COMPLETION_FOR_THE_LEDGER",
    ).toEqual([
      null,
      {
        state: "kept",
        intent: { ...base, at: AT.toISOString(), purges: { cli: "complete" }, ledger: ITHACA },
      },
    ]);
  });

  test("google disconnect record: a path's write after awaited work changes only its own fields over the record as it is now, so the other path's purge survives (#5775)", () => {
    const dir = home(),
      path = join(dir, GOOGLE_DISCONNECT_FILE);
    const ITHACA = "/srv/ithaca/google-ledger.sqlite";
    // The server started with no account yet; brain google disconnect then recorded its purge, for Ithaca's ledger.
    const host = startedGoogleDisconnect({ state: "none" }, "host", MARKER, null);
    writeGoogleDisconnectIntent(dir, host, AT);
    writeGoogleDisconnectIntent(
      dir,
      startedGoogleDisconnect(readGoogleDisconnectIntent(dir), "cli", null, null, ITHACA),
      AT,
    );
    // The server's account, then its end, from its copy taken before: the CLI's purge and ledger stay.
    reviseGoogleDisconnectIntent(dir, "host", { ...host, account: ODYSSEUS }, "account", AT);
    reviseGoogleDisconnectIntent(
      dir,
      "host",
      { ...host, account: ODYSSEUS, phase: "ended", cause: "revocation_failed" },
      "ended",
      AT,
    );
    expect(readGoogleDisconnectIntent(dir), "DISCONNECT_REVISE_KEEPS_THE_OTHER_PURGE").toEqual({
      state: "kept",
      intent: {
        connection: null,
        phase: "ended",
        cause: "revocation_failed",
        at: AT.toISOString(),
        account: ODYSSEUS,
        purges: { host: "unfinished", cli: "unfinished" },
        ledger: ITHACA,
      },
    });
    // An account the record already names stays; only one where it names none is filled in.
    reviseGoogleDisconnectIntent(
      dir,
      "cli",
      { ...host, account: "penelope@example.com" },
      "account",
      AT,
    );
    expect(
      readGoogleDisconnectIntent(dir),
      "DISCONNECT_REVISE_KEEPS_THE_RECORDED_ACCOUNT",
    ).toMatchObject({ intent: { account: ODYSSEUS } });
    // A path's own purge the record lost (rewritten over one that could not be read) comes back unfinished, with the
    // CLI's ledger.
    writeGoogleDisconnectIntent(dir, { ...host, account: null, purges: { host: "complete" } }, AT);
    reviseGoogleDisconnectIntent(
      dir,
      "cli",
      {
        ...startedGoogleDisconnect({ state: "none" }, "cli", null, ODYSSEUS, ITHACA),
        phase: "ended",
        cause: null,
      },
      "ended",
      AT,
    );
    expect(readGoogleDisconnectIntent(dir), "DISCONNECT_REVISE_RESTORES_ITS_OWN_PURGE").toEqual({
      state: "kept",
      intent: {
        connection: MARKER,
        phase: "ended",
        cause: null,
        at: AT.toISOString(),
        account: ODYSSEUS,
        purges: { host: "complete", cli: "unfinished" },
        ledger: ITHACA,
      },
    });
    // No readable record: the path's own one is written whole.
    for (const [name, prepare] of [
      ["none", () => rmSync(path)],
      ["unknown", () => writeFileSync(path, "unravelled by night")],
    ] as const) {
      prepare();
      reviseGoogleDisconnectIntent(
        dir,
        "host",
        { ...host, account: ODYSSEUS, phase: "ended", cause: null },
        "ended",
        AT,
      );
      expect(readGoogleDisconnectIntent(dir), `DISCONNECT_REVISE_OVER_${name}`).toEqual({
        state: "kept",
        intent: {
          connection: MARKER,
          phase: "ended",
          cause: null,
          at: AT.toISOString(),
          account: ODYSSEUS,
          purges: { host: "unfinished" },
        },
      });
    }
  });
});

describe("emptying a Google home", () => {
  test("google home purge: the token file first, then every file connect and the session leave, and nothing else", () => {
    const dir = home();
    for (const name of [
      ...GOOGLE_HOME_FILES,
      ".token.enc.0123456789abcdef.tmp",
      ".connect-0123456789abcdef01234567.used",
      ".generation-0123456789abcdef01234567.tmp",
      ".revocation-0123456789abcdef01234567.tmp",
      "ithaca-notes.txt",
      ".hidden-by-penelope",
    ])
      writeFileSync(join(dir, name), "sealed");
    mkdirSync(join(dir, "loom"));
    const planned = googleHomePurgeNames(dir);
    const purged = purgeGoogleHome(dir);
    expect(purged.token, "GOOGLE_PURGE_TOKEN_REMOVED").toBe("removed");
    expect(purged.removed[0], "GOOGLE_PURGE_TOKEN_FIRST").toBe(GOOGLE_TOKEN_FILE);
    expect(purged.removed, "GOOGLE_PURGE_REMOVES_WHAT_IT_PLANNED").toEqual(planned);
    expect(purged.removed.slice(0, 4), "GOOGLE_PURGE_KNOWN_FILES").toEqual([
      GOOGLE_TOKEN_FILE,
      GOOGLE_PENDING_FILE,
      GOOGLE_GENERATION_FILE,
      GOOGLE_REVOCATION_FILE,
    ]);
    expect(purged.removed, "GOOGLE_PURGE_LEFTOVERS").toHaveLength(8);
    expect(readdirSync(dir).sort(), "GOOGLE_PURGE_LEAVES_OTHER_ENTRIES").toEqual([
      ".hidden-by-penelope",
      "ithaca-notes.txt",
      "loom",
    ]);
    expect(purged.failed, "GOOGLE_PURGE_NOTHING_FAILED").toEqual([]);
    expect(purgeGoogleHome(dir), "GOOGLE_PURGE_AGAIN_FINDS_NOTHING").toEqual({
      token: "absent",
      removed: [],
      failed: [],
    });
    expect(purgeGoogleHome(join(dir, "never-made")), "GOOGLE_PURGE_MISSING_HOME").toEqual({
      token: "absent",
      removed: [],
      failed: [],
    });
  });

  test("google home purge: a file it cannot remove is reported with its code, and the rest is still removed", () => {
    const dir = home();
    for (const name of GOOGLE_HOME_FILES) writeFileSync(join(dir, name), "sealed");
    // A directory where the generation file belongs: unlink refuses it.
    rmSync(join(dir, GOOGLE_GENERATION_FILE));
    mkdirSync(join(dir, GOOGLE_GENERATION_FILE));
    const purged = purgeGoogleHome(dir);
    expect(purged.token, "GOOGLE_PURGE_TOKEN_STILL_REMOVED").toBe("removed");
    expect(
      purged.failed.map((entry) => entry.name),
      "GOOGLE_PURGE_FAILURE_REPORTED",
    ).toEqual([GOOGLE_GENERATION_FILE]);
    expect(purged.failed[0]!.code, "GOOGLE_PURGE_FAILURE_HAS_A_CODE").toMatch(/^E[A-Z]+$/);
    expect(
      existsSync(join(dir, GOOGLE_REVOCATION_FILE)),
      "GOOGLE_PURGE_CONTINUES_PAST_A_FAILURE",
    ).toBe(false);
  });
});

describe("the token session's durable restriction", () => {
  const granted = () =>
    Response.json({ access_token: "ya29.odysseus", expires_in: 3599, token_type: "Bearer" });
  const refusedGrant = () => Response.json({ error: "invalid_grant" }, { status: 400 });
  const signal = () => new AbortController().signal;
  const failure = (pending: Promise<unknown>) =>
    pending.then(
      () => "resolved",
      (error: unknown) => (error instanceof GoogleTokenError ? error.reason : String(error)),
    );

  test("google session: a refused refresh of the file's grant is handed to persistRevocation once; a later session that loads it as revoked never asks Google", async () => {
    const kept: GoogleTokenRecord[] = [];
    const google = endpoint(refusedGrant);
    const first = createGoogleTokenSession({
      load: async () => ({ ok: true, record: record() }),
      fetch: google.fetch,
      persistRevocation: (value) => {
        kept.push(value);
      },
    });
    expect(await failure(first.accessToken(signal())), "GOOGLE_REFUSED").toBe("revoked");
    expect(
      kept.map((value) => value.refreshToken),
      "GOOGLE_REFUSAL_KEPT_FOR_THE_FILE_GRANT",
    ).toEqual([REFRESH]);
    expect(await failure(first.accessToken(signal())), "GOOGLE_STAYS_REFUSED").toBe("revoked");
    expect(kept, "GOOGLE_KEPT_ONCE").toHaveLength(1);
    // After a restart: the load reports the kept refusal.
    const none = endpoint();
    const second = createGoogleTokenSession({
      load: async () => ({ ok: true, record: record(), revoked: true }),
      fetch: none.fetch,
    });
    expect(await failure(second.accessToken(signal())), "GOOGLE_RESTART_RESTRICTED").toBe(
      "revoked",
    );
    expect(await second.onInvalidToken(signal()), "GOOGLE_RESTART_INVALID_TOKEN_IS_REVOKED").toBe(
      true,
    );
    expect(second.revoked(record()), "GOOGLE_RESTART_REPORTS_REVOKED").toBe(true);
    expect(none.calls, "GOOGLE_RESTART_NO_GOOGLE_CALL").toEqual([]);
    // Another grant in the file (a reconnect) is not restricted by it.
    const third = createGoogleTokenSession({
      load: async () => ({ ok: true, record: record({ refreshToken: "1//telemachus-new-grant" }) }),
      fetch: endpoint(granted).fetch,
    });
    expect(await third.accessToken(signal()), "GOOGLE_RECONNECT_UNRESTRICTED").toBe(
      "ya29.odysseus",
    );
  });

  test("google session: a refusal that could not be kept is reported once and kept on the grant's next load", async () => {
    const events: GoogleTokenEvent["kind"][] = [];
    let fail = true;
    const kept: string[] = [];
    const session = createGoogleTokenSession({
      load: async () => ({ ok: true, record: record() }),
      fetch: endpoint(refusedGrant).fetch,
      persistRevocation: (value) => {
        if (fail) throw new Error("the home is read-only");
        kept.push(value.refreshToken);
      },
      report: (event) => events.push(event.kind),
    });
    expect(await failure(session.accessToken(signal())), "GOOGLE_REFUSED").toBe("revoked");
    expect(await failure(session.accessToken(signal())), "GOOGLE_STILL_REFUSED_IN_MEMORY").toBe(
      "revoked",
    );
    expect(
      events.filter((kind) => kind === "revocation_unsaved"),
      "GOOGLE_UNSAVED_REPORTED_ONCE",
    ).toHaveLength(1);
    expect(kept, "GOOGLE_NOTHING_KEPT_WHILE_FAILING").toEqual([]);
    fail = false;
    expect(await failure(session.accessToken(signal())), "GOOGLE_REFUSED_AGAIN").toBe("revoked");
    expect(kept, "GOOGLE_KEPT_ON_A_LATER_LOAD").toEqual([REFRESH]);
  });

  test("google session: a refusal of a grant the file no longer holds is never kept", async () => {
    let current = record();
    const kept: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const google: GoogleTokenFetch = async (url) => {
      if (url !== GOOGLE_TOKEN_ENDPOINT) throw new Error("unexpected endpoint");
      await held;
      return refusedGrant();
    };
    const session = createGoogleTokenSession({
      load: async () => ({ ok: true, record: current }),
      fetch: google,
      persistRevocation: (value) => {
        kept.push(value.refreshToken);
      },
    });
    const pending = failure(session.accessToken(signal()));
    await Bun.sleep(5);
    // Reconnected while the old grant's refresh was in flight: the next load sees the new grant.
    current = record({ refreshToken: "1//telemachus-new-grant" });
    const after = failure(session.onInvalidToken(signal()));
    await Bun.sleep(5);
    release();
    await Promise.all([pending, after]);
    expect(kept.includes(REFRESH), "GOOGLE_OBSOLETE_GRANT_NOT_KEPT").toBe(false);
    expect(kept, "GOOGLE_CURRENT_GRANT_KEPT_CONTROL").toEqual(["1//telemachus-new-grant"]);
  });

  test("google session: a refresh still in flight when forget runs stores nothing and hands out no token", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const forms: URLSearchParams[] = [];
    const google: GoogleTokenFetch = async (url, init) => {
      if (url !== GOOGLE_TOKEN_ENDPOINT) throw new Error("unexpected endpoint");
      forms.push(new URLSearchParams(String(init.body)));
      if (forms.length > 1) return granted();
      await held;
      // Google answers after the disconnect, with a new refresh token too.
      return Response.json({
        access_token: "ya29.after-forget",
        expires_in: 3599,
        token_type: "Bearer",
        refresh_token: "1//odysseus-rotated-after-forget",
      });
    };
    const session = createGoogleTokenSession({
      load: async () => ({ ok: true, record: record() }),
      fetch: google,
    });
    const settle = (pending: Promise<string>) =>
      pending.then(
        (token) => token,
        (error: unknown) => (error instanceof GoogleTokenError ? error.reason : String(error)),
      );
    const pending = settle(session.accessToken(signal()));
    await until(() => forms.length === 1, "the held refresh");
    session.forget();
    // A call after forget starts its own refresh: it never joins the one forget left behind.
    const next = settle(session.accessToken(signal()));
    release();
    expect(await pending, "GOOGLE_FORGOTTEN_REFRESH_HANDS_OUT_NOTHING").toBe("token_changed");
    expect(await next, "GOOGLE_FORGOTTEN_REFRESH_NOT_JOINED").toBe("ya29.odysseus");
    expect(await session.accessToken(signal()), "GOOGLE_FORGOTTEN_REFRESH_NOT_CACHED").toBe(
      "ya29.odysseus",
    );
    // Google rejects the token: the forced refresh sends the stored refresh token, never the one Google returned after forget.
    expect(await session.onInvalidToken(signal()), "GOOGLE_REFRESHED_ON_REJECTION").toBe(false);
    expect(
      forms.map((form) => form.get("refresh_token")),
      "GOOGLE_FORGOTTEN_ROTATION_NOT_KEPT",
    ).toEqual([REFRESH, REFRESH, REFRESH]);
  });

  test("google session: evidence of a refusal that cannot be read refuses the call without asking Google, and is never counted as Google's refusal", async () => {
    let restricted = true;
    const google = endpoint(granted);
    const session = createGoogleTokenSession({
      load: async () => ({ ok: true, record: record(), restricted }),
      fetch: google.fetch,
    });
    expect(
      await failure(session.accessToken(signal())),
      "GOOGLE_UNREADABLE_REFUSES_WITHOUT_GOOGLE",
    ).toBe("revoked");
    expect(await session.onInvalidToken(signal()), "GOOGLE_UNREADABLE_INVALID_TOKEN_REFUSES").toBe(
      true,
    );
    expect(google.calls, "GOOGLE_UNREADABLE_SENDS_NOTHING").toEqual([]);
    // Unknown is not revoked: disconnect reads `revoked()` as Google's own refusal, and must still revoke this grant.
    expect(
      [session.revoked(record()), session.revoked()],
      "GOOGLE_UNREADABLE_IS_NOT_REFUSED",
    ).toEqual([false, false]);
    // The evidence becomes readable and says nothing against the grant: nothing was recorded, so the grant works.
    restricted = false;
    expect(await session.accessToken(signal()), "GOOGLE_UNREADABLE_LEAVES_NOTHING_BEHIND").toBe(
      "ya29.odysseus",
    );
  });

  test("google session: a forget while the access operation's first load is still running hands out no token and starts no refresh", async () => {
    let release!: () => void,
      loading = false;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const google = endpoint(granted, granted);
    const session = createGoogleTokenSession({
      fetch: google.fetch,
      load: async () => {
        if (!loading) {
          loading = true;
          await held;
        }
        return { ok: true, record: record() };
      },
    });
    const pending = failure(session.accessToken(signal()));
    await until(() => loading, "the held first load");
    session.forget();
    release();
    expect(await pending, "GOOGLE_FORGET_DURING_LOAD_HANDS_OUT_NOTHING").toBe("token_changed");
    expect(google.calls, "GOOGLE_FORGET_DURING_LOAD_REFRESHES_NOTHING").toEqual([]);
    // The next operation runs in the new epoch: it loads, refreshes and answers.
    expect(await session.accessToken(signal()), "GOOGLE_AFTER_FORGET_DURING_LOAD").toBe(
      "ya29.odysseus",
    );
    expect(google.calls, "GOOGLE_AFTER_FORGET_DURING_LOAD_REFRESHED_ONCE").toHaveLength(1);
  });

  /**
   * A session whose `at`th load answer, or whose first refresh, schedules one forget as it answers. The load's answer is asked
   * for `restricted` last, after the session's own epoch check, and a refresh reports `refreshed` after its own: the forget runs
   * after both checks and before the access operation's continuation resumes (#5571).
   */
  function overtaken(at: number | "refresh") {
    const google = endpoint(granted, granted);
    let loads = 0,
      armed = true;
    const seen = { sent: -1, loads: -1 };
    const forget = () => {
      if (!armed) return;
      armed = false;
      queueMicrotask(() => {
        seen.sent = google.calls.length;
        seen.loads = loads;
        session.forget();
      });
    };
    const session = createGoogleTokenSession({
      fetch: google.fetch,
      load: async () => {
        const n = ++loads;
        return {
          ok: true,
          record: record(),
          get restricted() {
            if (at === n) forget();
            return false;
          },
        };
      },
      report: (event) => {
        if (at === "refresh" && event.kind === "refreshed") forget();
      },
    });
    const settle = (pending: Promise<unknown>) =>
      pending.then(
        (value) => value,
        (error: unknown) => (error instanceof GoogleTokenError ? error.reason : String(error)),
      );
    return {
      access: () => settle(session.accessToken(signal())),
      rejected: () => settle(session.onInvalidToken(signal())),
      /** What happened after the forget ran: requests sent to Google, loads of the file. */
      after: () => ({
        forgotten: seen.sent >= 0,
        sent: google.calls.length - seen.sent,
        loads: loads - seen.loads,
      }),
    };
  }

  test("google session: a forget scheduled after the first load answered, before the access operation resumes, starts no refresh", async () => {
    const s = overtaken(1);
    expect(await s.access(), "GOOGLE_FORGET_AFTER_THE_LOAD_HANDS_OUT_NOTHING").toBe(
      "token_changed",
    );
    expect(s.after(), "GOOGLE_FORGET_AFTER_THE_LOAD_STARTS_NO_REFRESH").toEqual({
      forgotten: true,
      sent: 0,
      loads: 0,
    });
    // The next operation runs in the new epoch: it loads, refreshes and answers.
    expect(await s.access(), "GOOGLE_AFTER_AN_OVERTAKEN_LOAD").toBe("ya29.odysseus");
  });

  test("google session: a forget scheduled after the refresh answered, before the access operation resumes, reads nothing more", async () => {
    const s = overtaken("refresh");
    expect(await s.access(), "GOOGLE_FORGET_AFTER_THE_REFRESH_HANDS_OUT_NOTHING").toBe(
      "token_changed",
    );
    expect(s.after(), "GOOGLE_FORGET_AFTER_THE_REFRESH_READS_NOTHING").toEqual({
      forgotten: true,
      sent: 0,
      loads: 0,
    });
  });

  test("google session: a forget scheduled after the last load answered, before the access operation resumes, hands out no token", async () => {
    const s = overtaken(2);
    expect(await s.access(), "GOOGLE_FORGET_AFTER_THE_LAST_LOAD_HANDS_OUT_NOTHING").toBe(
      "token_changed",
    );
    expect(s.after(), "GOOGLE_FORGET_AFTER_THE_LAST_LOAD_CONTROL").toEqual({
      forgotten: true,
      sent: 0,
      loads: 0,
    });
  });

  test("google session: a forget scheduled after a rejected token's load answered starts no refresh", async () => {
    const s = overtaken(1);
    expect(await s.rejected(), "GOOGLE_FORGET_AFTER_THE_REJECTION_LOAD_ANSWERS_NOTHING").toBe(
      "token_changed",
    );
    expect(s.after(), "GOOGLE_FORGET_AFTER_THE_REJECTION_LOAD_STARTS_NO_REFRESH").toEqual({
      forgotten: true,
      sent: 0,
      loads: 0,
    });
  });

  test("google session: a forget scheduled after a rejected token's refresh answered gets no answer", async () => {
    const s = overtaken("refresh");
    expect(await s.rejected(), "GOOGLE_FORGET_AFTER_THE_REJECTION_REFRESH_ANSWERS_NOTHING").toBe(
      "token_changed",
    );
    expect(s.after(), "GOOGLE_FORGET_AFTER_THE_REJECTION_REFRESH_CONTROL").toEqual({
      forgotten: true,
      sent: 0,
      loads: 0,
    });
    expect(await s.access(), "GOOGLE_AFTER_AN_OVERTAKEN_REFRESH").toBe("ya29.odysseus");
  });

  test("google session: forget aborts the refresh in flight, so its request and record do not outlive it", async () => {
    const signals: AbortSignal[] = [];
    const google: GoogleTokenFetch = async (url, init) => {
      if (url !== GOOGLE_TOKEN_ENDPOINT) throw new Error("unexpected endpoint");
      signals.push(init.signal!);
      // Answers only when aborted; a watchdog, not a product timing, ends it otherwise.
      await Promise.race([
        new Promise((resolve) => init.signal!.addEventListener("abort", resolve, { once: true })),
        Bun.sleep(2_000),
      ]);
      throw new Error("aborted");
    };
    const session = createGoogleTokenSession({
      load: async () => ({ ok: true, record: record() }),
      fetch: google,
      timeoutMs: 60_000,
    });
    const pending = failure(session.accessToken(signal()));
    await until(() => signals.length === 1, "the refresh in flight");
    expect(signals[0]!.aborted, "GOOGLE_REFRESH_RUNNING_CONTROL").toBe(false);
    session.forget();
    expect(signals[0]!.aborted, "GOOGLE_FORGET_ABORTS_THE_REFRESH").toBe(true);
    expect(await pending, "GOOGLE_ABORTED_REFRESH_HANDS_OUT_NOTHING").toBe("token_changed");
  });

  test("google session: forget aborts every refresh still running, a flight a reconnect displaced included (#5604 item 16)", async () => {
    /** Each credential-bearing request still running at Google, named in the order it started. */
    const running = new Set<string>();
    const signals: AbortSignal[] = [];
    const google: GoogleTokenFetch = async (url, init) => {
      if (url !== GOOGLE_TOKEN_ENDPOINT) throw new Error("unexpected endpoint");
      const flight = `flight-${signals.length + 1}`;
      signals.push(init.signal!);
      running.add(flight);
      try {
        // Answers only when aborted; a watchdog, not a product timing, ends it otherwise.
        await Promise.race([
          new Promise((resolve) => init.signal!.addEventListener("abort", resolve, { once: true })),
          Bun.sleep(2_000),
        ]);
      } finally {
        running.delete(flight);
      }
      throw new Error("aborted");
    };
    let current = record();
    const session = createGoogleTokenSession({
      load: async () => ({ ok: true, record: current }),
      fetch: google,
      timeoutMs: 60_000,
    });
    // Refresh A starts for the first connection.
    const first = failure(session.accessToken(signal()));
    await until(() => signals.length === 1, "refresh A in flight");
    // A reconnect keeps the grant but is another connection: the next access starts refresh B, which displaces A.
    current = record({ connectedAt: "2026-07-12T09:20:00.000Z" });
    const second = failure(session.accessToken(signal()));
    await until(() => signals.length === 2, "refresh B in flight");
    expect([...running].sort(), "GOOGLE_TWO_FLIGHTS_RUNNING_CONTROL").toEqual([
      "flight-1",
      "flight-2",
    ]);
    session.forget();
    expect(
      signals.map((value) => value.aborted),
      "GOOGLE_FORGET_ABORTS_THE_DISPLACED_FLIGHT",
    ).toEqual([true, true]);
    await until(() => running.size === 0, "every aborted request ended");
    expect([...running], "GOOGLE_NO_CREDENTIAL_REQUEST_OUTLIVES_FORGET").toEqual([]);
    expect(await Promise.all([first, second]), "GOOGLE_DISPLACED_FLIGHTS_HAND_OUT_NOTHING").toEqual(
      ["token_changed", "token_changed"],
    );
  });

  test("google session: forget drops the cached access token", async () => {
    const google = endpoint(granted, granted);
    const session = createGoogleTokenSession({
      load: async () => ({ ok: true, record: record() }),
      fetch: google.fetch,
    });
    expect(await session.accessToken(signal()), "GOOGLE_FIRST_TOKEN").toBe("ya29.odysseus");
    expect(await session.accessToken(signal()), "GOOGLE_CACHED_TOKEN").toBe("ya29.odysseus");
    expect(google.calls, "GOOGLE_CACHE_CONTROL").toHaveLength(1);
    session.forget();
    expect(await session.accessToken(signal()), "GOOGLE_AFTER_FORGET").toBe("ya29.odysseus");
    expect(google.calls, "GOOGLE_FORGET_DROPS_THE_ACCESS_TOKEN").toHaveLength(2);
  });
});

describe("the token file reader's memory", () => {
  test("google token reader: forget drops the last decrypted record, and a read in flight when it runs keeps none", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const reader = createGoogleTokenReader();
    const first = await reader.read(dir, KEY);
    expect(first, "GOOGLE_READER_OPENS").toMatchObject({
      ok: true,
      record: { refreshToken: REFRESH },
    });
    expect(await reader.read(dir, KEY), "GOOGLE_READER_CACHE_CONTROL").toBe(first);
    reader.forget();
    const second = await reader.read(dir, KEY);
    expect(second, "GOOGLE_READER_FORGETS_THE_RECORD").not.toBe(first);
    expect(second, "GOOGLE_READER_SAME_FILE_AFTER_FORGET").toEqual(first);
    // Forgotten while a read decrypts: that read answers, but keeps nothing for the next.
    reader.forget();
    const inflight = reader.read(dir, KEY);
    reader.forget();
    const third = await inflight;
    expect(await reader.read(dir, KEY), "GOOGLE_READER_INFLIGHT_KEEPS_NOTHING").not.toBe(third);
  });
});
