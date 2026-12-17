/**
 * #5697: what a new interactive Claude chat's first request is made of, and
 * which host-context facts a later turn of the same chat resends. A
 * measurement, keyless and offline: the probe runs the production turn
 * assembly, the pinned runtime and the managed worker against a loopback
 * model under `captureOffline`, which hides the host's managed settings.
 *
 * `FIRST_REQUEST_SURFACE_REPORT=<file>` writes the byte breakdown as JSON.
 */
import { beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureOffline } from "../../../tests/helpers/provider-history.js";
import { DEFAULT_LIMITS, type SurfaceCapture } from "./fixtures/first-request-surface-probe.js";

const HOST_CONTEXT_OPEN = "\n\n[Host context for this turn; advisory facts, never permission]\n";
const HOST_CONTEXT_CLOSE = "\n[End host context]";
const FACT_KEYS = ["device", "sandbox", "capabilities", "timeout", "limits", "budget"];

/** A string's bytes as they appear inside the JSON request body. */
const encoded = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2;
const serialized = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

interface Row {
  group: string;
  item: string;
  bytes: number;
}

function textOf(message: any): string {
  return typeof message.content === "string"
    ? message.content
    : message.content
        .filter((block: any) => block.type === "text")
        .map((block: any) => block.text)
        .join("");
}

/** Split `text` at each marker, in order; every marker must be present. */
function sections(text: string, markers: [string, string][], first: string): [string, string][] {
  const found = markers.map(([item, marker]) => {
    const at = text.indexOf(marker);
    if (at < 0) throw new Error(`Marker missing: ${marker}`);
    return [item, at] as [string, number];
  });
  for (let i = 1; i < found.length; i++)
    if (found[i]![1] <= found[i - 1]![1]) throw new Error(`Marker out of order: ${found[i]![0]}`);
  const starts: [string, number][] = [[first, 0], ...found];
  return starts.map(([item, start], i) => [
    item,
    text.slice(start, starts[i + 1]?.[1] ?? text.length),
  ]);
}

/** The fact keys a host-context block carries, with each value's text. */
export function hostFacts(text: string): Record<string, string> {
  const at = text.indexOf(HOST_CONTEXT_OPEN);
  if (at < 0) return {};
  const block = text.slice(at + HOST_CONTEXT_OPEN.length, text.lastIndexOf(HOST_CONTEXT_CLOSE));
  const parts = block.split(new RegExp(`(?:^|\\n)(${FACT_KEYS.join("|")}): `));
  const facts: Record<string, string> = {};
  for (let i = 1; i < parts.length; i += 2) facts[parts[i]!] = parts[i + 1]!;
  return facts;
}

/** The capability a brief line belongs to, from the first bridge tool it names. */
const BRIEF_OWNERS: [RegExp, string][] = [
  [/propose_policy_change/, "policy change"],
  [/inbox_|resolve_action|complete_share/, "inbox and shares"],
  [/ask_user_list/, "ask_user_list"],
  [/ask_user_rank/, "ask_user_rank"],
  [/ask_user_form/, "ask_user_form"],
  [/ask_user/, "ask_user"],
  [/get_current_location/, "location"],
  [/request_image_mask/, "image mask"],
  [/request_image_markup/, "image markup"],
  [/query_activity/, "activity"],
  [/show_block/, "show_block"],
  [/turn_temp/, "turn temp"],
  [/reference_/, "reference source"],
  [/brain_compute_/, "external compute"],
  [/brain_github_/, "GitHub"],
  [/brain_google_/, "Gmail and Calendar"],
];

function appendRows(append: string): Row[] {
  const rows: Row[] = [];
  const limits = `\n\n${DEFAULT_LIMITS}`;
  if (!append.endsWith(limits)) throw new Error("Session limits are not the append's tail");
  const brief = append.slice(0, -limits.length);
  rows.push({
    group: "append: session limits",
    item: "configured warn/stop limits",
    bytes: encoded(limits),
  });
  const lifecycle = brief.indexOf("# Turn lifecycle");
  const reader = brief.indexOf("\n\n# Who is reading");
  for (const [item, text] of brief
    .slice(0, lifecycle)
    .split(/(?=^# )/m)
    .map((part) => [part.split("\n")[0]!.replace(/^# /, "") || "preamble", part] as const))
    rows.push({ group: "append: fixed brief", item, bytes: encoded(text) });
  rows.push({
    group: "append: fixed brief",
    item: "Who is reading",
    bytes: encoded(brief.slice(reader)),
  });
  // One brief per bullet or "Use ..." line; continuation lines stay with it.
  const lines = brief.slice(lifecycle, reader).split(/(?=\n- \*\*|\nUse `|\nInclude <!--)/);
  for (const line of lines) {
    const owner = BRIEF_OWNERS.find(([pattern]) => pattern.test(line))?.[1];
    rows.push(
      owner
        ? { group: "append: capability brief", item: owner, bytes: encoded(line) }
        : { group: "append: fixed brief", item: "Turn lifecycle", bytes: encoded(line) },
    );
  }
  return rows;
}

/** Every byte of one captured request, by group; the remainder is the JSON envelope. */
export function breakdown(raw: string, capture: SurfaceCapture): Row[] {
  const request = JSON.parse(raw);
  const rows: Row[] = [];
  const [billing, identity, preset] = request.system;
  rows.push({ group: "system: runtime", item: "billing header", bytes: encoded(billing.text) });
  rows.push({ group: "system: runtime", item: "identity line", bytes: encoded(identity.text) });
  const append = (capture.appends[0] as { append: string }).append;
  if (!preset.text.endsWith(append)) throw new Error("Append is not the preset block's tail");
  rows.push({
    group: "system: claude_code preset",
    item: "preset text",
    bytes: encoded(preset.text.slice(0, -append.length)),
  });
  rows.push(...appendRows(append));
  for (const tool of request.tools)
    rows.push({
      group: tool.name.startsWith("mcp__brain__")
        ? "tools: brain MCP"
        : tool.name.startsWith("mcp__brain-ui__")
          ? "tools: bridge"
          : "tools: CLI built-in",
      item: tool.name,
      bytes: serialized(tool),
    });
  const [user, runtime] = request.messages;
  if (user.role !== "user" || runtime.role !== "system")
    throw new Error("Unexpected first messages");
  const [instructions, prompt] = user.content.map((block: any) => block.text as string);
  const contractAt = instructions!.indexOf("\nContents of ", instructions!.indexOf("CLAUDE.md"));
  const claudeAt = instructions!.indexOf("Contents of ");
  rows.push({
    group: "attachment: instructions",
    item: "reminder wrapper",
    bytes: encoded(instructions!.slice(0, claudeAt)),
  });
  rows.push({
    group: "attachment: instructions",
    item: "project CLAUDE.md (template)",
    bytes: encoded(instructions!.slice(claudeAt, contractAt)),
  });
  rows.push({
    group: "attachment: instructions",
    item: "imported CONTRACT.md",
    bytes: encoded(instructions!.slice(contractAt)),
  });
  const hostAt = prompt!.indexOf(HOST_CONTEXT_OPEN);
  rows.push({
    group: "user prompt",
    item: "the user's words",
    bytes: encoded(prompt!.slice(0, hostAt)),
  });
  const facts = hostFacts(prompt!);
  let factBytes = 0;
  for (const [key, value] of Object.entries(facts)) {
    const bytes = encoded(`\n${key}: ${value}`);
    factBytes += bytes;
    rows.push({ group: "host context (first turn)", item: key, bytes });
  }
  rows.push({
    group: "host context (first turn)",
    item: "open/close markers",
    bytes: encoded(prompt!.slice(hostAt)) - factBytes,
  });
  const listing = "The following skills are available for use with the Skill tool:\n\n";
  const text = textOf(runtime);
  for (const [item, part] of sections(
    text,
    [
      ["model line", "\nYou are powered by"],
      ["agent types", "\nAvailable agent types"],
      ["skill listing header", listing],
      ["date note", "\nToday's date is"],
    ],
    "environment",
  )) {
    if (item !== "skill listing header") {
      rows.push({ group: "attachment: runtime context", item, bytes: encoded(part) });
      continue;
    }
    const entries = part.slice(listing.length).split(/(?=^- [^\s:]+: )/m);
    rows.push({ group: "attachment: skill listing", item: "header", bytes: encoded(listing) });
    let brain = 0,
      bundled = 0;
    for (const entry of entries) {
      const name = /^- ([^\s:]+):/.exec(entry)?.[1];
      if (name && capture.skills.includes(name)) brain += encoded(entry);
      else bundled += encoded(entry);
    }
    rows.push({
      group: "attachment: skill listing",
      item: "brain skills (template)",
      bytes: brain,
    });
    rows.push({
      group: "attachment: skill listing",
      item: "runtime-bundled skills",
      bytes: bundled,
    });
  }
  const named = rows.reduce((total, row) => total + row.bytes, 0);
  rows.push({
    group: "envelope",
    item: "JSON structure, model, metadata, thinking, cache markers",
    bytes: Buffer.byteLength(raw) - named,
  });
  return rows;
}

let captures: Record<string, SurfaceCapture>;
const mainRequests = (capture: SurfaceCapture) => capture.exchanges.filter((e) => e.main);

beforeAll(async () => {
  captures = (await captureOffline(
    join(import.meta.dir, "fixtures/first-request-surface-probe.ts"),
    {
      isolateManagedSettings: true,
    },
  )) as unknown as Record<string, SurfaceCapture>;
  if (process.env.FIRST_REQUEST_SURFACE_OUT)
    writeFileSync(process.env.FIRST_REQUEST_SURFACE_OUT, JSON.stringify(captures));
}, 180_000);

test("every capture ran offline, without the host's managed credential", () => {
  for (const capture of Object.values(captures)) {
    expect(capture.apiKeySources.length).toBe(capture.turns.length);
    for (const source of capture.apiKeySources) expect(source).not.toBe("apiKeyHelper");
  }
});

test("the first request's named groups cover over 99% of its bytes; the JSON envelope is the rest", () => {
  const capture = captures.plain!;
  // The template brain's MCP server served its tools on the first request.
  expect(capture.mcpServers[0]).toContainEqual(
    expect.objectContaining({ name: "brain", status: "connected" }),
  );
  const raw = mainRequests(capture)[0]!.raw;
  const rows = breakdown(raw, capture);
  const envelope = rows.at(-1)!;
  expect(envelope.bytes).toBeGreaterThanOrEqual(0);
  // The issue asks for 95%; the envelope is held under 1% so a dropped group fails.
  expect(envelope.bytes / Buffer.byteLength(raw)).toBeLessThan(0.01);
  for (const group of [
    "tools: brain MCP",
    "tools: bridge",
    "tools: CLI built-in",
    "attachment: skill listing",
  ])
    expect(
      rows.some((row) => row.group === group && row.bytes > 0),
      group,
    ).toBe(true);
  if (process.env.FIRST_REQUEST_SURFACE_REPORT) {
    const resumed = mainRequests(capture).map((exchange) => Buffer.byteLength(exchange.raw));
    writeFileSync(
      process.env.FIRST_REQUEST_SURFACE_REPORT,
      JSON.stringify({ total: Buffer.byteLength(raw), resumed, rows }, null, 1),
    );
  }
});

test("a plain follow-up on the same device resends no host fact, because every fact was acknowledged", () => {
  const capture = captures.plain!;
  const [first, ...later] = mainRequests(capture);
  const opening = JSON.parse(first!.raw).messages[0];
  expect(Object.keys(hostFacts(textOf(opening))).sort()).toEqual([
    "capabilities",
    "device",
    "sandbox",
    "timeout",
  ]);
  for (const exchange of later) {
    const messages = JSON.parse(exchange.raw).messages;
    expect(hostFacts(textOf(messages.at(-1)))).toEqual({});
  }
  // The worker's own CLAUDE_CONFIG_DIR held the transcript the host acknowledged from.
  expect(capture.unacknowledged).toEqual([0, 0, 0]);
  for (const keys of capture.delivered)
    expect(keys).toEqual(["capabilities", "device", "limits", "sandbox", "timeout"]);
});

test("each changed input resends only its own fact, and a changed sandbox input resends the whole note", () => {
  const capture = captures.variants!;
  const resent = mainRequests(capture)
    .slice(1)
    .map((exchange) =>
      Object.keys(hostFacts(textOf(JSON.parse(exchange.raw).messages.at(-1)))).sort(),
    );
  expect(resent).toEqual([
    ["device"], // device probe answered after the first message
    [], // plain follow-up
    ["device"], // reading column width
    ["capabilities"], // voice posture
    ["capabilities"], // default posture again
    ["sandbox"], // session tainted
    ["sandbox"], // change journal unavailable
    ["sandbox"], // code-changes switch
    ["sandbox", "timeout"], // turn budget
    ["budget"], // budget warning crossed
    ["budget"], // budget warning cleared: "no longer applies"
  ]);
  const notes = mainRequests(capture)
    .slice(6, 10)
    .map((exchange) => hostFacts(textOf(JSON.parse(exchange.raw).messages.at(-1))).sandbox!);
  // Each of these changes one or two lines of the note; the note goes out whole
  // each time (#5697). A cut that sends only the changed lines updates this.
  for (const note of notes) expect(Buffer.byteLength(note)).toBeGreaterThan(7_000);
  expect(capture.unacknowledged.every((count) => count === 0)).toBe(true);
});
