/**
 * #5690: a model request refused because its turn already ended (the host
 * stopped it, or the owner cancelled it) is recorded and answered as that
 * stop, never as a change of safety. A real loss of authority, or a policy
 * change, during a live turn still records `safety_changed`.
 */
import { expect, test } from "bun:test";
import { request } from "node:http";
import type { AdmissionSafetySnapshot } from "@schlessera/brain-ui-sdk/server";
import { startEgressProxy, type EgressRecord } from "../src/server/egress-proxy";
import { startInferenceRelay, type InferenceRelayEvent } from "../src/server/inference-relay";

interface Turn {
  readonly controller: AbortController;
  cancelled: boolean;
  principalAuthorized: boolean;
  policyHash: string | null;
}

/**
 * The turn's authority as the host computes it (`current: !signal.aborted &&
 * principalIsAuthorized()`, where `principalIsAuthorized` requires
 * `!turn.cancelled`), with an epoch that moves whenever that value flips.
 */
function hostSafety(turn: Turn) {
  let epoch = 0,
    previous: boolean | undefined;
  return {
    read(): AdmissionSafetySnapshot {
      const current =
        !turn.controller.signal.aborted && !turn.cancelled && turn.principalAuthorized;
      if (previous !== undefined && current !== previous) epoch++;
      previous = current;
      return {
        evidenceRevision: "1",
        trustRevision: "1",
        authorityEpoch: String(epoch),
        scope: "ithaca",
        policyHash: turn.policyHash,
        restricted: false,
        recordingAvailable: true,
        authorityCurrent: current,
      };
    },
    subscribe: () => () => {},
  };
}

async function relayRequest(
  setup: (turn: Turn) => void,
  options: { duringAdmission?: (turn: Turn) => void } = {},
) {
  const turn: Turn = {
    controller: new AbortController(),
    cancelled: false,
    principalAuthorized: true,
    policyHash: "odysseus-policy-1",
  };
  const records: EgressRecord[] = [];
  const inference: InferenceRelayEvent[] = [];
  let hits = 0;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      hits++;
      return Response.json({ id: "msg_ithaca", content: [] });
    },
  });
  const proxy = await startEgressProxy({
    mode: "record",
    allow: [],
    deny: [],
    maxBytes: 65536,
    outwardHosts: [],
    signal: turn.controller.signal,
    turnEnded: () => turn.cancelled,
    observe: (record) => records.push(record),
    admissionSafety: hostSafety(turn),
    admitted: async () => options.duringAdmission?.(turn),
  });
  const relay = startInferenceRelay({
    upstream: upstream.url.origin,
    routes: ["/v1/messages"],
    credentials: { "x-api-key": "odysseus-host-key" },
    egress: proxy,
    observe: (event) => inference.push(event),
  });
  try {
    setup(turn);
    const body = JSON.stringify({ model: "odysseus-model", messages: [] });
    const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const outgoing = request(
        {
          socketPath: relay.socketPath,
          method: "POST",
          path: "/v1/messages",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
          },
        },
        (res) => {
          let data = "";
          res.on("data", (chunk) => {
            data += chunk;
          });
          res.once("end", () => resolve({ status: res.statusCode!, body: data }));
          res.once("error", reject);
        },
      );
      outgoing.once("error", reject);
      outgoing.end(body);
    });
    await proxy.settled();
    return { answer, records, inference, hits };
  } finally {
    await relay.stop();
    proxy.stop();
    await upstream.stop(true);
  }
}

for (const [name, stop] of [
  ["the host aborted the turn's signal", (turn: Turn) => turn.controller.abort()],
  ["the owner cancelled the turn", (turn: Turn) => void (turn.cancelled = true)],
] as const)
  test(`a model request after ${name} is refused as the stop, not as a safety change`, async () => {
    const { answer, records, inference, hits } = await relayRequest(stop);
    const record = records.find((entry) => entry.inference);
    expect(record?.reason, "STOPPED_TURN_RECORDS_TURN_CANCELLED").toBe("turn_cancelled");
    expect(record?.outcome).toBe("cancelled");
    expect(record?.dispatched).toBe(false);
    expect(inference.at(-1)?.denialReason, "RELAY_EVENT_NAMES_THE_STOP").toBe("turn_cancelled");
    expect(answer.status, "STOPPED_TURN_ANSWERS_499").toBe(499);
    expect(answer.body).toContain("Inference request cancelled");
    expect(answer.body).not.toContain("Inference network admission refused");
    expect(hits).toBe(0);
  });

for (const [name, change] of [
  ["the principal is revoked", (turn: Turn) => void (turn.principalAuthorized = false)],
  ["the policy changes", (turn: Turn) => void (turn.policyHash = "odysseus-policy-2")],
] as const)
  test(`a model request whose live turn's safety changes when ${name} still records safety_changed`, async () => {
    const { answer, records, inference, hits } = await relayRequest(() => {}, {
      duringAdmission: change,
    });
    const record = records.find((entry) => entry.inference);
    expect(record?.reason, "LIVE_SAFETY_CHANGE_KEEPS_ITS_REASON").toBe("safety_changed");
    expect(record?.outcome).toBe("denied");
    expect(inference.at(-1)?.denialReason).toBe("safety_changed");
    expect(answer.status).toBe(403);
    expect(answer.body).toContain("Inference network admission refused");
    expect(hits).toBe(0);
  });
