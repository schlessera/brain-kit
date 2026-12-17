/**
 * The host secret store (#5703): a sealed file in a host-only home, checked on
 * every use; values never leave it except to the relay; widening where a
 * secret may go needs the value again; a store that cannot be used makes
 * secrets unavailable with its cause.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { GoogleHomeLayout } from "../src/google/home.js";
import { secretsWorkerMasks } from "../src/secrets/home.js";
import { createHostSecretStore, SECRETS_FILE, SECRET_VALUE_MAX } from "../src/secrets/store.js";

const ROOT = resolve(import.meta.dir, "../../..");
const KEY = "odysseus-secrets-key-0123456789abcdefghij";
const SENTINEL = "odysseus-sentinel-store-5f0c2d9a";
const ORIGIN = "https://api.ithaca.invalid";
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A layout under the repository's own tmp directory, outside every temp area. */
function layout() {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-secret-store-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const brain = join(root, "brain"),
    state = join(root, "state"),
    serverHome = join(root, "server-home"),
    temp = join(root, "temp"),
    home = join(root, "secrets-home");
  for (const path of [brain, state, serverHome, temp]) mkdirSync(path, { recursive: true });
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  const homeLayout: GoogleHomeLayout = {
    brainPath: brain,
    dbPath: join(state, "ui.db"),
    workerMounts: [serverHome],
    tempAreas: [temp],
  };
  return { root, brain, state, home, homeLayout };
}

function store(options: { home?: string | undefined; key?: string | undefined } = {}) {
  const f = layout();
  const home = "home" in options ? options.home : f.home;
  const masks = secretsWorkerMasks(home, f.homeLayout, { hold: true });
  cleanups.unshift(() => masks.close());
  return {
    f,
    store: createHostSecretStore({
      home,
      key: "key" in options ? options.key : KEY,
      layout: f.homeLayout,
      mask: masks.home,
    }),
  };
}

const binding = (origins = [ORIGIN], placement: "bearer" | "x-api-key" = "bearer") => ({
  origins,
  placement,
});

describe("host secret store", () => {
  test("a secret round-trips to the relay only; the listing and the file never hold the value", async () => {
    const { f, store: secrets } = store();
    const put = await secrets.put("ITHACA_HARBOUR", { value: SENTINEL, binding: binding() });
    expect(put.ok).toBe(true);
    const listed = await secrets.list();
    expect(listed.status).toEqual({ available: true });
    expect(listed.secrets).toEqual([
      expect.objectContaining({ name: "ITHACA_HARBOUR", origins: [ORIGIN], placement: "bearer" }),
    ]);
    expect(JSON.stringify(listed), "SECRET_LISTING_HOLDS_NO_VALUE").not.toContain(SENTINEL);
    const file = join(f.home, SECRETS_FILE);
    expect(readFileSync(file, "utf8"), "SECRET_FILE_SEALED").not.toContain(SENTINEL);
    expect(statSync(file).mode & 0o777, "SECRET_FILE_OWNER_ONLY").toBe(0o600);
    expect(await secrets.relaySecret("ITHACA_HARBOUR")).toEqual({
      value: SENTINEL,
      origins: [ORIGIN],
      placement: "bearer",
    });
    expect(await secrets.relaySecret("PENELOPE_LOOM")).toBeUndefined();
    expect(await secrets.remove("ITHACA_HARBOUR")).toEqual({ ok: true });
    expect(await secrets.relaySecret("ITHACA_HARBOUR")).toBeUndefined();
  });

  test("a secret's destinations cannot be widened without re-entering the value", async () => {
    const { store: secrets } = store();
    await secrets.put("ITHACA_HARBOUR", {
      value: SENTINEL,
      binding: binding([ORIGIN, "https://harbour.ithaca.invalid"]),
    });
    const widened = await secrets.put("ITHACA_HARBOUR", {
      binding: binding([ORIGIN, "https://troy.invalid"]),
    });
    expect(widened, "SECRET_WIDENING_NEEDS_VALUE").toEqual({ ok: false, reason: "value_required" });
    const moved = await secrets.put("ITHACA_HARBOUR", { binding: binding([ORIGIN], "x-api-key") });
    expect(moved, "SECRET_PLACEMENT_CHANGE_NEEDS_VALUE").toEqual({
      ok: false,
      reason: "value_required",
    });
    const fresh = await secrets.put("PENELOPE_LOOM", { binding: binding() });
    expect(fresh).toEqual({ ok: false, reason: "value_required" });
    expect((await secrets.relaySecret("ITHACA_HARBOUR"))?.origins).toEqual([
      ORIGIN,
      "https://harbour.ithaca.invalid",
    ]);
    const narrowed = await secrets.put("ITHACA_HARBOUR", { binding: binding([ORIGIN]) });
    expect(narrowed.ok, "SECRET_NARROWING_KEEPS_VALUE").toBe(true);
    expect(await secrets.relaySecret("ITHACA_HARBOUR")).toEqual({
      value: SENTINEL,
      origins: [ORIGIN],
      placement: "bearer",
    });
    const replaced = await secrets.put("ITHACA_HARBOUR", {
      value: `${SENTINEL}-rotated`,
      binding: binding([ORIGIN, "https://troy.invalid"]),
    });
    expect(replaced.ok, "SECRET_WIDENING_WITH_VALUE").toBe(true);
  });

  test("a value with a line break, an over-long or a too-short value is refused at capture", async () => {
    const { store: secrets } = store();
    for (const [value, reason] of [
      [`${SENTINEL}\r\nx-forwarded-for: troy`, "value_line_break"],
      [`${SENTINEL}\n`, "value_line_break"],
      ["a".repeat(SECRET_VALUE_MAX + 1), "value_too_long"],
      ["short", "value_too_short"],
      [`${SENTINEL} space`, "value_characters"],
    ] as const)
      expect(await secrets.put("ITHACA_HARBOUR", { value, binding: binding() }), reason).toEqual({
        ok: false,
        reason,
      });
    expect((await secrets.list()).secrets).toEqual([]);
  });

  test("names and bindings are validated: only exact https origins", async () => {
    const { store: secrets } = store();
    expect(await secrets.put("ithaca", { value: SENTINEL, binding: binding() })).toEqual({
      ok: false,
      reason: "name_invalid",
    });
    for (const origins of [
      ["http://api.ithaca.invalid"],
      ["https://api.ithaca.invalid/v1"],
      ["https://user@api.ithaca.invalid"],
      [],
    ])
      expect(
        await secrets.put("ITHACA_HARBOUR", { value: SENTINEL, binding: binding(origins) }),
      ).toEqual({ ok: false, reason: "binding_invalid" });
  });

  test("an unusable store makes secrets unavailable with its cause, and the relay lookup throws", async () => {
    const unset = store({ home: undefined }).store;
    expect(unset.status()).toEqual(
      expect.objectContaining({ available: false, reason: "home_unset" }),
    );
    expect(store({ key: undefined }).store.status()).toEqual(
      expect.objectContaining({ available: false, reason: "key_unset" }),
    );
    expect(store({ key: "too-short" }).store.status()).toEqual(
      expect.objectContaining({ available: false, reason: "key_short" }),
    );
    const open = store();
    chmodSync(open.f.home, 0o755);
    const status = open.store.status();
    expect(status, "SECRET_HOME_MODE_REFUSED").toEqual(
      expect.objectContaining({ available: false, reason: "home_refused" }),
    );
    expect(JSON.stringify(status)).toContain("BRAIN_UI_SECRETS_HOME");
    expect(JSON.stringify(status)).toContain("(home_mode)");
    expect(JSON.stringify(status), "SECRETS_REFUSAL_OWN_REMEDY").not.toMatch(/Google|account/);
    expect(JSON.stringify(status), "REFUSAL_NAMES_SETTING_NOT_PATH").not.toContain(open.f.home);
    chmodSync(open.f.home, 0o700);
    expect(open.store.status()).toEqual({ available: true });
    await expect(unset.relaySecret("ITHACA_HARBOUR")).rejects.toThrow();
  });

  test("a corrupt or foreign-key file is unavailable with its cause, and recovers once replaced", async () => {
    const { f, store: secrets } = store();
    await secrets.put("ITHACA_HARBOUR", { value: SENTINEL, binding: binding() });
    const file = join(f.home, SECRETS_FILE);
    const sealed = readFileSync(file, "utf8");
    writeFileSync(file, "not an envelope", { mode: 0o600 });
    const corrupt = await secrets.list();
    expect(corrupt.status, "SECRET_STORE_CORRUPT").toEqual(
      expect.objectContaining({ available: false, reason: "store_unreadable" }),
    );
    expect(corrupt.secrets).toEqual([]);
    const otherMasks = secretsWorkerMasks(f.home, f.homeLayout, { hold: true });
    cleanups.unshift(() => otherMasks.close());
    const other = createHostSecretStore({
      home: f.home,
      key: `${KEY}-other`,
      layout: f.homeLayout,
      mask: otherMasks.home,
    });
    writeFileSync(file, sealed, { mode: 0o600 });
    expect((await other.list()).status).toEqual(
      expect.objectContaining({ available: false, reason: "store_key_mismatch" }),
    );
    expect((await secrets.list()).secrets.map((entry) => entry.name)).toEqual(["ITHACA_HARBOUR"]);
  });
});
