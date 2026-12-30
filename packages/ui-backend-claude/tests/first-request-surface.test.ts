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
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  launchLimits,
  turnTempLimit,
  workerNoteLimits,
  workerSandboxNote,
} from "@schlessera/brain-host-runtime/internal";
import { sessionPromptContext } from "@schlessera/brain-ui-sdk/server";
import {
  COMPACT_ASK_USER_FORM_DESCRIPTION,
  COMPACT_ASK_USER_LIST_DESCRIPTION,
  COMPACT_SHOW_BLOCK_DESCRIPTION,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { git } from "../../core/tests/git-fixture.js";
import { prepareFixtureWorkerSandbox } from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import {
  body,
  captureOffline,
  history,
  identical,
  system,
  type Exchange,
} from "../../../tests/helpers/provider-history.js";
import {
  CHANGED_GUIDANCE,
  DEFAULT_LIMITS,
  HOSTED_UNUSED_0460,
  type SurfaceCapture,
  type SurfaceExchange,
} from "./fixtures/first-request-surface-probe.js";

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

/** The statement a changed sandbox note opens with when only its changed lines go (#6506). */
const BY_LINE_HEADER =
  "Only these lines changed; every other line of the last sandbox fact still applies.";
const statedLines = (note: string) => note.split("\n").filter((line) => line.trim());
/** The lines one note withdraws from and adds to another, as a multiset; blank lines state nothing. */
function differing(before: string, after: string): { withdrawn: string[]; added: string[] } {
  const withdrawn = statedLines(before);
  const added: string[] = [];
  for (const line of statedLines(after)) {
    const at = withdrawn.indexOf(line);
    if (at < 0) added.push(line);
    else withdrawn.splice(at, 1);
  }
  return { withdrawn, added };
}
/** A by-line sandbox fact's withdrawn and added lines; fails unless the fact is one. */
function lineChanges(fact: string): { withdrawn: string[]; added: string[] } {
  const [header, ...lines] = fact.split("\n");
  expect(header, "BY_LINE_REST_STILL_APPLIES").toBe(BY_LINE_HEADER);
  const withdrawn: string[] = [];
  const added: string[] = [];
  let into: string[] | undefined;
  for (const line of lines) {
    if (line === "Withdrawn, no longer applies:") into = withdrawn;
    else if (line === "Added or changed:") into = added;
    else into!.push(line);
  }
  return { withdrawn, added };
}
/** What a by-line fact states together with the note it was diffed against: its lines, sorted. */
function applied(delivered: string, fact: string): string[] {
  const { withdrawn, added } = lineChanges(fact);
  const lines = statedLines(delivered);
  for (const line of withdrawn) {
    expect(lines, "WITHDRAWN_LINE_WAS_DELIVERED").toContain(line);
    lines.splice(lines.indexOf(line), 1);
  }
  return [...lines, ...added].sort();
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

const LISTING = "The following skills are available for use with the Skill tool:\n\n";
/** The skill listing's entries, by name, from the runtime context message (`part` starts at its header). */
function listingEntries(part: string): [string | undefined, string][] {
  return part
    .slice(LISTING.length)
    .split(/(?=^- [^\s:]+: )/m)
    .map((entry) => [/^- ([^\s:]+):/.exec(entry)?.[1], entry]);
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
  const listing = LISTING;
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
    rows.push({ group: "attachment: skill listing", item: "header", bytes: encoded(listing) });
    let brain = 0,
      bundled = 0;
    for (const [name, entry] of listingEntries(part)) {
      if (name && capture.skills.includes(name)) brain += encoded(entry);
      else {
        bundled += encoded(entry);
        rows.push({ group: "bundled skill entry", item: name ?? "unnamed", bytes: encoded(entry) });
      }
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
  const named = rows
    .filter((row) => row.group !== "bundled skill entry")
    .reduce((total, row) => total + row.bytes, 0);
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
  const envelope = rows.find((row) => row.group === "envelope")!;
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
    // Each variants turn's host facts by key, with each value's bytes (#6506).
    const variantFacts = mainRequests(captures.variants!).map((exchange, turn) =>
      Object.fromEntries(
        Object.entries(
          // The first request ends with the runtime's context message; its user message opens it.
          hostFacts(textOf(JSON.parse(exchange.raw).messages.at(turn === 0 ? 0 : -1))),
        ).map(([key, value]) => [key, Buffer.byteLength(value)]),
      ),
    );
    // #6501, #6502: the same chat as a release before 0.46.0 created it.
    const legacy = mainRequests(captures.legacy!)[0]!.raw;
    writeFileSync(
      process.env.FIRST_REQUEST_SURFACE_REPORT,
      JSON.stringify(
        {
          total: Buffer.byteLength(raw),
          resumed,
          variantFacts,
          rows,
          preRelease: {
            total: Buffer.byteLength(legacy),
            rows: breakdown(legacy, captures.legacy!),
          },
        },
        null,
        1,
      ),
    );
  }
});

// #6503: a new chat on a deployment with none of the four per-deployment
// capabilities configured lists none of their tools and none of their briefs.
// Everything else in the first request is the plain chat's, byte for byte.
test("a new chat with no per-deployment capability configured sends none of their tools or briefs", () => {
  const plain = breakdown(mainRequests(captures.plain!)[0]!.raw, captures.plain!);
  const bare = breakdown(mainRequests(captures.unconfigured!)[0]!.raw, captures.unconfigured!);
  const capability = (row: Row) =>
    (row.group === "tools: bridge" &&
      /^mcp__brain-ui__brain_(compute|apify|github|google)_/.test(row.item)) ||
    (row.group === "append: capability brief" &&
      ["external compute", "GitHub", "Gmail and Calendar"].includes(row.item));
  expect(bare.filter(capability), "NO_CAPABILITY_TOOLS_OR_BRIEFS").toEqual([]);
  // The first message's capabilities fact says the same: what is not listed is not available.
  const fact = (capture: SurfaceCapture) => {
    const user = JSON.parse(mainRequests(capture)[0]!.raw).messages[0];
    const prompt = user.content.map((block: any) => block.text as string)[1];
    const { compute, apify, github } = JSON.parse(hostFacts(prompt).capabilities!);
    return { compute, apify, github };
  };
  expect(fact(captures.unconfigured!), "CAPABILITIES_FACT_MATCHES_ROSTER").toEqual({
    compute: false,
    apify: false,
    github: false,
  });
  expect(fact(captures.plain!), "CAPABILITIES_FACT_MATCHES_ROSTER").toEqual({
    compute: true,
    apify: true,
    github: true,
  });
  // Twenty-nine bridge tools: Gmail and Calendar 9, Apify 10, compute 6, GitHub 4 (#5697).
  const removed = plain.filter(capability);
  expect(removed.filter((row) => row.group === "tools: bridge")).toHaveLength(29);
  const saved = removed.reduce((total, row) => total + row.bytes, 0);
  // #5697 measured 36,394 bytes; the capture holds the order of magnitude, not the digits.
  expect(saved, "CAPABILITY_BYTES_SAVED").toBeGreaterThan(30_000);
  // Every other tool and brief byte is the plain chat's. (Path-bearing groups
  // differ by the fixture brain's name, and the capabilities fact says what is off.)
  const others = (rows: Row[]) => {
    const sums: Record<string, number> = {};
    for (const row of rows)
      if (!capability(row) && /^(tools|append): /.test(row.group))
        sums[row.group] = (sums[row.group] ?? 0) + row.bytes;
    return sums;
  };
  expect(others(bare), "ONLY_CAPABILITY_BYTES_CHANGE").toEqual(others(plain));
  if (process.env.FIRST_REQUEST_SURFACE_REPORT)
    writeFileSync(
      `${process.env.FIRST_REQUEST_SURFACE_REPORT}.unconfigured.json`,
      JSON.stringify(
        {
          total: Buffer.byteLength(mainRequests(captures.unconfigured!)[0]!.raw),
          saved,
          removed,
          rows: bare,
        },
        null,
        1,
      ),
    );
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

test("each changed input resends only its own fact, and a changed sandbox input resends only its changed lines", () => {
  const capture = captures.variants!;
  const resent = mainRequests(capture)
    .slice(1)
    .map((exchange) =>
      Object.keys(hostFacts(textOf(JSON.parse(exchange.raw).messages.at(-1)))).sort(),
    );
  expect(resent, "EACH_INPUT_RESENDS_ITS_FACT").toEqual([
    ["device"], // device probe answered after the first message
    [], // plain follow-up
    ["device"], // reading column width
    ["capabilities"], // voice posture
    ["capabilities"], // default posture again
    ["sandbox"], // session tainted
    ["sandbox"], // change journal unavailable
    ["sandbox"], // code-changes switch
    ["timeout"], // turn budget: stated once, in its own fact (#6506)
    ["budget"], // budget warning crossed
    ["budget"], // budget warning cleared: "no longer applies"
  ]);
  const main = mainRequests(capture);
  // The first note goes whole, and names the fact that states the hard timeout instead of its minutes (#6506).
  const opening = hostFacts(textOf(JSON.parse(main[0]!.raw).messages[0])).sandbox!;
  expect(opening, "NOTE_NAMES_TIMEOUT_FACT").toContain(
    "The independent host hard timeout, stated in the `timeout` host fact, includes paused time.",
  );
  expect(opening, "NOTE_OMITS_TIMEOUT_MINUTES").not.toContain("hard timeout is");
  expect(opening).toBe(capture.sandboxNotes[0]!);
  for (const turn of [6, 7, 8]) {
    // Each of these changes one or two lines of the note (#5697); only those go (#6506).
    const before = capture.sandboxNotes[turn - 1]!;
    const after = capture.sandboxNotes[turn]!;
    expect(after, `NOTE_CHANGED ${turn}`).not.toBe(before);
    const fact = hostFacts(textOf(JSON.parse(main[turn]!.raw).messages.at(-1))).sandbox!;
    expect(lineChanges(fact), `ONLY_CHANGED_LINES ${turn}`).toEqual(differing(before, after));
    expect(applied(before, fact), `STATES_CURRENT_NOTE ${turn}`).toEqual(statedLines(after).sort());
    expect(Buffer.byteLength(fact), `RESEND_UNDER_A_TENTH ${turn}`).toBeLessThan(
      Buffer.byteLength(after) / 10,
    );
  }
  expect(capture.unacknowledged.every((count) => count === 0)).toBe(true);
});

test("each turn records the facts it resent by key and byte size, never their text, and no request carries the record (#6505)", () => {
  for (const capture of [captures.plain!, captures.variants!]) {
    // The record is owner diagnostics: no provider request, title helpers included, carries it.
    for (const exchange of capture.exchanges)
      expect(exchange.raw, "HOST_CONTEXT_RECORD_NEVER_SENT").not.toContain("host_context_resend");
    const main = mainRequests(capture);
    expect(capture.resends.length).toBe(capture.turns.length);
    for (const [turn, records] of capture.resends.entries()) {
      // The turn's own user message, in its first main request.
      const request = main.find((exchange) => exchange.turn === turn)!;
      const own = JSON.parse(request.raw).messages.findLast((message: any) =>
        textOf(message).includes(`Odysseus checks voyage step ${turn}.`),
      );
      const facts = hostFacts(textOf(own));
      expect(records, "HOST_CONTEXT_RECORD_PER_TURN").toEqual([
        {
          kind: "host_context_resend",
          facts: Object.entries(facts).map(([key, value]) => ({
            key,
            bytes: Buffer.byteLength(value),
          })),
        },
      ]);
      const record = JSON.stringify(records);
      for (const value of Object.values(facts))
        expect(record, "HOST_CONTEXT_RECORD_HOLDS_NO_TEXT").not.toContain(value.slice(0, 24));
    }
  }
});

test("each production-only sandbox input changes the note, which then resends only its changed lines", () => {
  // Inputs the captured chats cannot reach without a reference host, a provider
  // policy or a second uid; rendered in process from the same note builder.
  const scratch = mkdtempSync(join(tmpdir(), "odysseus-sandbox-note-"));
  try {
    const brain = join(scratch, "brain");
    mkdirSync(join(brain, ".brain/scratch"), { recursive: true });
    mkdirSync(join(brain, "workspaces"), { recursive: true });
    mkdirSync(join(brain, "notes"), { recursive: true });
    git(brain, "init", "-b", "main");
    writeFileSync(join(brain, "notes/raft.md"), "Odysseus repairs the raft.\n");
    writeFileSync(join(brain, ".gitignore"), ".brain/\nworkspaces/\n");
    git(brain, "add", ".");
    git(brain, "commit", "-m", "Odysseus starts the log");
    const base = {
      ...prepareFixtureWorkerSandbox(brain, {
        profile: "governed",
        areas: ["scratch", "workspaces"],
      }),
      scopePolicy: {
        max_files_changed: 1_000,
        max_minutes: 120,
        max_tool_calls: 500,
        max_bytes_written: 4 * 1024 ** 3,
      },
      noteFacts: { history: { journal: true, userRevert: true } },
    };
    const limits = (turnTemp: number) => [
      ...workerNoteLimits(launchLimits({}).status),
      turnTempLimit(turnTemp, "mcp__brain-ui__turn_temp"),
    ];
    const note = (sandbox: object, turnTemp = 256 * 1024 ** 2, identity?: object) =>
      workerSandboxNote(sandbox as never, {
        egress: true,
        providerKeys: [],
        // The named fact takes precedence over the minutes, as on an interactive turn (#6506).
        hardTimeoutMs: 1_800_000,
        hardTimeoutFact: "timeout",
        limits: limits(turnTemp),
        ...(identity ? { identity: identity as never } : {}),
      });
    const before = note(base);
    const changed = {
      "voice posture clears user history restoration": note({
        ...base,
        noteFacts: { history: { journal: true, userRevert: false } },
      }),
      "reference views bound": note({ ...base, references: {} }),
      "managed worktree generation opened": note({ ...base, worktrees: { source: "/w" } }),
      "retained provider folders": note({ ...base, retainedFolders: ["notes"] }),
      "provider masks": note({ ...base, providerMasks: { folders: ["health"] } }),
      "separate worker uid": note(base, undefined, { kind: "separate_uid", workerUid: 1001 }),
      "bridge reservation's turn-temp allowance": note(base, 128 * 1024 ** 2),
      "governed unavailable, strict fallback": note({
        ...prepareFixtureWorkerSandbox(brain, {
          profile: "strict",
          areas: ["scratch", "workspaces"],
        }),
        scopePolicy: base.scopePolicy,
        noteFacts: base.noteFacts,
      }),
    };
    for (const [index, [input, after]] of Object.entries(changed).entries()) {
      expect(after, input).not.toBe(before);
      // The production store, with the note acknowledged before the input changed.
      const store = sessionPromptContext(join(scratch, "host"), brain, `voyage-${index}`);
      store.retainAppend("Odysseus's brief", { sandbox: before });
      const fact = hostFacts(
        store.prepare("Odysseus checks the raft.", { sandbox: after }, { byLine: ["sandbox"] })
          .text,
      ).sandbox!;
      expect(lineChanges(fact), `ONLY_CHANGED_LINES ${input}`).toEqual(differing(before, after));
      expect(applied(before, fact), `STATES_CURRENT_NOTE ${input}`).toEqual(
        statedLines(after).sort(),
      );
      // The strict fallback rewrites over half the note, yet its changes still undercut the whole.
      expect(Buffer.byteLength(fact), `RESEND_UNDER_WHOLE ${input}`).toBeLessThan(
        Buffer.byteLength(after),
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

const toolNames = (exchange: SurfaceExchange) =>
  body(exchange as Exchange).tools.map((tool: { name: string }) => tool.name as string);
const groupBytes = (rows: Row[], group: string) =>
  rows.filter((row) => row.group === group).reduce((total, row) => total + row.bytes, 0);
/** The runtime-bundled entries #5697's capture listed and the switch removes (#6502). */
const BUNDLED_OFF = [
  "dataviz",
  "update-config",
  "keybindings-help",
  "code-review",
  "simplify",
  "fewer-permission-prompts",
  "loop",
  "claude-api",
  "workflow-authoring",
  "run",
  "init",
  "security-review",
];

test("a new hosted chat's first request drops the six host-unused built-ins and the bundled skills, byte for byte (#6501, #6502)", () => {
  const current = breakdown(mainRequests(captures.plain!)[0]!.raw, captures.plain!);
  const earlier = breakdown(mainRequests(captures.legacy!)[0]!.raw, captures.legacy!);
  const cli = (rows: Row[]) => rows.filter((row) => row.group === "tools: CLI built-in");
  for (const name of HOSTED_UNUSED_0460) {
    expect(
      cli(current).map((row) => row.item),
      `NEW_SESSION_REMOVES ${name}`,
    ).not.toContain(name);
    expect(
      cli(earlier).map((row) => row.item),
      `PRE_RELEASE_SESSION_KEEPS ${name}`,
    ).toContain(name);
  }
  // Every other built-in keeps its exact bytes, so the group shrinks by the six schemas alone.
  expect(cli(current)).toEqual(
    cli(earlier).filter((row) => !HOSTED_UNUSED_0460.includes(row.item)),
  );
  const removed = cli(earlier)
    .filter((row) => HOSTED_UNUSED_0460.includes(row.item))
    .reduce((total, row) => total + row.bytes, 0);
  expect(removed, "SIX_SCHEMAS_MEASURED").toBeGreaterThan(0);
  expect(
    groupBytes(earlier, "tools: CLI built-in") - groupBytes(current, "tools: CLI built-in"),
  ).toBe(removed);
  // The listing keeps the brain's own skills and the one bundled entry the switch does not cover.
  const bundled = (rows: Row[]) => rows.filter((row) => row.group === "bundled skill entry");
  expect(
    bundled(current).map((row) => row.item),
    "ONLY_UNCOVERED_BUNDLED_ENTRY",
  ).toEqual(["plugin-authoring"]);
  expect(
    bundled(earlier)
      .map((row) => row.item)
      .sort(),
    "PRE_RELEASE_LISTS_BUNDLED",
  ).toEqual([...BUNDLED_OFF, "plugin-authoring"].sort());
  const brainSkills = (rows: Row[]) =>
    rows.find((row) => row.item === "brain skills (template)")!.bytes;
  expect(brainSkills(current), "BRAIN_SKILLS_UNCHANGED").toBe(brainSkills(earlier));
  expect(
    groupBytes(earlier, "attachment: skill listing") -
      groupBytes(current, "attachment: skill listing"),
  ).toBe(
    bundled(earlier)
      .filter((row) => BUNDLED_OFF.includes(row.item))
      .reduce((total, row) => total + row.bytes, 0),
  );
});

test("a hosted chat created before 0.46.0 resumes with its tools, system and earlier messages byte-identical (#6501, #6502)", () => {
  const requests = mainRequests(captures.legacy!) as Exchange[];
  expect(new Set(requests.map((exchange) => exchange.turn)), "EVERY_TURN_CAPTURED").toEqual(
    new Set([0, 1, 2]),
  );
  for (const exchange of requests)
    for (const name of HOSTED_UNUSED_0460)
      // Not vacuous: neither the new selection nor the Workflow switch reached the resumed turns.
      expect(toolNames(exchange), `PRE_RELEASE_RESUME_KEEPS ${name} ${exchange.turn}`).toContain(
        name,
      );
  for (let i = 1; i < requests.length; i++) {
    identical(
      body(requests[i - 1]!).tools,
      body(requests[i]!).tools,
      `PRE_RELEASE_TOOLS_STABLE ${i}`,
    );
    identical(system(requests[i - 1]!), system(requests[i]!), `PRE_RELEASE_SYSTEM_STABLE ${i}`);
    history(requests[i - 1]!, requests[i]!);
  }
  for (const exchange of mainRequests(captures.plain!))
    for (const name of HOSTED_UNUSED_0460)
      expect(
        toolNames(exchange),
        `NEW_SESSION_RESUME_REMOVES ${name} ${exchange.turn}`,
      ).not.toContain(name);
});

// #5697 C6 asked this before shortening the template's guidance: the runtime
// re-reads instruction files and skills when a session resumes, and tells the
// model about a change in the new tail only, never by editing what it sent.
test("a resumed session gets a changed CLAUDE.md whole and a newly added skill, but not an edited skill description (#6502)", () => {
  const [opening, resumed] = mainRequests(captures.guidance!) as Exchange[];
  identical(body(opening!).tools, body(resumed!).tools, "GUIDANCE_TOOLS_STABLE");
  identical(system(opening!), system(resumed!), "GUIDANCE_SYSTEM_STABLE");
  history(opening!, resumed!);
  // Everything after the opening request and the model's answer to it.
  const tail = body(resumed!).messages.slice(body(opening!).messages.length + 1);
  const text = tail.map(textOf).join("\n");
  expect(text, "CHANGED_CLAUDE_MD_RESENT_IN_TAIL").toContain(
    "Instruction files were re-read when this session started",
  );
  expect(text, "CHANGED_CLAUDE_MD_RESENT_WHOLE").toContain(
    `\`brain search "hello"\` finds the example note in \`notes/\`.\n${CHANGED_GUIDANCE.claudeMd}`,
  );
  // An unchanged import is not resent.
  expect(text, "UNCHANGED_IMPORT_NOT_RESENT").not.toContain(
    captures.guidance!.contract.slice(0, 200),
  );
  expect(text, "ADDED_SKILL_LISTED").toContain(
    `- ${CHANGED_GUIDANCE.skill}: ${CHANGED_GUIDANCE.description}`,
  );
  expect(JSON.stringify(body(resumed!)), "EDITED_DESCRIPTION_NEVER_SENT").not.toContain(
    CHANGED_GUIDANCE.edited,
  );
});

/**
 * #6504: the three largest bridge tools, as a session created before their
 * compact schemas was first sent them, pinned by SHA-256 of the tool as the
 * request carries it, measured on `main` before the change. Editing the
 * original description or schema of any of them changes an existing
 * session's tool bytes, and this pin fails.
 */
const ORIGINAL_BRIDGE_TOOLS: Record<string, { sha256: string; bytes: number }> = {
  "mcp__brain-ui__show_block": {
    sha256: "0d591d34709413b4f77fc3ccf9fc383c54d42b00f733a8abfde3221d3131903c",
    bytes: 15_483,
  },
  "mcp__brain-ui__ask_user_form": {
    sha256: "33656f15e21cdd858394436db19780b8875c84241682b4c2d9cab531470726a1",
    bytes: 6_177,
  },
  "mcp__brain-ui__ask_user_list": {
    sha256: "9402a225669f0a10c85d2e4a2ad1784bce9cf81972810332b82ba5b888a523a1",
    bytes: 2_660,
  },
};
/** The proposed byte budgets of each compact tool as the request carries it, and of the three together (#6504). */
const COMPACT_BUDGETS: Record<string, number> = {
  "mcp__brain-ui__show_block": 13_000,
  "mcp__brain-ui__ask_user_form": 4_500,
  "mcp__brain-ui__ask_user_list": 2_000,
};
const COMPACT_TOTAL_BUDGET = 19_000;
const COMPACT_DESCRIPTIONS: Record<string, string> = {
  "mcp__brain-ui__show_block": COMPACT_SHOW_BLOCK_DESCRIPTION,
  "mcp__brain-ui__ask_user_form": COMPACT_ASK_USER_FORM_DESCRIPTION,
  "mcp__brain-ui__ask_user_list": COMPACT_ASK_USER_LIST_DESCRIPTION,
};
/** The three tools in one request, by name, as the request serialises each. */
function bridgeTools(exchange: SurfaceExchange): Record<string, string> {
  const tools = body(exchange as Exchange).tools as { name: string }[];
  return Object.fromEntries(
    Object.keys(ORIGINAL_BRIDGE_TOOLS).map((name) => {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool, `LISTED ${name}`).toBeDefined();
      return [name, JSON.stringify(tool)];
    }),
  );
}
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

test("a chat created before the compact bridge schemas keeps its original show_block, ask_user_form and ask_user_list bytes on every turn (#6504)", () => {
  const requests = mainRequests(captures.legacy!);
  expect(requests.length, "EVERY_TURN_CAPTURED").toBe(3);
  for (const exchange of requests)
    for (const [name, tool] of Object.entries(bridgeTools(exchange)))
      expect(
        { sha256: sha256(tool), bytes: Buffer.byteLength(tool) },
        `ORIGINAL_BYTES_KEPT ${name} ${exchange.turn}`,
      ).toEqual(ORIGINAL_BRIDGE_TOOLS[name]!);
});

test("a new chat lists the compact bridge schemas on every turn, each whole and within its budget (#6504)", () => {
  const requests = mainRequests(captures.plain!);
  const opening = bridgeTools(requests[0]!);
  let total = 0;
  for (const [name, tool] of Object.entries(opening)) {
    const bytes = Buffer.byteLength(tool);
    total += bytes;
    expect(bytes, `WITHIN_BUDGET ${name}`).toBeLessThanOrEqual(COMPACT_BUDGETS[name]!);
    expect(bytes, `SMALLER_THAN_ORIGINAL ${name}`).toBeLessThan(ORIGINAL_BRIDGE_TOOLS[name]!.bytes);
    // Not cut at the runtime's description limit, as the original show_block's is.
    expect(JSON.parse(tool).description, `DESCRIPTION_WHOLE ${name}`).toBe(
      COMPACT_DESCRIPTIONS[name]!,
    );
  }
  expect(total, "WITHIN_TOTAL_BUDGET").toBeLessThanOrEqual(COMPACT_TOTAL_BUDGET);
  // A resumed turn of the same chat lists the very same bytes.
  for (const exchange of requests.slice(1))
    expect(bridgeTools(exchange), `COMPACT_KEPT_ON_RESUME ${exchange.turn}`).toEqual(opening);
});
