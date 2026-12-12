import { expect, test } from "bun:test";
import tldtsPackage from "tldts/package.json" with { type: "json" };
import {
  isPublicSuffix,
  SHIPPED_SUFFIX_LIST,
  suffixList,
  trustDomainOf,
} from "../src/brain/public-suffix.js";

// #5976: the domain a trust rule saves, from the list the package ships.
// Fixed hosts only; the list is bundled and nothing here reaches the network.

test("the shipped list is the resolved tldts package, named by its exact version", () => {
  expect(SHIPPED_SUFFIX_LIST.version).toBe(`tldts@${tldtsPackage.version}`);
});
test("a host several labels below a multi-label suffix offers its registrable domain, not the suffix", () => {
  expect(trustDomainOf("quay.harbor.ithaca.co.uk"), "MULTI_LABEL_SUFFIX").toEqual({
    domain: "ithaca.co.uk",
    listVersion: SHIPPED_SUFFIX_LIST.version,
    reason: null,
  });
});
test("a host under a private-section suffix is its own domain, never the shared suffix", () => {
  for (const host of ["telemachus.github.io", "palace.telemachus.github.io"])
    expect(trustDomainOf(host).domain, "PRIVATE_SECTION_COUNTS").toBe("telemachus.github.io");
});
test("an IPv4 literal has no domain", () => {
  expect(trustDomainOf("192.0.2.7")).toMatchObject({ domain: null, reason: "ip_literal" });
});
test("an IPv6 literal has no domain", () => {
  expect(trustDomainOf("[2001:db8::7]")).toMatchObject({ domain: null, reason: "ip_literal" });
});
test("a single-label host has no domain", () => {
  expect(trustDomainOf("harbor")).toMatchObject({ domain: null, reason: "single_label" });
});
test("a host that is itself a public suffix has no domain", () => {
  for (const host of ["github.io", "co.uk"])
    expect(trustDomainOf(host)).toMatchObject({ domain: null, reason: "public_suffix" });
});
test("a list fixture changes the computed domain and the public-suffix answer, under its own version", () => {
  const newer = suffixList("fixture-newer", { extraSuffixes: { private: ["ithaca.example"] } });
  expect(trustDomainOf("palace.ithaca.example").domain).toBe("ithaca.example");
  expect(trustDomainOf("palace.ithaca.example", newer)).toEqual({
    domain: "palace.ithaca.example",
    listVersion: "fixture-newer",
    reason: null,
  });
  expect(isPublicSuffix(newer)("ithaca.example")).toBe(true);
  expect(isPublicSuffix()("ithaca.example")).toBe(false);
});
