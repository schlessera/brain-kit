import { createHash } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import {
  editFrontmatter,
  parseFrontmatter,
  splitFrontmatterBlock,
  topLevelBlocks,
} from "@schlessera/brain/module";

export class Refusal extends Error {
  readonly path?: string;
  readonly recovery?: string;
  constructor(reason: string, path?: string, recovery?: string) {
    super(reason);
    if (path !== undefined) this.path = path;
    if (recovery !== undefined) this.recovery = recovery;
  }
}
export function requireFact(
  condition: unknown,
  reason: string,
  path?: string,
  recovery?: string,
): asserts condition {
  if (!condition) throw new Refusal(reason, path, recovery);
}
export const invalidSource = (path: string) =>
  new Refusal(
    "invalid-source",
    path,
    "Run `brain validate` to inspect and fix " + path + " before previewing again.",
  );

const key = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(100);
const text = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .regex(/^[^\p{Cc}<>|\[\]]+$/u);
const base = { id: key, opportunity: key, on: z.iso.date() };
const booking = {
  ...base,
  roundId: key,
  round: text,
  format: text,
  startsAt: z.iso.datetime({ offset: true, precision: 0 }),
  timeZone: z.string().regex(/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/),
  contact: z.strictObject({ name: text, role: text, details: text.nullish() }),
};
export const eventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...booking, kind: z.literal("scheduled") }),
  z.strictObject({ ...booking, kind: z.literal("rebooked") }),
  z.strictObject({
    ...base,
    kind: z.literal("cancelled"),
    roundId: key,
    reason: text,
    resumeStage: z.enum(["researching", "applied", "screening"]),
  }),
  z.strictObject({
    ...base,
    kind: z.literal("offer"),
    nextStep: text.nullable(),
    deadline: z.iso.date().nullable(),
  }),
  z.strictObject({ ...base, kind: z.literal("closed"), reason: text }),
]);
type Event = z.infer<typeof eventSchema>;
function parse(raw: string, path: string) {
  try {
    return parseFrontmatter(raw, { dataOnly: true }).data;
  } catch {
    throw invalidSource(path);
  }
}
function splitBlock(raw: string, path: string) {
  try {
    return splitFrontmatterBlock(raw);
  } catch {
    throw invalidSource(path);
  }
}
export function updateFields(raw: string, fields: Record<string, string | null>, path?: string) {
  const result = editFrontmatter(raw, fields);
  requireFact(result !== null, "unsupported-frontmatter", path);
  return result;
}
const day = (x: unknown) => (x instanceof Date ? x.toISOString().slice(0, 10) : x);
function optionalDeadline(value: unknown, path?: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = z.iso.date().safeParse(day(value));
  requireFact(parsed.success, "invalid-deadline", path);
  return parsed.data;
}
function optionalNextStep(value: unknown, path?: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  requireFact(
    typeof value === "string" && /^[^\p{Cc}<>|\[\]]*$/u.test(value),
    "invalid-next-step",
    path,
  );
  return value.trim() === "" ? undefined : value;
}
export function activeDocument(raw: string, on: string | null, type?: string, path?: string) {
  if (type !== "index")
    requireFact(!/<!-- \/?brain:generated:/.test(raw), "generated-content", path);
  const data = parse(raw, path ?? "");
  const created = z.iso.date().safeParse(day(data.created));
  const updated = z.iso.date().safeParse(day(data.updated));
  const activeStatus =
    data.status === undefined ||
    data.status === null ||
    data.status === "" ||
    data.status === "active";
  requireFact(
    activeStatus &&
      (!type || data.type === type) &&
      created.success &&
      updated.success &&
      created.data <= updated.data &&
      (!on || updated.data <= on),
    "invalid-document",
    path,
  );
  optionalDeadline(data.deadline, path);
  return data;
}

// Match the local day as well as the clock. Equal clock readings can be a day apart.
function instant(startsAt: string, zone: string, path?: string) {
  requireFact(
    booking.startsAt.safeParse(startsAt).success && booking.timeZone.safeParse(zone).success,
    "invalid-clock",
    path,
  );
  const time = Date.parse(startsAt);
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(time);
    const local = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    requireFact(
      `${local.year}-${local.month}-${local.day}T${local.hour}:${local.minute}:${local.second}` ===
        startsAt.slice(0, 19),
      "invalid-clock",
      path,
    );
  } catch {
    throw new Refusal("invalid-clock", path);
  }
  return time;
}
const eol = (raw: string) => (raw.includes("\r\n") ? "\r\n" : "\n");
function append(raw: string, block: string) {
  return (
    raw +
    (raw.endsWith("\n") ? "" : eol(raw)) +
    eol(raw) +
    (block + "\n").replaceAll("\n", eol(raw))
  );
}

// Only real, unambiguous top-level sections can be edited. A fenced example is inert.
function section(raw: string, title: string, path: string) {
  const { frontmatter, body } = splitBlock(raw, path);
  const headings = topLevelBlocks(body).filter((block) => block.type === "heading");
  const matches = headings.filter(
    (block) =>
      body.slice(block.start, block.end).trim().toLowerCase() === "## " + title.toLowerCase(),
  );
  requireFact(matches.length < 2, "duplicate-section", path);
  const heading = matches[0];
  if (!heading) return null;
  const end = headings.find((item) => item.start > heading.start)?.start ?? body.length;
  const content = body.slice(heading.end, end).trimEnd();
  const start = frontmatter.length + heading.end;
  return { start, end: start + content.length, content };
}

function addLine(raw: string, title: string, line: string, path: string) {
  const target = section(raw, title, path);
  const after = target
    ? raw.slice(0, target.end) + eol(raw) + line + raw.slice(target.end)
    : append(raw, "## " + title + "\n\n" + line);
  const updated = section(after, title, path);
  // An unclosed fence can swallow a new heading or a new row under an existing one.
  requireFact(
    updated?.content.replaceAll("\r\n", "\n").endsWith(line) &&
      topLevelBlocks(updated.content).at(-1)?.type !== "code",
    "invalid-section",
    path,
  );
  return after;
}
function contact(raw: string, c: Extract<Event, { kind: "scheduled" }>["contact"], path: string) {
  const target = section(raw, "Contacts", path);
  const row = "| " + [c.name, c.role, "Interview", c.details ?? "unknown"].join(" | ") + " |";
  if (!target)
    return addLine(
      raw,
      "Contacts",
      "| Name | Role | Relationship | Notes |\n| --- | --- | --- | --- |\n" + row,
      path,
    );
  const tableLines: Array<{ text: string; start: number; end: number }> = [];
  let pos = 0;
  while (pos <= target.content.length) {
    const nl = target.content.indexOf("\n", pos);
    const lineEnd = nl === -1 ? target.content.length : nl;
    const textEnd = lineEnd > pos && target.content[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
    tableLines.push({
      text: target.content.slice(pos, textEnd),
      start: target.start + pos,
      end: target.start + textEnd,
    });
    if (nl === -1) break;
    pos = nl + 1;
  }
  while (tableLines.length && tableLines[0].text.trim() === "") tableLines.shift();
  const split = (line: string) =>
    line
      .split("|")
      .slice(1, -1)
      .map((field) => field.trim());
  requireFact(
    tableLines.length >= 2 &&
      tableLines.every(
        ({ text: line }) => line.startsWith("|") && line.endsWith("|") && split(line).length === 4,
      ) &&
      split(tableLines[0].text).join(",") === "Name,Role,Relationship,Notes" &&
      split(tableLines[1].text).every((col) => /^:?-{3,}:?$/.test(col)),
    "invalid-contacts",
    path,
  );
  const matched = tableLines
    .slice(2)
    .map((entry) => ({ ...entry, fields: split(entry.text) }))
    .filter(({ fields }) => fields[0] === c.name);
  if (!matched.length) return addLine(raw, "Contacts", row, path);
  if (matched.length !== 1 || matched[0].fields[1] !== c.role) {
    throw new Refusal(
      "conflicting-contact",
      path,
      `Fix the duplicate or mismatched contact row in ${path} before previewing again.`,
    );
  }
  if (!c.details || matched[0].fields[3] === c.details) return raw;
  const existingNote = matched[0].fields[3];
  if (existingNote === "" || existingNote === "unknown") {
    const lineText = matched[0].text;
    const closingPipe = lineText.length - 1;
    const notesPipe = lineText.lastIndexOf("|", closingPipe - 1);
    const rawNotes = lineText.slice(notesPipe + 1, closingPipe);
    const padMatch = /^([ \t]*)unknown([ \t]*)$/.exec(rawNotes);
    const nextNotes = padMatch ? padMatch[1] + c.details + padMatch[2] : " " + c.details + " ";
    const nextLine = lineText.slice(0, notesPipe + 1) + nextNotes + lineText.slice(closingPipe);
    return raw.slice(0, matched[0].start) + nextLine + raw.slice(matched[0].end);
  }
  throw new Refusal(
    "conflicting-contact",
    path,
    `Omit \`contact.details\` to keep the existing Notes, or edit the contact row in ${path} before previewing again.`,
  );
}

const callClockPattern =
  /, (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})) \(([^()]+)\); /g;
const callLooseClockPattern = /, (\S+) \(([^()]+)\); /g;

type Call = { id: string; description: string; time: number; date: string };
function callsIn(prep: string, prepPath: string): Call[] {
  const block = section(prep, "Upcoming calls", prepPath);
  if (!block || block.content.trim() === "No scheduled calls.") return [];
  const calls = block.content
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const bullet = /^- \[([a-z0-9-]+)\] (.+)$/.exec(line);
      requireFact(bullet && key.safeParse(bullet[1]).success, "invalid-calls", prepPath);
      const [, id, description] = bullet;
      const strict = [...description.matchAll(callClockPattern)];
      let chosen: RegExpMatchArray | undefined;
      if (strict.length === 1) {
        chosen = strict[0];
      } else if (strict.length === 0) {
        const loose = [...description.matchAll(callLooseClockPattern)];
        if (loose.length === 1) chosen = loose[0];
      }
      requireFact(chosen && chosen.index !== undefined, "invalid-calls", prepPath);
      const before = description.slice(0, chosen.index);
      const format = description.slice(chosen.index + chosen[0].length);
      const withIdx = before.indexOf(" with ");
      requireFact(
        withIdx > 0 &&
          text.safeParse(before.slice(0, withIdx)).success &&
          text.safeParse(before.slice(withIdx + " with ".length)).success &&
          text.safeParse(chosen[1]).success &&
          text.safeParse(chosen[2]).success &&
          text.safeParse(format).success,
        "invalid-calls",
        prepPath,
      );
      return {
        id,
        description,
        time: instant(chosen[1], chosen[2], prepPath),
        date: chosen[1].slice(0, 10),
      };
    });
  requireFact(new Set(calls.map((c) => c.id)).size === calls.length, "ambiguous-round", prepPath);
  return calls;
}

function aliasKeys(aliases: unknown): string[] {
  if (!Array.isArray(aliases)) return [];
  return aliases.map((alias) => String(alias).toLowerCase().trim()).filter(Boolean);
}

function projectFocus(
  raw: string,
  link: string,
  slug: string,
  statusAliases: readonly string[],
  previous: unknown,
  next: string | null,
  on: string,
  focusPath: string,
) {
  const { frontmatter, body } = splitBlock(raw, focusPath);
  const directory = link.slice(2, -"/status]]".length);
  const directoryStatus = directory + "/status";
  const focusDir = posix.dirname(focusPath) === "." ? "" : posix.dirname(focusPath);
  const exactTargets = new Set([directory, directoryStatus]);
  const aliasSet = new Set(statusAliases);
  const stripMdSlash = (target: string) => target.replace(/(?:\.md|\/)+$/g, "");
  const isOpportunitySuffix = (target: string) =>
    (target === slug ||
      target === slug + "/status" ||
      target.endsWith("/" + slug) ||
      target.endsWith("/" + slug + "/status")) &&
    (directory === target ||
      directory.endsWith("/" + target) ||
      directoryStatus === target ||
      directoryStatus.endsWith("/" + target));
  const hasScheme = (target: string) =>
    target.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target);
  const resolveRelative = (target: string) => {
    const resolved = stripMdSlash(
      posix.normalize(focusDir ? posix.join(focusDir, target) : target),
    );
    return resolved === ".." || resolved.startsWith("../") ? null : resolved;
  };
  const unsupportedRefusal = () =>
    new Refusal(
      "unsupported-focus",
      focusPath,
      `Use the full path \`- ${link} — Awaiting next steps\` for ${slug} (or full paths for unrelated links) in ${focusPath} and preview again.`,
    );
  // Match only links that can refer to this opportunity: exact full wiki links,
  // segment suffixes of D or D/status containing the slug, focus-relative paths,
  // status.md frontmatter aliases, and Markdown paths resolving from focusDir or root.
  const fullMatches: string[] = [];
  const unsupportedMatches: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    for (const match of line.matchAll(/\[\[([^\]#|]+)(?:[#|][^\]]*)?\]\]/g)) {
      const rawTarget = match[1].trim();
      if (!rawTarget || hasScheme(rawTarget)) continue;
      if (rawTarget.startsWith("./") || rawTarget.startsWith("../")) {
        const resolved = resolveRelative(rawTarget);
        if (resolved !== null && exactTargets.has(resolved)) unsupportedMatches.push(line);
        continue;
      }
      if (aliasSet.has(rawTarget.toLowerCase())) {
        unsupportedMatches.push(line);
        continue;
      }
      if (rawTarget.startsWith("/")) {
        const fromRoot = stripMdSlash(posix.normalize(rawTarget.replace(/^\/+/, "")));
        if (exactTargets.has(fromRoot)) unsupportedMatches.push(line);
        continue;
      }
      const target = stripMdSlash(rawTarget);
      if (exactTargets.has(target)) fullMatches.push(line);
      else if (isOpportunitySuffix(target)) unsupportedMatches.push(line);
    }
    for (const match of line.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      let dest = match[1].trim();
      if (dest.startsWith("<")) {
        const end = dest.indexOf(">");
        dest = end === -1 ? "" : dest.slice(1, end).trim();
      } else {
        dest = dest.split(/\s+/)[0] ?? "";
      }
      if (!dest || dest.startsWith("#") || hasScheme(dest)) continue;
      const withoutQuery = dest.replace(/[?#].*$/, "");
      if (!withoutQuery) continue;
      let decoded: string;
      try {
        decoded = decodeURIComponent(withoutQuery);
      } catch {
        continue;
      }
      const fromFocus = resolveRelative(decoded);
      const fromRoot = stripMdSlash(posix.normalize(decoded.replace(/^\/+/, "")));
      const rootSafe = fromRoot !== ".." && !fromRoot.startsWith("../");
      if (
        (fromFocus !== null && exactTargets.has(fromFocus)) ||
        (rootSafe && exactTargets.has(fromRoot))
      )
        unsupportedMatches.push(line);
    }
  }
  if (fullMatches.length > 1 || (fullMatches.length === 1 && unsupportedMatches.length > 0))
    throw new Refusal("ambiguous-focus", focusPath);
  if (unsupportedMatches.length > 0) throw unsupportedRefusal();
  if (fullMatches.length === 0) {
    if (next === null) return raw;
    throw new Refusal(
      "unlinked-focus",
      focusPath,
      `Add \`- ${link} — Awaiting next steps\` to ${focusPath} and preview again.`,
    );
  }
  const line = fullMatches[0];
  const prefix = "- " + link + " — ";
  const old = line.slice(prefix.length);
  const start = body.indexOf(line);
  const inList = topLevelBlocks(body).some(
    (b) => b.type === "list" && b.start <= start && b.end >= start + line.length,
  );
  if (!(
    inList &&
    line.startsWith(prefix) &&
    (old === previous ||
      /^(?:waiting to hear back|awaiting next steps|offer received, next step unknown)\.?$/i.test(
        old,
      ))
  ))
    throw unsupportedRefusal();
  const after =
    frontmatter +
    body.slice(0, start) +
    (next ? prefix + next : "") +
    body.slice(start + line.length);
  return after === raw ? raw : updateFields(after, { updated: on }, focusPath);
}

export function project(event: Event, prefix: string, focus: string, files: Map<string, string>) {
  const statusPath = prefix + "status.md",
    prepPath = prefix + "interview-prep.md";
  let status = files.get(statusPath)!;
  const hash = createHash("sha256").update(JSON.stringify(event)).digest("hex");
  const marker = "<!-- jobs-event " + event.id + " ";
  const stamp = marker + hash + " -->";
  const seen = status.split(/\r?\n/).filter((line) => line.includes(marker));
  const before = activeDocument(status, seen.length ? null : event.on, "opportunity", statusPath);
  if (seen.length) {
    requireFact(seen.length === 1 && seen[0].endsWith(stamp), "event-id-conflict", statusPath);
    return false;
  }
  requireFact(
    ["applied", "researching", "screening", "interviewing", "offer"].includes(before.stage),
    "invalid-stage",
    statusPath,
  );
  const beforeNextStep = optionalNextStep(before.next_step, statusPath);
  const beforeDeadline = optionalDeadline(before.deadline, statusPath);
  const { on, kind } = event;
  const closing = kind === "closed" || kind === "offer";
  const statusLink = "[[" + prefix + "status]]",
    researchLink = "[[" + prefix + "research]]",
    prepLink = "[[" + prefix + "interview-prep]]";
  let prep = files.get(prepPath);
  const calls = prep ? callsIn(prep, prepPath) : [];
  if (prep !== undefined) {
    const data = activeDocument(prep, on, "opportunity", prepPath);
    requireFact(!section(prep, "The call", prepPath), "unsupported-call", prepPath);
    requireFact(
      optionalDeadline(data.deadline, prepPath) === calls[0]?.date,
      "inconsistent-prep",
      prepPath,
    );
  }
  if (calls.length)
    requireFact(
      before.stage === "interviewing" &&
        beforeNextStep === calls[0].description &&
        beforeDeadline === calls[0].date,
      "inconsistent-status",
      statusPath,
    );
  if (!closing) {
    if (before.stage === "offer") {
      throw new Refusal(
        "offer-stage",
        statusPath,
        `Correct \`stage\` in ${statusPath} first if interviews have resumed, then preview again.`,
      );
    }
    if (!calls.length) {
      const untrackedRecovery = `Record the known round under \`## Upcoming calls\` in ${prepPath} and match \`next_step\` and \`deadline\` in ${statusPath}, or correct \`stage\` if no call is outstanding, then preview again.`;
      if (before.stage === "interviewing")
        throw new Refusal("untracked-round", statusPath, untrackedRecovery);
      if (beforeDeadline !== undefined) {
        if (kind === "scheduled") {
          throw new Refusal(
            "existing-deadline",
            statusPath,
            `If the existing task is still due, move it and its deadline to another Markdown file in ${prefix} and clear \`deadline\` in ${statusPath}; if finished, note it in \`## Timeline\` and clear \`deadline\`; if it is a call, record it as a tracked round under \`## Upcoming calls\` in ${prepPath} first.`,
          );
        }
        throw new Refusal("untracked-round", statusPath, untrackedRecovery);
      }
    }
  }
  const retired: string[] = [];
  let description: string;
  if (kind === "scheduled" || kind === "rebooked" || kind === "cancelled") {
    const prior = calls.findIndex((c) => c.id === event.roundId);
    requireFact(kind === "scheduled" ? prior === -1 : prior !== -1, "unknown-or-duplicate-round");
    if (prior !== -1) {
      const [removed] = calls.splice(prior, 1);
      retired.push("- " + on + " " + kind + " [" + removed.id + "] " + removed.description);
    }
    if (kind === "cancelled") description = event.reason;
    else {
      const time = instant(event.startsAt, event.timeZone);
      requireFact(event.startsAt.slice(0, 10) >= on, "past-call");
      description = `${event.round} with ${event.contact.name}, ${event.startsAt} (${event.timeZone}); ${event.format}`;
      calls.push({ id: event.roundId, description, time, date: event.startsAt.slice(0, 10) });
      status = contact(status, event.contact, statusPath);
    }
    // Archive any other tracked call dated before `on` neutrally so multi-round
    // progression continues without inventing an outcome. Same-day calls stay upcoming.
    for (let i = calls.length - 1; i >= 0; i--) {
      if (calls[i].date < on) {
        const [passed] = calls.splice(i, 1);
        retired.push(
          "- " +
            on +
            " passed [" +
            passed.id +
            "] " +
            passed.description +
            " (outcome not recorded)",
        );
      }
    }
  } else {
    for (const removed of calls.splice(0))
      retired.push("- " + on + " " + kind + " [" + removed.id + "] " + removed.description);
    if (kind === "offer") {
      requireFact(
        !event.deadline || (event.nextStep && event.deadline >= on),
        "missing-offer-step",
      );
      description = event.nextStep ?? "Offer received, next step unknown";
    } else description = event.reason;
  }
  calls.sort((a, b) => a.time - b.time);
  requireFact(!calls.some((c, i) => i > 0 && c.time === calls[i - 1].time), "ambiguous-next-call");
  const next = calls[0]?.description ?? (kind === "offer" ? event.nextStep : null);
  const deadline = calls[0]?.date ?? (kind === "offer" ? event.deadline : null);
  const stage = closing
    ? kind
    : kind === "cancelled" && !calls.length
      ? event.resumeStage
      : "interviewing";
  const round = "roundId" in event ? " [" + event.roundId + "]" : "";
  status = addLine(
    status,
    "Timeline",
    `- ${on}: ${kind}${round} — ${description}. Previous step: ${beforeNextStep ?? "none"}, deadline: ${beforeDeadline ?? "none"}. ${stamp}`,
    statusPath,
  );
  if (retired.length || calls.length) {
    prep ??= [
      "---",
      "type: opportunity",
      "title: Interview preparation",
      "created: " + on,
      "updated: " + on,
      "status: active",
      "tags: [job-search, interview-prep]",
      "relevance: primary",
      "---",
      "",
    ].join("\n");
    const block = section(prep, "Upcoming calls", prepPath);
    const active =
      calls.map((c) => "- [" + c.id + "] " + c.description).join("\n") || "No scheduled calls.";
    if (block)
      prep =
        prep.slice(0, block.start) +
        eol(prep).repeat(2) +
        active.replaceAll("\n", eol(prep)) +
        prep.slice(block.end);
    else if (calls.length) prep = addLine(prep, "Upcoming calls", active, prepPath);
    requireFact(
      JSON.stringify(callsIn(prep, prepPath)) === JSON.stringify(calls),
      "invalid-calls",
      prepPath,
    );
    for (const line of retired) prep = addLine(prep, "Previous calls", line, prepPath);
    if (calls.length) {
      const related = files.has(prefix + "research.md") ? [statusLink, researchLink] : [statusLink];
      for (const link of related)
        if (!prep.includes(link)) prep = addLine(prep, "Related", link, prepPath);
      if (!status.includes(prepLink))
        status = addLine(status, "Related Files", prepLink, statusPath);
    }
    files.set(
      prepPath,
      updateFields(prep, { deadline: calls[0]?.date ?? null, updated: on }, prepPath),
    );
  }
  if (closing)
    for (const [path, raw] of files) {
      if (!path.startsWith(prefix) || path === statusPath || path === prepPath) continue;
      const data = parse(raw, path);
      if (
        data.status === "archived" ||
        data.deadline === undefined ||
        data.deadline === null ||
        data.deadline === ""
      )
        continue;
      requireFact(!/<!-- \/?brain:generated:/.test(raw), "generated-content", path);
      const created = z.iso.date().safeParse(day(data.created));
      const updated = z.iso.date().safeParse(day(data.updated));
      requireFact(
        created.success && updated.success && created.data <= updated.data && updated.data <= on,
        "invalid-document",
        path,
      );
      const prevDeadline = optionalDeadline(data.deadline, path)!;
      const history =
        "Previous deadline " + prevDeadline + " retired on " + on + " (" + kind + ").";
      files.set(path, append(updateFields(raw, { deadline: null, updated: on }, path), history));
    }
  const focusDoc = files.get(focus)!;
  activeDocument(focusDoc, on, undefined, focus);
  files.set(
    focus,
    projectFocus(
      focusDoc,
      statusLink,
      event.opportunity,
      aliasKeys(before.aliases),
      beforeNextStep,
      kind === "offer" ? description : next,
      on,
      focus,
    ),
  );
  files.set(
    statusPath,
    updateFields(
      status,
      {
        stage,
        next_step: next,
        deadline,
        updated: on,
        ...(kind === "closed" ? { relevance: "historical", closed_reason: event.reason } : {}),
      },
      statusPath,
    ),
  );
  return true;
}
