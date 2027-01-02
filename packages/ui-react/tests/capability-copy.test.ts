/** The words for the server's capability report (#3139): each fact alone, and Unknown when it is absent. */
import { describe, expect, test } from "bun:test";
import type { CapabilityReport } from "@schlessera/brain-ui-sdk/protocol";

import {
  availabilityWord,
  evidenceWord,
  explanation,
  limitedChip,
  limitValue,
  reportTime,
  strengthWord,
} from "../src/lib/capability-copy";
import { CAPTURED, notLimited, report } from "./fixtures/capability-reports";

const NOW = Date.parse("2026-07-12T08:02:10.000Z");
const at = "2026-07-12T08:00:00.000Z";

describe("words", () => {
  test("every reported value has its own word, and none of them is inferred from another", () => {
    expect(
      (["available", "unavailable", "disabled", "unknown"] as const).map(
        (availability) => availabilityWord({ availability }).text,
      ),
    ).toEqual(["Available", "Not available", "Turned off", "Unknown"]);
    expect(
      ["kernel", "application", "soft", "configured", "none", "unknown"].map(
        (strength) => strengthWord(strength).text,
      ),
    ).toEqual([
      "Enforced by the OS",
      "Enforced by the app",
      "Budget (estimate)",
      "Configured, not checked",
      "No protection",
      "Unknown",
    ]);
  });

  test("a missing or newer value is Unknown, never a pass", () => {
    expect(availabilityWord({}).text).toBe("Unknown");
    expect(strengthWord(undefined).text).toBe("Unknown");
    for (const value of ["toString", "constructor", "certified"]) {
      expect(availabilityWord({ availability: value as "available" }).text).toBe("Unknown");
      expect(strengthWord(value).text).toBe("Unknown");
      expect(explanation({ reason: value as never, remedy: value as never })).toEqual({
        reason: undefined,
        remedy: undefined,
      });
    }
    expect(limitValue({})).toBe("Unknown");
    expect(limitValue({ value: null })).toBe("No limit");
  });

  test("the captured hosted report keeps its own strengths", () => {
    const strength = (id: string) =>
      strengthWord(
        CAPTURED.hosted.capabilities.find((entry) => entry.id === id)!.guarantee.strength,
      ).text;
    expect([strength("undo"), strength("worker_isolation"), strength("spending_limits")]).toEqual([
      "Enforced by the app",
      "Enforced by the OS",
      "Budget (estimate)",
    ]);
  });

  test("evidence says how old it is and how it was found", () => {
    const evidence = { observedAt: at, source: "worker check", freshness: "fresh" as const };
    expect(evidenceWord(evidence, NOW).text).toBe("checked 2 min ago · worker check");
    expect(evidenceWord({ ...evidence, freshness: "stale" }, NOW).text).toBe(
      `stale · as of ${reportTime(at)}`,
    );
    // This device's own failed refresh ages a fact the server still calls fresh.
    expect(evidenceWord(evidence, NOW, true).text).toBe(`stale · as of ${reportTime(at)}`);
    expect(evidenceWord({ ...evidence, freshness: "unknown" }, NOW).text).toStartWith("no result");
    for (const none of [undefined, {}, { ...evidence, observedAt: null }])
      expect(evidenceWord(none, NOW).text).toBe("never checked");
    expect(reportTime(at)).toMatch(/^Jul 1[12], \d\d:\d\d$/u);
  });

  test("limits read in units a person uses", () => {
    expect(limitValue({ value: 17179869184, unit: "bytes" })).toBe("16 GiB");
    expect(limitValue({ value: 268435456, unit: "bytes" })).toBe("256 MiB");
    expect(limitValue({ value: 65536, unit: "count" })).toBe("65,536");
    expect(limitValue({ value: 400, unit: "percent" })).toBe("400%");
  });
});

describe("LIMITED", () => {
  test("is the server's own fact and never this client's", () => {
    // Many rows are unavailable, and still nothing is drawn without `limited`.
    const silent = { ...report("localTrusted"), limited: undefined } as unknown as CapabilityReport;
    expect(limitedChip(silent), "LIMITED_NOT_DERIVED").toBeNull();
    expect(limitedChip(null)).toBeNull();
    expect(limitedChip(notLimited())).toBeNull();
    // And the reverse: the server says so while the row it names is available.
    const said = {
      ...notLimited(),
      limited: { active: true, capabilityIds: ["undo" as const], asOf: null },
    };
    expect(limitedChip(said)!.name).toBe("Limited: 1 feature or protection reduced. Opens System.");
  });

  test("counts what the server listed, and says when the facts are old", () => {
    const local = report("localTrusted");
    expect(limitedChip(local)!.name).toBe(
      "Limited: 6 features or protections reduced. Opens System.",
    );
    const stale = { ...local, limited: { ...local.limited, asOf: at } };
    expect(limitedChip(stale)!.name).toBe(
      `Limited: 6 features or protections reduced as of ${reportTime(at)}. Opens System.`,
    );
    expect(limitedChip(local, Date.parse(at))!.name).toContain(`as of ${reportTime(at)}`);
  });
});
