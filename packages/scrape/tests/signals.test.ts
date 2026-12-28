import { expect, test } from "bun:test";
import { RobotsCache } from "../src/index.js";

const origin = "https://ithaca.example";
async function fixture(name: string) {
  const body = await Bun.file(new URL(`./fixtures/signals/${name}.txt`, import.meta.url)).text();
  const cache = new RobotsCache({ fetcher: async () => ({ status: 200, body }) });
  return cache.forUrl(origin);
}

test("wildcard and page-specific signals cannot authorize a disallowed path", async () => {
  const rules = await fixture("wildcard");
  const url = origin + "/ships/raft";
  expect(rules.contentSignals?.(url, "Ithaca")).toEqual({
    "ai-train": "no",
    search: "yes",
    "ai-input": "yes",
  });
  expect(rules.isAllowed(url, "Ithaca")).toBe(false);
  expect(rules.contentSignals?.(origin + "/ithaca/bay/maps", "Ithaca")["ai-input"]).toBe("no");
  expect(rules.contentSignals?.(origin + "/ithaca/bay/maps/other", "Ithaca")["ai-input"]).toBe(
    "yes",
  );
});

test("signals follow the named robots group, including consecutive agents and version tokens", async () => {
  const rules = await fixture("named");
  for (const agent of ["ITHACA/2", "ogygia", "Troy"]) {
    expect(rules.isAllowed(origin, agent)).toBe(true);
    expect(rules.contentSignals?.(origin, agent)).toEqual(
      agent === "Troy" ? {} : { search: "yes" },
    );
  }
  expect(rules.isAllowed(origin, "Ithacan")).toBe(false);
  expect(rules.contentSignals?.(origin, "Ithacan")).toEqual({ "ai-input": "no" });
});

test("a refusal survives repeated lines and groups, malformed pairs are ignored individually", async () => {
  expect((await fixture("repeated")).contentSignals?.(origin, "*")).toEqual({
    search: "no",
    "ai-input": "no",
    "ai-train": "no",
    chart: "yes",
  });
  expect((await fixture("malformed")).contentSignals?.(origin, "*")).toEqual({ "voyage-2": "yes" });
  expect((await fixture("absent")).contentSignals?.(origin, "*")).toEqual({});
});

test("a malformed-only declaration leaves the wildcard refusal in force", async () => {
  const rules = await fixture("malformed-group");
  for (const agent of ["Ithaca", "Ogygia"])
    expect(rules.contentSignals?.(origin, agent)).toEqual({ "ai-input": "no" });
  // A valid declaration or an access rule still establishes its own group.
  expect(rules.contentSignals?.(origin, "Troy")).toEqual({ search: "yes" });
  expect(rules.contentSignals?.(origin, "Scheria")).toEqual({});
});

test("only a parsed policy group is recognized, without changing access", async () => {
  for (const [body, recognized] of [
    ["User-agent: *\nDisallow: /ships/", true],
    ["User-agent: *\nDisallow:", true],
    ["User-agent: *\nContent-Signal: ai-input=yes", true],
    ["<!doctype html>\n<title>Unavailable</title>", false],
    ["\n<html><pre>\nUser-agent: *\nAllow: /\n</pre></html>", false],
    ['{"error": "unavailable"}', false],
    ["Service unavailable: try later", false],
    ["Disallow: /", false],
    ["", false],
  ] as const) {
    const cache = new RobotsCache({ fetcher: async () => ({ status: 200, body }) });
    const rules = await cache.forUrl(origin);
    expect(rules.recognized, body).toBe(recognized);
    expect(rules.loaded, body).toBe(body !== "");
    expect(rules.isAllowed(origin + "/ithaca", "Ithaca"), body).toBe(true);
  }
});
