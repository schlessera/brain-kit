import { afterEach, expect, test } from "bun:test";
import type { ClientMessage, ConversationProfile } from "@schlessera/brain-ui-sdk/protocol";
import { createBrainUiRoot } from "../src/root.js";
import { createConversationClient } from "../src/voice/conversation-client.js";

// A server that starts no voice conversation now (#3137) refuses the start with
// the code every other refused message gets, so only its request id tells them apart.

const REASON = "The server was not told to trust this repository, so its code does not run.";
const PROFILE: ConversationProfile = {
  providerId: "gpt-live",
  capabilities: {
    nonblockingWork: "supported",
    manualEndpoint: "supported",
    finalTranscript: "unproven",
    remoteOutputCancelAck: "unproven",
    exactPermissionSpeech: "unproven",
    echoIsolatedInput: "unproven",
    outputWordAlignment: "unproven",
  },
  disclosure: { voiceService: "Odysseus voice fixture", destinations: ["Audio: fixture API."] },
};
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function setup() {
  const root = createBrainUiRoot({ storage: null });
  cleanups.push(() => root.dispose());
  root.stores.connection.getState().setWsStatus("connected");
  const sent: ClientMessage[] = [];
  const client = createConversationClient(
    root,
    (message) => {
      sent.push(message);
      return true;
    },
    () => false,
  );
  cleanups.push(() => client.dispose());
  client.frame({
    type: "server_hello",
    protocolRev: 5,
    principalKey: "odysseus",
    capabilities: { liveConversation: true, conversationPause: true },
    conversationProfile: PROFILE,
  });
  client.enter();
  client.start();
  const starts = () => sent.filter((message) => message.type === "conversation_start");
  const refused = (requestId?: string, more = {}) => ({
    type: "error" as const,
    code: "CAPABILITY_UNAVAILABLE",
    message: REASON,
    ...(requestId ? { requestId } : {}),
    ...more,
  });
  return { client, starts, refused };
}

test("a refused start ends with the reason, and Start is possible again", () => {
  const { client, starts, refused } = setup();
  expect(starts()).toHaveLength(1);
  client.start();
  expect(starts(), "one opening at a time").toHaveLength(1);
  expect(client.frame(refused(starts()[0]!.requestId)), "ANSWER_IS_TAKEN").toBeNull();
  expect(client.state.getState()).toMatchObject({ active: true, notice: REASON, profile: null });
  client.start();
  expect(starts(), "START_AGAIN").toHaveLength(2);
  expect(starts()[1]!.requestId).not.toBe(starts()[0]!.requestId);
});

test.each([
  ["another request's", "sails-1", {}],
  ["one that names no request", undefined, {}],
  ["a turn's", "own", { turnId: "crew-turn" }],
] as const)("%s refusal is left to its owner and ends no start", (_whose, id, more) => {
  const { client, starts, refused } = setup();
  const frame = refused(id === "own" ? starts()[0]!.requestId : id, more);
  expect(client.frame(frame), "NOT_THE_OPENINGS").toBe(frame);
  expect(client.state.getState().notice).toBe("");
  client.start();
  expect(starts(), "the opening still waits").toHaveLength(1);
});

test("the refusal of a start that was left ends nothing of the next one", () => {
  const { client, starts, refused } = setup();
  const [first] = starts();
  client.leave();
  client.enter();
  client.start();
  expect(client.frame(refused(first!.requestId))).toBeNull();
  expect(client.state.getState().notice, "THE_NEXT_START_GOES_ON").toBe("");
});
