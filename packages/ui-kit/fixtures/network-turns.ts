import type { NetworkTurnOutcome, NetworkTurnSiteRow } from "../src/decisions/NetworkTurnSummary.js";

/** Odysseus asks which harbours can take the fleet; the turn reads what each one publishes (#6570). */
export const harbours: NetworkTurnSiteRow[] = [
  { host: "ithaca.example", session: 12 },
  { host: "pylos.example", session: 8 },
  { host: "sparta.example", origin: 5, once: 1 },
  { host: "ogygia.example", session: 4 },
  { host: "aeaea.example", session: 3 },
  { host: "phaeacia.example", session: 1 },
];

/** Fifty connections to the same six sites. */
export const busyHarbours: NetworkTurnSiteRow[] = [
  { host: "ithaca.example", session: 18 },
  { host: "pylos.example", session: 12 },
  { host: "sparta.example", origin: 9, once: 1 },
  { host: "ogygia.example", session: 5 },
  { host: "aeaea.example", session: 4 },
  { host: "phaeacia.example", session: 1 },
];

export const deniedTroy: NetworkTurnOutcome = { outcome: "denied", host: "troy.example", count: 1 };

export const everyOutcome: NetworkTurnOutcome[] = [
  deniedTroy,
  { outcome: "expired", host: "scylla.example", count: 2 },
  { outcome: "withdrawn", host: "charybdis.example", count: 1 },
  { outcome: "unknown", count: 1 },
];

/** Every landing of the voyage home: more sites than the list shows at first. */
export const wholeVoyage: NetworkTurnSiteRow[] = [
  "troy",
  "ismarus",
  "malea",
  "lotus-shore",
  "cyclops-shore",
  "aeolia",
  "telepylos",
  "aeaea",
  "cimmeria",
  "sirenum",
  "scylla",
  "charybdis",
  "thrinacia",
  "ogygia",
  "phaeacia",
  "ithaca",
  "same",
  "zacynthus",
  "dulichium",
  "pylos",
  "sparta",
  "pharos",
  "cnossos",
].map((name, index) => ({ host: `${name}.example`, session: 23 - index }));

export const longHost: NetworkTurnSiteRow = {
  host: "tide-tables-for-the-western-approach.harbour-of-phorcys.ithaca.example",
  origin: 5,
};
