// One polite region says what a chat's turns did on the network (#6570): a
// burst is one announcement, and only what arrives while the chat is open is said.
import { registerDom, unregisterDom } from "./dom.js";

import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import type { ServerToolResolution } from "@schlessera/brain-ui-sdk/protocol";
import { NetworkTurnAnnouncer } from "../../src/components/chat/network-turn-announcer.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";

beforeAll(registerDom);
afterAll(unregisterDom);

let root: BrainUiRoot;
let ids = 0;
beforeEach(() => {
  vi.useFakeTimers();
  root = createBrainUiRoot({ storage: null });
});
afterEach(() => {
  cleanup();
  root.dispose();
  vi.useRealTimers();
});

const chat = () => root.stores.chat.getState();
const connect = (count: number, over: Partial<ServerToolResolution> = {}) =>
  act(() => {
    for (let i = 0; i < count; i++)
      chat().applyToolResolution({
        type: "tool_resolution",
        toolUseId: `connection-${++ids}`,
        sessionId: "ithaca",
        turnId: "turn-1",
        outcome: "granted",
        grantedByGrant: true,
        networkScope: "session",
        host: "ithaca.example",
        ...over,
      });
  });
const deny = (host: string, key: string | null = "ithaca") =>
  act(() => {
    const toolUseId = `card-${++ids}`;
    chat().requestToolApproval(
      key,
      toolUseId,
      "Network",
      { host, port: 443 },
      `Allow ${host}?`,
      "command",
      false,
      "turn-1",
      undefined,
      { origin: `https://${host}:443`, revision: "rev-1" },
    );
    chat().applyToolResolution({
      type: "tool_resolution",
      toolUseId,
      ...(key ? { sessionId: key } : {}),
      turnId: "turn-1",
      outcome: "denied",
    });
  });
const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

/** Mounts the region over the chat in view and returns every text it was given. */
function listen() {
  const said: string[] = [];
  const view = render(
    <BrainUiProvider root={root}>
      <NetworkTurnAnnouncer />
    </BrainUiProvider>,
  );
  const region = view.container.querySelector("[data-network-announcement]")!;
  expect(region.getAttribute("aria-live")).toBe("polite");
  const take = (records: MutationRecord[]) => {
    for (const record of records)
      for (const node of record.addedNodes) said.push(node.textContent ?? "");
  };
  const observer = new MutationObserver(take);
  observer.observe(region, { childList: true, subtree: true, characterData: true });
  return {
    said() {
      take(observer.takeRecords());
      return said;
    },
  };
}
const USED = "Network used in this turn, allowed by your grant.";

test("fifty connections are one announcement, one second after the first, and later ones are silent", () => {
  act(() => chat().setActiveSession("ithaca"));
  const heard = listen();
  connect(1);
  pass(900);
  connect(49);
  expect(heard.said()).toEqual([]);
  pass(100);
  expect(heard.said()).toEqual([USED]);
  connect(50);
  pass(5_000);
  expect(heard.said()).toEqual([USED]);
});

test("a refusal shares the window it falls in, and the same words can be said again", () => {
  act(() => chat().setActiveSession("ithaca"));
  const heard = listen();
  connect(3);
  deny("troy.example");
  pass(1_000);
  deny("troy.example");
  pass(1_000);
  deny("troy.example");
  pass(1_000);
  const denied = "1 network request denied: troy.example.";
  expect(heard.said()).toEqual([`${USED} ${denied}`, denied, denied]);
});

test("stored counts, a chat switch and opening a line say nothing", () => {
  act(() => {
    chat().setActiveSession("ithaca");
    chat().setActiveSession("pylos");
  });
  connect(2);
  const heard = listen();
  act(() => chat().setActiveSession("ithaca"));
  pass(5_000);
  act(() => {
    chat().setNetworkTurns("ithaca", [
      { turnId: "turn-0", sites: [], unreported: { session: 40 }, exceptions: [] },
    ]);
    chat().setNetworkTurnOpen("ithaca", "turn-1", true);
  });
  pass(5_000);
  // Unsaid news of the chat that was left stays with it.
  connect(1, { turnId: "turn-2" });
  act(() => chat().setActiveSession("pylos"));
  pass(5_000);
  act(() => chat().setActiveSession("ithaca"));
  pass(5_000);
  expect(heard.said()).toEqual([]);
});

test("a new chat's news is said once when the host names its session meanwhile", () => {
  act(() => chat().startAssistantMessage(null, "turn-1"));
  const heard = listen();
  deny("troy.example", null);
  pass(500);
  act(() => chat().bindDraftSession("ithaca"));
  expect(chat().activeSessionId).toBe("ithaca");
  pass(500);
  pass(5_000);
  expect(heard.said()).toEqual(["1 network request denied: troy.example."]);
});
