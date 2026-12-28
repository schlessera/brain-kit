import { createHash } from "node:crypto";
import { z } from "zod";
import {
  editFrontmatter,
  parseFrontmatter,
  splitFrontmatterBlock,
  topLevelBlocks,
} from "@schlessera/brain/module";

export class Refusal extends Error {}
export function requireFact(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Refusal(reason);
}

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
const parse = (raw: string) => parseFrontmatter(raw, { dataOnly: true }).data;
export function updateFields(raw: string, fields: Record<string, string | null>) {
  const result = editFrontmatter(raw, fields);
  requireFact(result !== null, "unsupported-frontmatter");
  return result;
}
const day = (x: unknown) => (x instanceof Date ? x.toISOString().slice(0, 10) : x);
export function activeDocument(raw: string, on: string | null, type?: string) {
  if (type !== "index") requireFact(!/<!-- \/?brain:generated:/.test(raw), "generated-content");
  const data = parse(raw);
  const created = z.iso.date().safeParse(day(data.created));
  const updated = z.iso.date().safeParse(day(data.updated));
  requireFact(
    data.status === "active" &&
      (!type || data.type === type) &&
      created.success &&
      updated.success &&
      created.data <= updated.data &&
      (!on || updated.data <= on),
    "invalid-document",
  );
  requireFact(
    data.deadline === undefined || z.iso.date().safeParse(day(data.deadline)).success,
    "invalid-deadline",
  );
  return data;
}

// Match the local day as well as the clock. Equal clock readings can be a day apart.
function instant(startsAt: string, zone: string) {
  requireFact(
    booking.startsAt.safeParse(startsAt).success && booking.timeZone.safeParse(zone).success,
    "invalid-clock",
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
    );
  } catch {
    throw new Refusal("invalid-clock");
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
function section(raw: string, title: string) {
  const { frontmatter, body } = splitFrontmatterBlock(raw);
  const headings = topLevelBlocks(body).filter((block) => block.type === "heading");
  const matches = headings.filter(
    (block) =>
      body.slice(block.start, block.end).trim().toLowerCase() === "## " + title.toLowerCase(),
  );
  requireFact(matches.length < 2, "duplicate-section");
  const heading = matches[0];
  if (!heading) return null;
  const end = headings.find((item) => item.start > heading.start)?.start ?? body.length;
  const content = body.slice(heading.end, end).trimEnd();
  const start = frontmatter.length + heading.end;
  return { start, end: start + content.length, content };
}

function addLine(raw: string, title: string, line: string) {
  const target = section(raw, title);
  const after = target
    ? raw.slice(0, target.end) + eol(raw) + line + raw.slice(target.end)
    : append(raw, "## " + title + "\n\n" + line);
  const updated = section(after, title);
  // An unclosed fence can swallow a new heading or a new row under an existing one.
  requireFact(
    updated?.content.replaceAll("\r\n", "\n").endsWith(line) &&
      topLevelBlocks(updated.content).at(-1)?.type !== "code",
    "invalid-section",
  );
  return after;
}
function contact(raw: string, c: Extract<Event, { kind: "scheduled" }>["contact"]) {
  const target = section(raw, "Contacts");
  const row = "| " + [c.name, c.role, "Interview", c.details ?? "unknown"].join(" | ") + " |";
  if (!target)
    return addLine(
      raw,
      "Contacts",
      "| Name | Role | Relationship | Notes |\n| --- | --- | --- | --- |\n" + row,
    );
  const lines = target.content.trim().split(/\r?\n/);
  const split = (line: string) =>
    line
      .split("|")
      .slice(1, -1)
      .map((field) => field.trim());
  requireFact(
    lines.length >= 2 &&
      lines.every(
        (line) => line.startsWith("|") && line.endsWith("|") && split(line).length === 4,
      ) &&
      split(lines[0]).join(",") === "Name,Role,Relationship,Notes" &&
      split(lines[1]).every((col) => /^:?-{3,}:?$/.test(col)),
    "invalid-contacts",
  );
  const matched = lines
    .slice(2)
    .map(split)
    .filter(([name]) => name === c.name);
  if (!matched.length) return addLine(raw, "Contacts", row);
  requireFact(
    matched.length === 1 && matched[0][1] === c.role && (!c.details || matched[0][3] === c.details),
    "conflicting-contact",
  );
  return raw;
}

type Call = { id: string; description: string; time: number; date: string };
function callsIn(prep: string): Call[] {
  const block = section(prep, "Upcoming calls");
  if (!block || block.content.trim() === "No scheduled calls.") return [];
  const calls = block.content
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const match = /^- \[([a-z0-9-]+)\] ((.+) with (.+), (\S+) \(([^()]+)\); (.+))$/.exec(line);
      requireFact(
        match &&
          key.safeParse(match[1]).success &&
          match.slice(3).every((value) => text.safeParse(value).success),
        "invalid-calls",
      );
      return {
        id: match[1],
        description: match[2],
        time: instant(match[5], match[6]),
        date: match[5].slice(0, 10),
      };
    });
  requireFact(new Set(calls.map((c) => c.id)).size === calls.length, "ambiguous-round");
  return calls;
}

function projectFocus(
  raw: string,
  link: string,
  previous: unknown,
  next: string | null,
  on: string,
) {
  const { frontmatter, body } = splitFrontmatterBlock(raw);
  const directory = link.slice(2, -"/status]]".length);
  // Count aliases, anchored links and directory links before checking the editable form.
  const lines = body.split(/\r?\n/).flatMap((line) =>
    [...line.matchAll(/\[\[([^\]#|]+)(?:[#|][^\]]*)?\]\]/g)]
      .filter((match) => {
        const path = match[1].trim().replace(/(?:\.md|\/)$/, "");
        return path === directory || path === directory + "/status";
      })
      .map(() => line),
  );
  requireFact(lines.length === 1, "ambiguous-focus");
  const line = lines[0];
  const prefix = "- " + link + " — ";
  const old = line.slice(prefix.length);
  const start = body.indexOf(line);
  const inList = topLevelBlocks(body).some(
    (b) => b.type === "list" && b.start <= start && b.end >= start + line.length,
  );
  requireFact(
    inList &&
      line.startsWith(prefix) &&
      (old === previous ||
        /^(?:waiting to hear back|awaiting next steps|offer received, next step unknown)\.?$/i.test(
          old,
        )),
    "unsupported-focus",
  );
  const after =
    frontmatter +
    body.slice(0, start) +
    (next ? prefix + next : "") +
    body.slice(start + line.length);
  return after === raw ? raw : updateFields(after, { updated: on });
}

export function project(event: Event, prefix: string, focus: string, files: Map<string, string>) {
  const statusPath = prefix + "status.md",
    prepPath = prefix + "interview-prep.md";
  let status = files.get(statusPath)!;
  const hash = createHash("sha256").update(JSON.stringify(event)).digest("hex");
  const marker = "<!-- jobs-event " + event.id + " ";
  const stamp = marker + hash + " -->";
  const seen = status.split(/\r?\n/).filter((line) => line.includes(marker));
  const before = activeDocument(status, seen.length ? null : event.on, "opportunity");
  if (seen.length) {
    requireFact(seen.length === 1 && seen[0].endsWith(stamp), "event-id-conflict");
    return false;
  }
  requireFact(
    ["applied", "researching", "screening", "interviewing", "offer"].includes(before.stage),
    "invalid-stage",
  );
  requireFact(
    before.next_step === undefined ||
      (typeof before.next_step === "string" && /^[^\p{Cc}<>|\[\]]+$/u.test(before.next_step)),
    "invalid-next-step",
  );
  const { on, kind } = event;
  const closing = kind === "closed" || kind === "offer";
  const statusLink = "[[" + prefix + "status]]",
    researchLink = "[[" + prefix + "research]]",
    prepLink = "[[" + prefix + "interview-prep]]";
  let prep = files.get(prepPath);
  const calls = prep ? callsIn(prep) : [];
  if (prep !== undefined) {
    const data = activeDocument(prep, on, "opportunity");
    requireFact(!section(prep, "The call"), "unsupported-call");
    requireFact(day(data.deadline) === calls[0]?.date, "inconsistent-prep");
  }
  if (calls.length)
    requireFact(
      before.stage === "interviewing" &&
        before.next_step === calls[0].description &&
        day(before.deadline) === calls[0].date,
      "inconsistent-status",
    );
  if (!closing)
    requireFact(
      before.stage !== "offer" &&
        (calls.length || (before.stage !== "interviewing" && !before.deadline)),
      "untracked-round",
    );
  const retired: Call[] = [];
  let description: string;
  if (kind === "scheduled" || kind === "rebooked" || kind === "cancelled") {
    const prior = calls.findIndex((c) => c.id === event.roundId);
    requireFact(kind === "scheduled" ? prior === -1 : prior !== -1, "unknown-or-duplicate-round");
    if (prior !== -1) retired.push(...calls.splice(prior, 1));
    if (kind === "cancelled") description = event.reason;
    else {
      const time = instant(event.startsAt, event.timeZone);
      requireFact(event.startsAt.slice(0, 10) >= on, "past-call");
      description = `${event.round} with ${event.contact.name}, ${event.startsAt} (${event.timeZone}); ${event.format}`;
      calls.push({ id: event.roundId, description, time, date: event.startsAt.slice(0, 10) });
      status = contact(status, event.contact);
    }
  } else {
    retired.push(...calls.splice(0));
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
  requireFact(
    calls.every((call) => call.date >= on),
    "past-call",
  );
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
    `- ${on}: ${kind}${round} — ${description}. Previous step: ${before.next_step ?? "none"}, deadline: ${day(before.deadline) ?? "none"}. ${stamp}`,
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
    const block = section(prep, "Upcoming calls");
    const active =
      calls.map((c) => "- [" + c.id + "] " + c.description).join("\n") || "No scheduled calls.";
    if (block)
      prep =
        prep.slice(0, block.start) +
        eol(prep).repeat(2) +
        active.replaceAll("\n", eol(prep)) +
        prep.slice(block.end);
    else if (calls.length) prep = addLine(prep, "Upcoming calls", active);
    requireFact(JSON.stringify(callsIn(prep)) === JSON.stringify(calls), "invalid-calls");
    for (const call of retired)
      prep = addLine(
        prep,
        "Previous calls",
        "- " + on + " " + kind + " [" + call.id + "] " + call.description,
      );
    if (calls.length) {
      for (const link of [statusLink, researchLink])
        if (!prep.includes(link)) prep = addLine(prep, "Related", link);
      if (!status.includes(prepLink)) status = addLine(status, "Related Files", prepLink);
    }
    files.set(prepPath, updateFields(prep, { deadline: calls[0]?.date ?? null, updated: on }));
  }
  if (closing)
    for (const [path, raw] of files) {
      if (!path.startsWith(prefix) || path === statusPath || path === prepPath) continue;
      const data = parse(raw);
      if (data.deadline === undefined || data.type !== "opportunity") continue;
      activeDocument(raw, on, "opportunity");
      const history =
        "Previous deadline " + day(data.deadline) + " retired on " + on + " (" + kind + ").";
      files.set(path, append(updateFields(raw, { deadline: null, updated: on }), history));
    }
  const focusDoc = files.get(focus)!;
  activeDocument(focusDoc, on);
  files.set(
    focus,
    projectFocus(focusDoc, statusLink, before.next_step, kind === "offer" ? description : next, on),
  );
  files.set(
    statusPath,
    updateFields(status, {
      stage,
      next_step: next,
      deadline,
      updated: on,
      ...(kind === "closed" ? { relevance: "historical", closed_reason: event.reason } : {}),
    }),
  );
  return true;
}
