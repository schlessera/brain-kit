/**
 * The chat policy panel's rows (#5983): the host an input groups under is the
 * one the per-host accept derives, and an input's state on its row.
 */
import { expect, test } from "bun:test";
import type { SafetyRecord } from "@schlessera/brain-ui-sdk/protocol";
import { inputHost, inputState } from "../src/components/chat/chat-policy-groups.js";
import type { SafetyEvidence } from "../src/lib/safety-evidence.js";

type Occurrence = Extract<SafetyRecord, { kind: "occurrence" }>;
const input = (
  patch: Partial<Occurrence> = {},
  rest: Partial<Omit<SafetyEvidence, "occurrence">> = {},
): SafetyEvidence => ({
  occurrence: {
    kind: "occurrence",
    id: "occ",
    sequence: "1",
    observedAt: 0,
    turnId: "voyage",
    bindingId: "binding",
    occurrenceId: "occ",
    detailPruned: false,
    epochId: "epoch_1",
    source: "egress_connection",
    operationId: null,
    signalId: null,
    exposureId: null,
    exposure: "finalized",
    summary: "Sailing notice",
    detector: "proxy_input",
    provenance: null,
    ...patch,
  } as Occurrence,
  exposure: patch.exposure ?? "finalized",
  decision: null,
  ...rest,
});
const web = (host: string, port = 443) =>
  ({
    kind: "web_origin",
    origin: { scheme: "https", host, port },
    verifiedBy: "host_transport",
  }) as const;

test("an input groups under the canonical host of a provenance its proxy recorded, and nothing else", () => {
  expect(inputHost(input({ provenance: web("Harbor.Ithaca.Example.") })), "CASE_AND_ROOT_DOT").toBe(
    "harbor.ithaca.example",
  );
  expect(
    inputHost(
      input({
        provenance: {
          kind: "tunnel_authority",
          authority: { host: "2001:db8::1", port: 22 },
          verifiedBy: "host_proxy",
        },
      }),
    ),
    "A_BARE_IPV6_IS_BRACKETED",
  ).toBe("[2001:db8::1]");
  expect(inputHost(input()), "NO_PROVENANCE_NO_HOST").toBeNull();
  expect(
    inputHost(input({ detector: "tool_search_output", provenance: web("harbor.ithaca.example") })),
    "ONLY_THE_PROXY_DETECTOR",
  ).toBeNull();
  // An address the host would refuse as a canonical host groups nothing (#5983 review).
  for (const host of ["harbor_1.ithaca.example", "010.0.0.1", "-harbor.ithaca.example"])
    expect(inputHost(input({ provenance: web(host) })), `NOT_CANONICAL: ${host}`).toBeNull();
  for (const host of [
    "sparta.example@harbor.ithaca.example",
    "harbor.ithaca.example/x",
    "*.example",
    "",
  ])
    expect(inputHost(input({ provenance: web(host) })), `NOT_A_HOST: ${host}`).toBeNull();
});

test("an input is to review, arriving, blocked or cleared", () => {
  const open = new Set(["epoch_1"]);
  expect(inputState(input(), open)).toBe("review");
  expect(inputState(input({ exposure: "open" }), open)).toBe("arriving");
  expect(inputState(input({ exposure: "open" }), new Set()), "AN_ENDED_EPOCH_NEVER_DELIVERS").toBe(
    "blocked",
  );
  expect(inputState(input({ exposure: "interrupted_unknown" }), open)).toBe("blocked");
  expect(inputState(input({}, { exposure: "not_delivered" }), open)).toBe("cleared");
  expect(
    inputState(
      input({}, { decision: { kind: "safe_decision" } as SafetyEvidence["decision"] }),
      open,
    ),
  ).toBe("cleared");
});
