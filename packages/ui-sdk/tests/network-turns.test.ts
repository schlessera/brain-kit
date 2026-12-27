import { describe, expect, test } from "bun:test";
import {
  addNetworkTurnTally,
  countNetworkTurnEntry,
  type NetworkTurnEntry,
} from "@schlessera/brain-ui-sdk/internal";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import { NETWORK_TURN_MAX_HOSTS, type NetworkTurnTally } from "@schlessera/brain-ui-sdk/protocol";

const empty: NetworkTurnTally = { turnId: "turn-ithaca", sites: [], exceptions: [] };
const count = (entries: NetworkTurnEntry[], from = empty) =>
  entries.reduce((tally, entry) => countNetworkTurnEntry(tally, entry), from);

describe("countNetworkTurnEntry", () => {
  test("counts every connection per host and per grant, in order of first contact", () => {
    const tally = count([
      ...Array.from(
        { length: 150 },
        () => ({ allowedBy: "session", host: "pylos.example" }) as const,
      ),
      { allowedBy: "origin", host: "ithaca.example" },
      { allowedBy: "once", host: "ithaca.example" },
      { allowedBy: "session", host: "pylos.example" },
    ]);
    expect(tally).toEqual({
      turnId: "turn-ithaca",
      sites: [
        { host: "pylos.example", session: 151 },
        { host: "ithaca.example", origin: 1, once: 1 },
      ],
      exceptions: [],
    });
  });

  test("a request without a host is counted apart, never as a site", () => {
    const tally = count([{ allowedBy: "session" }, { allowedBy: "session", host: "" }]);
    expect(tally).toEqual({ ...empty, unreported: { session: 2 } });
  });

  test("groups exceptions by outcome and host", () => {
    const tally = count([
      { outcome: "denied", host: "troy.example" },
      { outcome: "withdrawn", host: "troy.example" },
      { outcome: "denied", host: "troy.example" },
      { outcome: "expired" },
    ]);
    expect(tally.exceptions).toEqual([
      { outcome: "denied", host: "troy.example", count: 2 },
      { outcome: "withdrawn", host: "troy.example", count: 1 },
      { outcome: "expired", count: 1 },
    ]);
  });

  test("taking an entry back undoes exactly that entry", () => {
    const before = count([
      { allowedBy: "session", host: "ithaca.example" },
      { allowedBy: "once" },
      { outcome: "denied", host: "troy.example" },
    ]);
    for (const entry of [
      { allowedBy: "once", host: "ithaca.example" },
      { allowedBy: "once", host: "pylos.example" },
      { allowedBy: "once" },
      { outcome: "denied", host: "troy.example" },
      { outcome: "unknown" },
    ] satisfies NetworkTurnEntry[])
      expect(countNetworkTurnEntry(countNetworkTurnEntry(before, entry), entry, -1)).toEqual(
        before,
      );
    expect(
      countNetworkTurnEntry(count([{ allowedBy: "once" }]), { allowedBy: "once" }, -1),
    ).toEqual(empty);
  });

  test("names a bounded number of hosts, still counts the rest, and fits the frame schema", () => {
    const hosts = Array.from({ length: NETWORK_TURN_MAX_HOSTS + 3 }, (_, i) => `isle-${i}.example`);
    const tally = count(
      hosts.flatMap((host): NetworkTurnEntry[] => [
        { allowedBy: "session", host },
        { outcome: "denied", host },
        { outcome: "expired", host },
      ]),
    );
    expect(tally.sites).toHaveLength(NETWORK_TURN_MAX_HOSTS);
    expect(tally.unreported).toEqual({ session: 3 });
    const total = tally.exceptions.reduce((sum, entry) => sum + entry.count, 0);
    expect(total).toBe(2 * hosts.length);
    const frame = { type: "network_turns", sessionId: "ithaca", turns: [tally] };
    expect(parseServerMessage(JSON.stringify(frame)).ok).toBe(true);
    // An overflowed host is taken back from where it was counted.
    expect(
      countNetworkTurnEntry(tally, { allowedBy: "session", host: hosts.at(-1)! }, -1).unreported,
    ).toEqual({ session: 2 });
  });

  test("two counts of one turn add up to one, in the order the first saw", () => {
    const first: NetworkTurnEntry[] = [
      { allowedBy: "session", host: "pylos.example" },
      { allowedBy: "once" },
      { outcome: "denied", host: "troy.example" },
    ];
    const later: NetworkTurnEntry[] = [
      { outcome: "expired" },
      { outcome: "denied", host: "troy.example" },
      { outcome: "denied", host: "troy.example" },
      { allowedBy: "rule", host: "ithaca.example" },
      { allowedBy: "origin", host: "pylos.example" },
      { allowedBy: "origin", host: "pylos.example" },
      { allowedBy: "once" },
    ];
    expect(addNetworkTurnTally(count(first), count(later))).toEqual(
      count([
        ...first,
        ...later.filter((entry) => entry.host === "pylos.example"),
        ...later.filter((entry) => entry.host !== "pylos.example" && "allowedBy" in entry),
        ...later.filter((entry) => "outcome" in entry),
      ]),
    );
  });

  test("the entry for counts the host cannot read names no turn, and is a valid frame", () => {
    const unread = { turnId: "", sites: [], exceptions: [], incomplete: true };
    const frame = { type: "network_turns", sessionId: "ithaca", turns: [unread] };
    expect(parseServerMessage(JSON.stringify(frame))).toMatchObject({ ok: true });
  });
});
