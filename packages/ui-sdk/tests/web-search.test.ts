import { describe, expect, test } from "bun:test";
import { buildSystemPromptAppend } from "../src/server/index.js";
import { WEB_TOOL_UNAVAILABLE_FEATURES } from "../src/server/web-search.js";

const EXA = { id: "exa", label: "Exa", blurb: "the everyday default", paid: false };
const PERPLEXITY = {
  id: "perplexity",
  label: "Perplexity",
  blurb: "synthesized answers",
  paid: true,
};

describe("the host web tools' unavailable features (#3686)", () => {
  test("name every deferred workflow and excluded credential mode once", () => {
    expect(WEB_TOOL_UNAVAILABLE_FEATURES.map((feature) => feature.id)).toEqual([
      "workflows",
      "answer-mode",
      "media",
      "github-clone",
      "commands",
      "browser-cookies",
      "credential-commands",
    ]);
    expect(
      WEB_TOOL_UNAVAILABLE_FEATURES.filter((feature) => feature.kind === "excluded").map(
        (feature) => feature.id,
      ),
    ).toEqual(["browser-cookies", "credential-commands"]);
  });

  test("the brief lists each of them only when the session has the web tools", () => {
    const withTools = buildSystemPromptAppend({ webTools: true });
    for (const feature of WEB_TOOL_UNAVAILABLE_FEATURES)
      expect(withTools, `WEB_BRIEF_NAMES_${feature.id}`).toContain(feature.label);
    expect(withTools).toContain("Web tools run on the host.");
    expect(buildSystemPromptAppend({})).not.toContain("Web tools run on the host.");
  });
});

describe("buildSystemPromptAppend — web search", () => {
  test("says nothing when the backend has no configurable search", () => {
    const prompt = buildSystemPromptAppend({});
    expect(prompt).not.toContain("Web search");
  });

  test("names the enabled providers, the default, and the override argument", () => {
    const prompt = buildSystemPromptAppend({
      webSearch: { toolName: "web_search", providers: [EXA, PERPLEXITY] },
    });
    expect(prompt).toContain("`exa` (free)");
    expect(prompt).toContain("`perplexity` (paid)");
    expect(prompt).toContain("keeps searches on exa");
    expect(prompt).toContain('provider: "perplexity"');
    // The extension's own tool description names ~28 providers regardless of
    // config; the brief has to contradict it or the model will ask for one.
    expect(prompt).toContain("none of");
  });

  test("uses the tool's configured name", () => {
    const prompt = buildSystemPromptAppend({
      webSearch: { toolName: "search_the_web", providers: [EXA] },
    });
    expect(prompt).toContain("`search_the_web`");
    expect(prompt).not.toContain("`web_search`");
  });

  test("tells the model to choose when nothing is configured", () => {
    const prompt = buildSystemPromptAppend({
      webSearch: { toolName: "web_search", providers: [] },
    });
    expect(prompt).toContain("picks its own provider");
    expect(prompt).toContain("Omit the `provider` argument");
  });
});
