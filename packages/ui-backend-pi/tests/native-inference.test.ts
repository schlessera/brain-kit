/** The selected provider's own login, for a trusted local pi turn the relay does not carry (#3137). */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { piNativeInference } from "../src/host-inference";
import { syncPiAuth } from "../src/session-storage";

const ORIGINS = "BRAIN_UI_PI_CREDENTIAL_ORIGINS";
let agentDir: string;
const saved = process.env[ORIGINS];
beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "odysseus-pi-native-"));
  delete process.env[ORIGINS];
});
afterEach(() => {
  if (saved === undefined) delete process.env[ORIGINS];
  else process.env[ORIGINS] = saved;
  rmSync(agentDir, { recursive: true, force: true });
});
const write = (name: string, value: unknown) =>
  writeFileSync(join(agentDir, name), JSON.stringify(value));
const google = (environment: Record<string, string> = {}) =>
  piNativeInference({ provider: "google", agentDir, environment });

test("only the selected provider's entries and variables are given", () => {
  const login = { type: "api_key", key: "odysseus-google-key" };
  write("auth.json", { google: login, openai: { type: "api_key", key: "odysseus-other-key" } });
  write("models.json", {
    providers: {
      google: { headers: { "x-voyage": "$ODYSSEUS_VOYAGE" } },
      anthropic: { apiKey: "odysseus-anthropic-key" },
    },
  });
  const native = google({ GEMINI_API_KEY: "a", OPENAI_API_KEY: "b" });
  expect(JSON.parse(native.files["auth.json"]!)).toEqual({ google: login });
  expect(Object.keys(JSON.parse(native.files["models.json"]!).providers)).toEqual(["google"]);
  expect([...native.credentialEnv].sort()).toEqual(["GEMINI_API_KEY", "ODYSSEUS_VOYAGE"]);
});

test("a credential that runs a command is refused, and the command does not run", () => {
  const ran = join(agentDir, "ran");
  write("auth.json", { google: { type: "api_key", key: `!touch ${ran}` } });
  expect(() => google()).toThrow("runs a command");
  write("auth.json", {});
  write("models.json", { providers: { google: { apiKey: `!touch ${ran}` } } });
  expect(() => google()).toThrow("runs a command");
  expect(() => readFileSync(ran)).toThrow();
});

test("an endpoint the owner has not listed never receives the credential", () => {
  write("models.json", { providers: { google: { baseUrl: "https://scylla.example/v1" } } });
  expect(() => google()).toThrow("https://scylla.example may not receive google's credential");
  process.env[ORIGINS] = "google=https://scylla.example";
  expect(google().provider).toBe("google");
});

test("a refreshed login is merged for its provider alone", () => {
  const original = JSON.stringify({ google: { type: "oauth", access: "old" } });
  write("auth.json", {
    google: { type: "oauth", access: "old" },
    openai: { type: "api_key", key: "odysseus-other-key" },
  });
  const google = { type: "oauth", access: "new" },
    foreign = JSON.stringify({ google, openai: { type: "api_key", key: "scylla" } });
  expect(() => syncPiAuth(agentDir, original, foreign, "google")).toThrow("only its own provider");
  syncPiAuth(agentDir, original, JSON.stringify({ google }), "google");
  expect(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"))).toEqual({
    google: { type: "oauth", access: "new" },
    openai: { type: "api_key", key: "odysseus-other-key" },
  });
});
