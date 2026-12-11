/**
 * #5612 item 63: a relay refusal's answer names that refusal, and the installed native runtime repeats the name in the
 * failure it reports, so a live turn binds its failure to the refusal of its own request. A provider error forwarded
 * earlier in the turn leaves order no way to bind it (#5612 F1 review): only the name does. Offline: the runtime runs
 * with only loopback, against a real relay and a loopback provider.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  WORKER_EGRESS_DIR,
  type InferenceRelayEvent,
} from "@schlessera/brain-host-runtime/internal";

const root = resolve(import.meta.dir, "../../..");
/**
 * Host-managed Claude settings (an `apiKeyHelper` some hosts install) change how the runtime words an auth-class
 * refusal. The probe reads the runtime's own wording, so a host's managed settings directory is masked when it has one.
 */
const MANAGED_SETTINGS = "/etc/claude-code";

async function probe() {
  const scratch = mkdtempSync(join(tmpdir(), "relay-refusal-identity-"));
  try {
    mkdirSync(join(scratch, "egress"));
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
        ...(existsSync(MANAGED_SETTINGS) ? ["--tmpfs", MANAGED_SETTINGS] : []),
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
    return JSON.parse(readFileSync(join(scratch, "result.json"), "utf8")) as {
      events: InferenceRelayEvent[];
      refused: { apiErrors: { error: string; text: string }[]; failure: unknown };
      resumed: {
        result?: { subtype?: string; is_error?: boolean };
        apiErrors: unknown[];
      };
      sent: { refused: string[]; resumed: string[] };
    };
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
