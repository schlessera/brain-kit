/**
 * The chat policy panel's rows (#5983): the host an input groups under is the
 * one the per-host accept derives, and an input's state on its row.
 */
import { expect, test } from "bun:test";
import type { SafetyRecord } from "@schlessera/brain-ui-sdk/protocol";
import {
  groupKey,
  groupMeta,
  inputHost,
  inputState,
  policyGroups,
  timeOfDay,
  timeRange,
} from "../src/components/chat/chat-policy-groups.js";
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

test("an input with no host groups by its source, detector and turn, and nothing else (#6025)", () => {
  const base = input({ source: "google_result", detector: "explicit_untrusted_input" });
  expect(groupKey(base)).toBe("inputs:google_result:explicit_untrusted_input:voyage");
  expect(groupKey(input({ source: "google_result", detector: null })), "NO_DETECTOR").toBe(
    "inputs:google_result::voyage",
  );
  const other = (patch: Partial<Occurrence>) =>
    groupKey(input({ source: "google_result", detector: "explicit_untrusted_input", ...patch }));
  expect(other({ turnId: "aeolus" }), "ANOTHER_TURN").not.toBe(groupKey(base));
  expect(other({ source: "workspace_read" }), "ANOTHER_SOURCE").not.toBe(groupKey(base));
  expect(other({ detector: "tool_file_input" }), "ANOTHER_DETECTOR").not.toBe(groupKey(base));
  expect(other({ id: "occ_2", observedAt: 9 }), "ANOTHER_INPUT_SAME_GROUP").toBe(groupKey(base));
  expect(groupKey(input({ provenance: web("harbor.ithaca.example") })), "A_HOST_IS_ITS_KEY").toBe(
    "host:harbor.ithaca.example",
  );
});

test("a row of inputs says how many, its turn and the times it spans", () => {
  const at = Date.UTC(2026, 6, 12, 8, 40);
  const [group] = policyGroups(
    [0, 1, 2].map((i) =>
      input({ id: `g_${i}`, source: "google_result", observedAt: at + i * 30_000 }),
    ),
    new Set(["epoch_1"]),
  );
  expect(group!.inputs.length).toBe(3);
  expect(groupMeta(group!, 4)).toBe(`3 inputs · turn 4 · ${timeRange(at, at + 60_000)}`);
  expect(groupMeta(group!), "NO_TURN_IN_THE_TRANSCRIPT").toBe(
    `3 inputs · ${timeRange(at, at + 60_000)}`,
  );
  expect(timeRange(at, at + 20_000), "ONE_MINUTE_IS_ONE_TIME").toBe(timeOfDay(at));
  const range = timeRange(at, at + 60_000);
  expect(range.split("–")).toHaveLength(2);
  expect(range.endsWith(timeOfDay(at + 60_000)), "ENDS_AT_THE_LAST").toBe(true);
});
