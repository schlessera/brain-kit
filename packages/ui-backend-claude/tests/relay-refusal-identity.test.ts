/**
 * #5612 item 63: a relay refusal's answer names that refusal, and the installed native runtime repeats the name in the
 * failure it reports, so a live turn binds its failure to the refusal of its own request. A provider error forwarded
 * earlier in the turn leaves order no way to bind it (#5612 F1 review): only the name does. Items 77 and 78: what the
 * runtime reports for a stream the relay ends itself, and for a refusal on a host whose managed `apiKeyHelper` fails.
 * Offline: the runtime runs with only loopback, against a real relay and a loopback provider.
 */
import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  WORKER_EGRESS_DIR,
  type InferenceRelayEvent,
} from "@schlessera/brain-host-runtime/internal";

const root = resolve(import.meta.dir, "../../..");
/**
 * Where the runtime reads managed settings, which outrank every other settings source: an `apiKeyHelper` some hosts
 * install there changes how it words an auth-class refusal (#5612 item 78). The probe gives the runtime a directory of
 * its own there, inside its own mount namespace: the host's `/etc` is mounted entry by entry over an empty one, the
 * host's managed settings directory is left out without being read, and the probe's own takes its place.
 */
const MANAGED_SETTINGS = "/etc/claude-code";

/** The bwrap arguments that mount the host's `/etc` with the probe's `managed` directory as its managed settings. */
function etcWithManagedSettings(managed: string): string[] {
  const mounts = ["--tmpfs", "/etc"];
  for (const entry of readdirSync("/etc", { withFileTypes: true })) {
    const path = join("/etc", entry.name);
    if (path === MANAGED_SETTINGS) continue;
    mounts.push(
      ...(entry.isSymbolicLink()
        ? ["--symlink", readlinkSync(path), path]
        : ["--bind", path, path]),
    );
  }
  return [...mounts, "--ro-bind", managed, MANAGED_SETTINGS];
}

interface Probed {
  events: InferenceRelayEvent[];
  refused: {
    apiErrors: { error: string; text: string; requestId?: string }[];
    retries: number;
    failure: unknown;
  };
  resumed: {
    result?: { subtype?: string; is_error?: boolean };
    apiErrors: unknown[];
  };
  sent: { refused: string[]; resumed: string[] };
}

async function probe(mode: "identity" | "stop" | "helper" = "identity"): Promise<Probed> {
  const scratch = mkdtempSync(join(tmpdir(), "relay-refusal-identity-"));
  try {
    mkdirSync(join(scratch, "egress"));
    const managed = join(scratch, "managed");
    mkdirSync(managed);
    if (mode === "helper") {
      // A helper that fails, as one that cannot reach its own credential store does offline.
      const helper = join(scratch, "api-key-helper.sh");
      writeFileSync(helper, "#!/bin/sh\nexit 1\n");
      chmodSync(helper, 0o755);
      writeFileSync(
        join(managed, "managed-settings.json"),
        JSON.stringify({ apiKeyHelper: helper }),
      );
    }
    const child = Bun.spawn(
      [
        "bwrap",
        "--unshare-net",
        "--die-with-parent",
        "--bind",
        "/",
        "/",
        "--tmpfs",
        "/run",
        ...etcWithManagedSettings(managed),
        "--bind",
        join(scratch, "egress"),
        WORKER_EGRESS_DIR,
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        process.execPath,
        "--preload",
        join(root, "scripts/test-network-child-preload.ts"),
        join(import.meta.dir, "fixtures/relay-refusal-identity-probe.ts"),
        scratch,
        mode,
      ],
      {
        cwd: root,
        env: { PATH: process.env.PATH!, LANG: "C.UTF-8", TMPDIR: tmpdir() },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out, err, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exit, err || out).toBe(0);
    return JSON.parse(readFileSync(join(scratch, "result.json"), "utf8")) as Probed;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("the installed runtime repeats a relay refusal's identity, which alone binds the turn's failure after a provider error, and never reaches the provider", async () => {
  const observed = await probe();
  const refusals = observed.events.filter((event) => event.outcome === "refused");
  expect(refusals, "RELAY_REFUSED_THE_RETRY").toHaveLength(1);
  const [refusal] = refusals;
  // The provider's error was forwarded before the refusal, in the same turn: order cannot bind the failure.
  expect(
    observed.events.slice(0, observed.events.indexOf(refusal!)),
    "PROVIDER_ERROR_FORWARDED_BEFORE_THE_REFUSAL",
  ).toEqual([{ method: "POST", path: "/v1/messages", outcome: "forwarded", status: 529 }]);
  expect(refusal, "RELAY_REFUSAL_EVENT").toEqual({
    method: "POST",
    path: "/v1/messages",
    outcome: "refused",
    status: 403,
    reason: "Inference network admission refused",
    denialReason: "training_unconfirmed",
    refusal: expect.stringMatching(/^brain-refusal-[0-9a-f]{32}$/),
  });
  expect(observed.refused.apiErrors, "RUNTIME_REPEATS_REFUSAL_IDENTITY").toEqual([
    {
      error: "authentication_failed",
      text: `Failed to authenticate. API Error: 403 Inference network admission refused (${refusal!.refusal})`,
      requestId: refusal!.refusal!,
    },
  ]);
  // The runtime retried the request the provider failed once: that retry is the refused request.
  expect(observed.refused.failure, "LIVE_FAILURE_BOUND_BY_IDENTITY").toEqual({
    attempts: 1,
    errorClass: "host_refused",
    status: 403,
    message:
      "The host refused this model request. This chat holds Google results the owner has not confirmed this model provider may receive, so nothing was sent; confirm on Brain's warning in a typed conversation, or continue in a new chat. If a typed conversation shows no warning, the results may come from an account no confirmation can cover, so continue in a new chat.",
  });
  // The resumed turn reached the provider with the refused turn's prompt, and neither the refusal's words nor its
  // identity: the runtime keeps its API-error message out of the provider's conversation.
  expect(observed.resumed.result, "RESUMED_TURN_ANSWERED").toMatchObject({
    subtype: "success",
    is_error: false,
  });
  expect(observed.resumed.apiErrors, "RESUMED_TURN_NO_API_ERROR").toEqual([]);
  const streamed = observed.sent.resumed.filter((body) => body.includes('"stream":true'));
  expect(streamed.length, "PROVIDER_RECEIVED_THE_RESUMED_TURN").toBeGreaterThan(0);
  for (const body of streamed)
    expect(
      body.split("Odysseus counts the ships at Ithaca.").length - 1,
      "RESUMED_REQUEST_CARRIES_BOTH_PROMPTS",
    ).toBe(2);
  for (const body of [...observed.sent.refused, ...observed.sent.resumed]) {
    expect(body.includes(refusal!.refusal!), "PROVIDER_HISTORY_HOLDS_NO_REFUSAL_IDENTITY").toBe(
      false,
    );
    expect(
      body.includes("Inference network admission refused"),
      "PROVIDER_HISTORY_HOLDS_NO_REFUSAL_TEXT",
    ).toBe(false);
  }
}, 120_000);

/** The unsettled-refusal words a Google check's refusal says, the reviewed sentence for `training_unconfirmed`. */
const UNCONFIRMED =
  "The host refused this model request. This chat holds Google results the owner has not confirmed this model provider may receive, so nothing was sent; confirm on Brain's warning in a typed conversation, or continue in a new chat. If a typed conversation shows no warning, the results may come from an account no confirmation can cover, so continue in a new chat.";

// #5612 item 77: the relay ends each answer's stream itself, as its byte allowance does. The installed runtime reads a
// broken connection: it retries, falls back to a request that does not stream, and reports a lost connection, never
// the relay's words. The relay names each stop with its cause, and the turn's failure, the last request's stop by order,
// says the host stopped it.
test("a stream the relay ends itself: the runtime reports a lost connection, which the relay's own stop binds", async () => {
  const observed = await probe("stop");
  const outcomes: string[] = observed.events.map((event) => event.outcome);
  expect(outcomes.length, "RELAY_STOPPED_EVERY_ATTEMPT").toBeGreaterThanOrEqual(4);
  expect(outcomes, "RELAY_STOPS_IN_ORDER").toEqual(
    Array.from({ length: outcomes.length / 2 }, () => ["forwarded", "failed"]).flat(),
  );
  const stops = observed.events.filter((event) => event.outcome === "failed");
  for (const stop of stops)
    expect(stop, "RELAY_NAMES_ITS_STOP").toEqual({
      method: "POST",
      path: "/v1/messages",
      outcome: "failed",
      status: 200,
      reason: "Inference egress limit exceeded",
      denialReason: "max_bytes_per_turn",
      refusal: expect.stringMatching(/^brain-refusal-[0-9a-f]{32}$/),
    });
  expect(observed.refused.retries, "RUNTIME_RETRIED_THE_BROKEN_STREAM").toBeGreaterThan(0);
  expect(observed.refused.apiErrors, "RUNTIME_REPORTS_A_LOST_CONNECTION").toEqual([
    {
      error: "server_error",
      text: expect.stringMatching(/^API Error: Connection to the API was lost\b/),
    },
  ]);
  const [reported] = observed.refused.apiErrors;
  expect(reported!.text, "RUNTIME_NEVER_READS_THE_STOPS_WORDS").not.toContain("Inference");
  expect(observed.refused.failure, "LOST_CONNECTION_BOUND_TO_THE_RELAYS_STOP").toEqual({
    attempts: observed.refused.retries,
    errorClass: "host_refused",
    message: "The host refused this model request (the turn's network byte limit was reached).",
  });
  for (const body of observed.sent.refused)
    for (const stop of stops)
      expect(body.includes(stop.refusal!), "PROVIDER_NEVER_SEES_A_STOPS_IDENTITY").toBe(false);
}, 120_000);

// #5612 item 78: on a host whose managed settings name an `apiKeyHelper` that fails, the installed runtime rewords a
// relay refusal: its text keeps neither the relay's words nor the refusal's identity. It reports the answer's
// `request-id`, the refusal's identity, as the failure's request identifier, which binds the turn's failure.
test("a host whose managed apiKeyHelper fails: the runtime rewords a refusal but reports its identity as the request id, which binds it", async () => {
  const observed = await probe("helper");
  const refusals = observed.events.filter((event) => event.outcome === "refused");
  expect(refusals.length, "RELAY_REFUSED_EVERY_ATTEMPT").toBeGreaterThan(0);
  expect(
    observed.events.every((event) => event.outcome === "refused"),
    "RELAY_FORWARDED_NOTHING",
  ).toBe(true);
  expect(observed.refused.apiErrors, "RUNTIME_REWORDS_THE_REFUSAL").toEqual([
    {
      error: "invalid_request",
      text: expect.stringMatching(/^Your apiKeyHelper script is failing\b/),
      requestId: refusals.at(-1)!.refusal!,
    },
  ]);
  const [reported] = observed.refused.apiErrors;
  expect(reported!.text, "REWORDED_TEXT_KEEPS_NO_RELAY_WORDS").not.toContain("Inference");
  expect(reported!.text, "REWORDED_TEXT_KEEPS_NO_IDENTITY").not.toContain("brain-refusal-");
  // The reworded text names no status; the turn's result frame carries the one the runtime reports.
  expect(observed.refused.failure, "REWORDED_REFUSAL_BOUND_BY_ITS_REQUEST_ID").toEqual({
    errorClass: "host_refused",
    message: UNCONFIRMED,
  });
}, 120_000);
