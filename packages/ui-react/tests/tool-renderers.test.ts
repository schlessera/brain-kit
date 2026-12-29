import { describe, test, expect, beforeAll, afterAll, spyOn } from "bun:test";
import { type ToolCallView } from "@schlessera/brain-ui-sdk/client";
import {
  createToolRendererRegistry,
  resetToolRenderers,
  resolveToolRenderer,
} from "../../ui-sdk/src/client/renderers.js";
import { registerBuiltinRenderers, GENERIC_RENDERER } from "../src/components/chat/renderers";
import { registerHeavyRenderers } from "../src/components/chat/renderers/heavy.js";
import { needsHeavyRenderer } from "../src/components/chat/renderers/heavy-names.js";
import { getTouchedFile } from "../src/components/chat/touched-file.js";
import type { ToolCall } from "../src/stores/chat-store.js";

function toolCall(name: string, extra: Partial<ToolCallView> = {}): ToolCallView {
  return { id: "t1", name, input: {}, ...extra };
}

describe("tool-renderer resolution", () => {
  beforeAll(() => registerBuiltinRenderers());

  test("a Claude tool resolves to its scoped renderer, not the generic one", () => {
    const renderer = resolveToolRenderer(toolCall("Bash"), "claude");
    expect(renderer).not.toBeNull();
    expect(renderer).not.toBe(GENERIC_RENDERER);
    expect(renderer?.icon).toBeDefined();
    expect(renderer?.Input).toBeDefined();
  });

  test("the Claude pack is backend-scoped: 'Bash' on another backend falls through", () => {
    // The generic (shape-sniffing) predicate claims it instead.
    const renderer = resolveToolRenderer(toolCall("Bash"), "other");
    expect(renderer).toBe(GENERIC_RENDERER);
  });

  test("pi tools resolve to the pi pack, scoped away from other backends", () => {
    const bash = resolveToolRenderer(toolCall("bash"), "pi");
    expect(bash).not.toBeNull();
    expect(bash).not.toBe(GENERIC_RENDERER);
    expect(bash?.semantics?.command?.(toolCall("bash", { input: { command: "ls" } }))).toBe("ls");
    // Case-sensitive and backend-scoped in both directions.
    expect(resolveToolRenderer(toolCall("bash"), "claude")).toBe(GENERIC_RENDERER);
    expect(resolveToolRenderer(toolCall("Bash"), "pi")).toBe(GENERIC_RENDERER);
  });

  test("pi write tools expose touchedFile and writePath semantics", () => {
    const write = resolveToolRenderer(
      toolCall("write_file", { input: { path: "notes/a.md", content: "x" } }),
      "pi",
    );
    const tool = toolCall("write_file", { input: { path: "notes/a.md", content: "x" } });
    expect(write?.touchedFile?.(tool)).toBe("notes/a.md");
    expect(write?.semantics?.writePath?.(tool)).toBe("notes/a.md");
    expect(getTouchedFile(tool as unknown as ToolCall)).toBe("notes/a.md");
    expect(
      getTouchedFile(
        toolCall("edit_file", { input: { path: "notes/b.md" } }) as unknown as ToolCall,
      ),
    ).toBe("notes/b.md");
  });

  test("needsHeavyRenderer matches the exact tools registered by registerHeavyRenderers", () => {
    const heavyOnly = createToolRendererRegistry();
    registerHeavyRenderers(heavyOnly);

    const sampleNames = [
      // brainUiToolPack (bare, mcp__brain-ui__, mcp__brain_ui__)
      "show_block",
      "mcp__brain-ui__show_block",
      "mcp__brain_ui__show_block",
      "get_current_location",
      "mcp__brain-ui__get_current_location",
      "mcp__brain_ui__get_current_location",
      "request_image_mask",
      "mcp__brain-ui__request_image_mask",
      "mcp__brain_ui__request_image_mask",
      "request_image_markup",
      "mcp__brain-ui__request_image_markup",
      "mcp__brain_ui__request_image_markup",
      // githubToolPack
      "brain_github_issue_read",
      "mcp__brain-ui__brain_github_issue_read",
      "mcp__brain_ui__brain_github_issue_read",
      "brain_github_issue_search",
      "brain_github_issue_create",
      "brain_github_issue_comment",
      // calendarToolPack
      "brain_google_calendar_read",
      "mcp__brain-ui__brain_google_calendar_read",
      "mcp__brain_ui__brain_google_calendar_read",
      // gmailToolPack (only bare + mcp__brain-ui__; legacy mcp__brain_ui__ intentionally excluded)
      "brain_google_gmail_search",
      "mcp__brain-ui__brain_google_gmail_search",
      "mcp__brain_ui__brain_google_gmail_search",
      "brain_google_gmail_read",
      "mcp__brain-ui__brain_google_gmail_read",
      "mcp__brain_ui__brain_google_gmail_read",
      // apifyToolPack
      "Apify catalog search",
      "Apify Actor inspection",
      "Apify Actor run",
      "brain_apify_run",
      "mcp__brain-ui__brain_apify_results",
      "mcp__other__brain_apify_status",
      // Negative / over-match cases (must NOT match)
      "mcp__other__show_block",
      "mcp__other__brain_google_calendar_read",
      "mcp__other__brain_google_gmail_read",
      "mcp__other__brain_github_issue_read",
      "brain_github_unknown",
      "brain_apify_unknown",
      "brain_google_gmail_send",
      "Bash",
      "Read",
      "Edit",
      "Write",
      "edit_file",
      "write_file",
      "grep",
    ];

    for (const name of sampleNames) {
      const actuallyRegistered = heavyOnly.resolve(toolCall(name), "pi") !== null;
      expect(needsHeavyRenderer({ name }), name).toBe(actuallyRegistered);
    }
    expect(needsHeavyRenderer({ name: "mcp__brain_ui__brain_google_gmail_read" })).toBe(false);
    expect(needsHeavyRenderer({ name: "mcp__brain_ui__brain_google_gmail_search" })).toBe(false);
    expect(needsHeavyRenderer({ name: "mcp__other__show_block" })).toBe(false);
    expect(needsHeavyRenderer({ name: "brain_github_unknown" })).toBe(false);
    expect(needsHeavyRenderer({ name: "brain_apify_unknown" })).toBe(false);
  });

  test("an unknown tool name falls back to the generic renderer", () => {
    const renderer = resolveToolRenderer(toolCall("some_unknown_tool"), "claude");
    expect(renderer).toBe(GENERIC_RENDERER);
  });

  test("the generic renderer always matches (predicate never returns 0)", () => {
    const renderer = resolveToolRenderer(toolCall("x", { input: { foo: 1 } }), "");
    expect(renderer).toBe(GENERIC_RENDERER);
  });
});

describe("registration survives a reset", () => {
  // The registry used to be latched behind a module-level `registered` boolean
  // that `resetToolRenderers()` could not clear, so ONE reset anywhere — a
  // story, a test — permanently un-registered the builtins for everything that
  // ran afterwards. Idempotence now belongs to the registry (pack identity),
  // which reset clears along with everything else.
  afterAll(() => {
    resetToolRenderers();
    registerBuiltinRenderers();
  });

  test("re-registering after a reset restores the builtins", () => {
    registerBuiltinRenderers();
    resetToolRenderers();
    expect(resolveToolRenderer(toolCall("Bash"), "claude")).toBeNull();

    registerBuiltinRenderers();
    const renderer = resolveToolRenderer(toolCall("Bash"), "claude");
    expect(renderer).not.toBeNull();
    expect(renderer).not.toBe(GENERIC_RENDERER);
  });

  test("calling it twice without a reset registers each pack once", () => {
    // Resolution identity alone cannot detect duplicate predicates: both
    // registrations return the same renderer. Count actual predicate calls.
    const predicate = spyOn(GENERIC_RENDERER, "match");
    try {
      resetToolRenderers();
      registerBuiltinRenderers();
      registerBuiltinRenderers();
      expect(resolveToolRenderer(toolCall("mystery"), "nobody")).toBe(GENERIC_RENDERER);
      expect(predicate).toHaveBeenCalledTimes(1);
      expect(resolveToolRenderer(toolCall("Bash"), "claude")).not.toBe(GENERIC_RENDERER);
    } finally {
      predicate.mockRestore();
      resetToolRenderers();
      registerBuiltinRenderers();
    }
  });
});
