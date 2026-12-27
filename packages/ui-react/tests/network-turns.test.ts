import { describe, expect, test } from "bun:test";
import type { NetworkTurnTally, ServerToolResolution } from "@schlessera/brain-ui-sdk/protocol";
import {
  mergeTallies,
  networkNews,
  networkTurnRows,
  outcomesFull,
  shownTally,
  sitesFull,
  unplacedNetworkTurns,
} from "../src/lib/network-turns.js";
import type { TranscriptEntry } from "../src/lib/transcript-timeline.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";

const SESSION = "ithaca";

function withChat(run: (root: BrainUiRoot) => void, session: string | null = SESSION): void {
  const root = createBrainUiRoot({ storage: null });
  try {
    if (session) root.stores.chat.getState().setActiveSession(session);
    run(root);
  } finally {
    root.dispose();
  }
}

let ids = 0;
const settled = (over: Partial<ServerToolResolution>): ServerToolResolution => ({
  type: "tool_resolution",
  toolUseId: `connection-${++ids}`,
  sessionId: SESSION,
  turnId: "turn-1",
  outcome: "granted",
  ...over,
});
const granted = (over: Partial<ServerToolResolution> = {}) =>
  settled({ grantedByGrant: true, networkScope: "session", host: "ithaca.example", ...over });

function ask(root: BrainUiRoot, toolUseId: string, host: string, key: string | null = SESSION) {
  root.stores.chat
    .getState()
    .requestToolApproval(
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
}
const turnsOf = (root: BrainUiRoot) => {
  const s = root.stores.chat.getState();
  return (s.activeSessionId ? s.buffers[s.activeSessionId]! : s.draft!).networkTurns;
};

const tally = (over: Partial<NetworkTurnTally> = {}): NetworkTurnTally => ({
  turnId: "turn-1",
  sites: [],
  exceptions: [],
  ...over,
});

describe("counting a chat's network use as it happens (#6570)", () => {
  test("150 grant connections count 150, and are not kept one by one", () => {
    withChat((root) => {
      const { applyToolResolution } = root.stores.chat.getState();
      applyToolResolution(granted({ turnId: "turn-0" }));
      for (let i = 0; i < 150; i++) applyToolResolution(granted());
      expect(turnsOf(root)?.live).toEqual({
        "turn-0": tally({ turnId: "turn-0", sites: [{ host: "ithaca.example", session: 1 }] }),
        "turn-1": tally({ sites: [{ host: "ithaca.example", session: 150 }] }),
      });
      expect(root.stores.chat.getState().buffers[SESSION]!.networkReceipts).toBeUndefined();
    });
  });

  test("a host that names no site gets none, whatever its reason says", () => {
    withChat((root) => {
      const { applyToolResolution } = root.stores.chat.getState();
      applyToolResolution(granted({ host: undefined, reason: "Allowed · troy.example" }));
      applyToolResolution(granted({ host: undefined, networkScope: undefined }));
      expect(turnsOf(root)?.live["turn-1"]).toEqual(
        tally({ unreported: { session: 1, unscoped: 1 } }),
      );
    });
  });

  test("a card counts once, by the last word on it, with denied apart from withdrawn", () => {
    withChat((root) => {
      const { applyToolResolution } = root.stores.chat.getState();
      ask(root, "card-1", "troy.example");
      ask(root, "card-2", "troy.example");
      ask(root, "card-3", "pylos.example");
      applyToolResolution(settled({ toolUseId: "card-1", outcome: "denied" }));
      applyToolResolution(settled({ toolUseId: "card-2", outcome: "expired" }));
      expect(turnsOf(root)?.live["turn-1"]?.exceptions).toEqual([
        { outcome: "denied", host: "troy.example", count: 1 },
        { outcome: "expired", host: "troy.example", count: 1 },
      ]);
      // The expiry was provisional: the request itself had stopped waiting.
      applyToolResolution(
        settled({ toolUseId: "card-2", outcome: "expired", expiryCause: "operation_cancelled" }),
      );
      applyToolResolution(settled({ toolUseId: "card-3", networkScope: "once" }));
      expect(turnsOf(root)?.live["turn-1"]).toEqual(
        tally({
          sites: [{ host: "pylos.example", once: 1 }],
          exceptions: [
            { outcome: "denied", host: "troy.example", count: 1 },
            { outcome: "withdrawn", host: "troy.example", count: 1 },
          ],
        }),
      );
      expect(
        root.stores.chat.getState().buffers[SESSION]!.networkReceipts?.map((r) => r.state),
      ).toEqual(["denied", "withdrawn", "granted"]);
    });
  });

  test("the same word on a card again, or a new one, leaves its site where it was", () => {
    withChat((root) => {
      const { applyToolResolution } = root.stores.chat.getState();
      ask(root, "card-1", "pylos.example");
      ask(root, "card-2", "troy.example");
      ask(root, "card-3", "sparta.example");
      const first = settled({ toolUseId: "card-1", networkScope: "once" });
      applyToolResolution(first);
      applyToolResolution(granted());
      const denied = settled({ toolUseId: "card-2", outcome: "denied" });
      applyToolResolution(denied);
      applyToolResolution(settled({ toolUseId: "card-3", outcome: "denied" }));
      const before = turnsOf(root)?.live["turn-1"];
      expect(before?.sites.map((site) => site.host)).toEqual(["pylos.example", "ithaca.example"]);
      applyToolResolution({ ...first });
      applyToolResolution({ ...denied });
      expect(turnsOf(root)?.live["turn-1"]).toEqual(before!);
      applyToolResolution({ ...first, networkScope: "origin" });
      expect(turnsOf(root)?.live["turn-1"]?.sites).toEqual([
        { host: "pylos.example", origin: 1 },
        { host: "ithaca.example", session: 1 },
      ]);
    });
  });

  test("a new chat keeps its counts and its open line when the host names its session", () => {
    withChat((root) => {
      const chat = root.stores.chat.getState();
      ask(root, "card-1", "troy.example", null);
      chat.applyToolResolution(
        settled({ toolUseId: "card-1", outcome: "denied", sessionId: undefined }),
      );
      chat.setNetworkTurnOpen(null, "turn-1", true);
      const draft = turnsOf(root);
      expect(draft?.open).toEqual({ "turn-1": true });
      chat.bindDraftSession(SESSION);
      expect(root.stores.chat.getState().activeSessionId).toBe(SESSION);
      expect(turnsOf(root)).toBe(draft);
    }, null);
  });

  test("the host's tally replaces an earlier one of that turn and leaves the others", () => {
    withChat((root) => {
      const { setNetworkTurns } = root.stores.chat.getState();
      const other = tally({ turnId: "turn-2", unreported: { origin: 2 } });
      setNetworkTurns(SESSION, [tally({ sites: [{ host: "a.example", session: 1 }] }), other]);
      const now = tally({ sites: [{ host: "a.example", session: 7 }] });
      setNetworkTurns(SESSION, [now]);
      expect(turnsOf(root)?.host).toEqual({ "turn-1": now, "turn-2": other });
    });
  });

  test("a replay takes back that the host could read no counts, and keeps the ones it sent", () => {
    withChat((root) => {
      const { setMessages, setNetworkTurns } = root.stores.chat.getState();
      const unread = tally({ turnId: "", incomplete: true });
      const known = tally({ unreported: { origin: 2 } });
      setNetworkTurns(SESSION, [unread, known]);
      setMessages(SESSION, []);
      expect(turnsOf(root)?.host).toEqual({ "turn-1": known });
      setNetworkTurns(SESSION, [unread]);
      expect(turnsOf(root)?.host, "unless it says so again").toEqual({
        "turn-1": known,
        "": unread,
      });
    });
  });
});

describe("what a line shows", () => {
  const live = tally({
    sites: [{ host: "ithaca.example", session: 3 }],
    exceptions: [
      { outcome: "denied", host: "troy.example", count: 1 },
      { outcome: "unknown", host: "sparta.example", count: 1 },
    ],
  });

  test("the host's counts win; only the outcomes it cannot know are added", () => {
    const host = tally({
      sites: [{ host: "ithaca.example", session: 9 }],
      exceptions: [{ outcome: "denied", host: "troy.example", count: 1 }],
    });
    expect(shownTally(host, live)).toEqual({
      ...host,
      exceptions: [...host.exceptions, { outcome: "unknown", host: "sparta.example", count: 1 }],
    });
    expect(shownTally(host, undefined)).toBe(host);
    expect(shownTally(undefined, live)).toBe(live);
    expect(shownTally(tally(), tally())).toBeUndefined();
  });

  test("a list at its limit is not taken for all the sites there were", () => {
    const hosts = Array.from({ length: 200 }, (_, i) => `isle-${i}.example`);
    const sites = hosts.map((host) => ({ host, session: 1 }));
    const exceptions = hosts.map((host) => ({ outcome: "denied" as const, host, count: 1 }));
    expect([sitesFull(tally({ sites })), sitesFull(tally({ exceptions }))]).toEqual([true, false]);
    expect([outcomesFull(tally({ exceptions })), outcomesFull(tally({ sites }))]).toEqual([
      true,
      false,
    ]);
    const unnamed = [...exceptions.slice(1), { outcome: "denied" as const, count: 9 }];
    expect(outcomesFull(tally({ exceptions: unnamed })), "only named sites fill it").toBe(false);
  });

  test("an empty tally the host marks incomplete still shows", () => {
    const host = tally({ incomplete: true });
    expect(shownTally(host, undefined)).toBe(host);
  });

  test("merging turns adds up sites, outcomes and unnamed connections", () => {
    expect(
      mergeTallies([
        live,
        tally({
          turnId: "turn-2",
          sites: [
            { host: "pylos.example", once: 1 },
            { host: "ithaca.example", session: 1, origin: 2 },
          ],
          unreported: { session: 4 },
          exceptions: [{ outcome: "denied", host: "troy.example", count: 2 }],
          incomplete: true,
        }),
      ]),
    ).toEqual({
      turnId: "",
      sites: [
        { host: "ithaca.example", session: 4, origin: 2 },
        { host: "pylos.example", once: 1 },
      ],
      unreported: { session: 4 },
      exceptions: [
        { outcome: "denied", host: "troy.example", count: 3 },
        { outcome: "unknown", host: "sparta.example", count: 1 },
      ],
      incomplete: true,
    });
  });
});

describe("where a line goes", () => {
  const entry = (
    key: string,
    message: { role: "user" | "assistant"; turnId?: string; streamTurnId?: string },
    section: "whole" | "tool-start" | "progress" | "answer" = "whole",
  ) =>
    ({
      key,
      sessionId: SESSION,
      kind: "message",
      index: 0,
      section,
      message,
    }) as unknown as TranscriptEntry;

  const rows = networkTurnRows([
    entry("ask", { role: "user", turnId: "turn-1" }),
    entry("started", { role: "assistant", turnId: "turn-1" }, "tool-start"),
    entry("working", { role: "assistant", turnId: "turn-1" }, "progress"),
    entry("answer", { role: "assistant", turnId: "turn-1" }, "answer"),
    entry("live", { role: "assistant", streamTurnId: "turn-2" }),
    entry("nameless", { role: "assistant" }),
  ]);

  test("each turn's first answer row carries it", () => {
    expect([...rows]).toEqual([
      ["turn-1", "working"],
      ["turn-2", "live"],
    ]);
  });

  test("a turn replayed as one message per tool step has its line on the first of them", () => {
    const replayed = networkTurnRows([
      entry("ask", { role: "user" }),
      entry("step-1", { role: "assistant" }),
      entry("step-2", { role: "assistant" }),
      entry("answer-1", { role: "assistant", turnId: "turn-1" }),
      entry("ask again", { role: "user" }),
      entry("cut off", { role: "assistant" }),
      entry("ask once more", { role: "user" }),
      entry("answer-3", { role: "assistant", turnId: "turn-3" }),
      entry("step-4", { role: "assistant" }),
      entry("answer-4", { role: "assistant", turnId: "turn-4" }),
    ]);
    expect([...replayed]).toEqual([
      ["turn-1", "step-1"],
      ["turn-3", "answer-3"],
      ["turn-4", "step-4"],
    ]);
  });

  test("turns without a row share a line, once nothing can still bring their row", () => {
    const used = (turnId: string) => tally({ turnId, unreported: { session: 1 } });
    const turns = {
      host: { "turn-1": used("turn-1"), "turn-9": used("turn-9") },
      live: { "": used(""), "turn-8": tally({ turnId: "turn-8" }) },
      open: {},
    };
    expect(unplacedNetworkTurns(turns, rows, false)).toEqual(["turn-9", ""]);
    expect(unplacedNetworkTurns(turns, rows, true)).toEqual([""]);
    expect(unplacedNetworkTurns(undefined, rows, false)).toEqual([]);
  });
});

describe("what a screen reader is told", () => {
  const before = { "turn-1": tally({ sites: [{ host: "ithaca.example", session: 1 }] }) };

  test("a grant's first use in a turn, and never its later ones", () => {
    expect(networkNews(undefined, before)).toBe(
      "Network used in this turn, allowed by your grant.",
    );
    const more = { "turn-1": tally({ sites: [{ host: "ithaca.example", session: 90 }] }) };
    expect(networkNews(before, more)).toBeNull();
    expect(networkNews(before, { ...before, "turn-2": tally({ unreported: { origin: 1 } }) })).toBe(
      "Network used in this turn, allowed by your grant.",
    );
  });

  test("an answer on a card is the reader's own, so allowing one is not news", () => {
    expect(
      networkNews(undefined, { "turn-1": tally({ sites: [{ host: "ithaca.example", once: 1 }] }) }),
    ).toBeNull();
  });

  test("every other outcome, with the sites the host named", () => {
    const denied = (host: string, count = 1) => ({ outcome: "denied" as const, host, count });
    expect(networkNews(before, { "turn-1": tally({ exceptions: [denied("troy.example")] }) })).toBe(
      "1 network request denied: troy.example.",
    );
    expect(
      networkNews(
        { "turn-1": tally({ exceptions: [denied("troy.example", 2)] }) },
        {
          "turn-1": tally({
            exceptions: [
              denied("troy.example", 3),
              ...["a.example", "b.example", "c.example"].map((host) => denied(host)),
              { outcome: "expired", count: 2 },
            ],
          }),
        },
      ),
    ).toBe(
      "4 network requests denied: troy.example, a.example, b.example and 1 more. 2 network requests expired.",
    );
  });
});
