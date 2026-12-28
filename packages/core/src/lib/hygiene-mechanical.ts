import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { parseFrontmatter } from "@schlessera/brain-common/internal/frontmatter";
import { frontmatterBlock } from "@schlessera/brain-common/internal/frontmatter-block";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, posix } from "node:path";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { AuditDoc } from "./auditor.js";
import { configurationRoot } from "./config.js";
import type { BrainContext } from "./context.js";
import { editFrontmatter } from "./frontmatter-edit.js";
import {
  HYGIENE_DIR,
  indexTableLag,
  replaceIfUnchanged,
  type HygieneCandidate,
} from "./hygiene.js";
import { renderRegistry } from "./index-registry.js";
import { getMarkdownFiles } from "./indexer.js";
import { safeResolve } from "./safe-path.js";
import { isIsoDate } from "./iso-date.js";
import { VALID_STATUSES } from "./types.js";

function dateField(block: string, field: "created" | "updated") {
  const value = new RegExp(
    "^" + field + ":[ \\t]*(['\"]?)(\\d{4}-\\d{2}-\\d{2})\\1(?:[ \\t]+#.*)?[ \\t]*$",
    "m",
  ).exec(block)?.[2];
  return value && isIsoDate(value) ? value : null;
}
function read(root: string, path: string) {
  const full = safeResolve(root, path);
  if (full !== join(root, path)) throw new Error("unsafe path");
  const stat = lstatSync(full, { bigint: true });
  if (!stat.isFile()) throw new Error("not a file");
  const bytes = readFileSync(full);
  const raw = bytes.toString("utf8");
  if (!Buffer.from(raw).equals(bytes)) throw new Error("invalid encoding");
  return {
    path,
    full,
    raw,
    mtime: String(stat.mtimeNs),
    day: stat.mtime.toISOString().slice(0, 10),
  };
}
type Source = ReturnType<typeof read>;
type Doc = Source & { doc: AuditDoc; created: string; updated: string; offset: number };
type Patch = { source: Doc; after: string; fix: string; details: Doc[] };
const parser = unified().use(remarkParse).use(remarkGfm);
const validStatus = (value: unknown) => VALID_STATUSES.some((status) => status === value);

// One unsupported row refuses the whole table. Only top-level GFM tables participate.
function tablePatch(
  index: Doc,
  docs: Map<string, Doc>,
  today: string,
  detected: boolean,
): Patch | string | null {
  const body = index.raw.slice(index.offset);
  const tables = parser.parse(body).children.filter((node) => node.type === "table");
  const seen = new Set<string>();
  const details: Doc[] = [];
  const edits: { start: number; end: number; value: string }[] = [];
  const fixes: string[] = [];
  for (const table of tables) {
    const [header, ...rows] = table.children;
    const cells = (row: typeof header) =>
      row.children.map((cell) => {
        const start = cell.children.at(0)?.position?.start.offset;
        const end = cell.children.at(-1)?.position?.end.offset;
        return start === undefined || end === undefined
          ? null
          : { start, end, text: body.slice(start, end) };
      });
    const columns = cells(header).map((cell) => cell?.text.toLowerCase() ?? "");
    if (
      new Set(columns).size !== columns.length ||
      columns.some((name) => !["link", "title", "status", "updated"].includes(name)) ||
      !["link", "status", "updated"].every((name) => columns.includes(name))
    )
      return "Unknown, duplicate or missing table column";
    for (const row of rows) {
      const values = cells(row);
      const cell = (name: string) => values[columns.indexOf(name)];
      const link = cell("link"),
        status = cell("status"),
        updated = cell("updated");
      if (values.length !== columns.length || !link || !status || !updated)
        return "Malformed or incomplete table row";
      const href = /^\[[^\[\]]+\]\(([^()\s%?#\\:]+\.md)\)$/.exec(link.text)?.[1];
      if (!href || href.startsWith("/") || href.split("/").includes(".."))
        return "Unsupported link, use a literal relative Markdown file";
      const target = posix.join(posix.dirname(index.path), href);
      const detail = docs.get(target);
      if (
        !detail ||
        seen.has(target) ||
        detail === index ||
        detail.doc.type === "index" ||
        target.endsWith("_index.md")
      )
        return "Unknown, excluded or duplicate link target";
      seen.add(target);
      details.push(detail);
      if (
        !isIsoDate(updated.text) ||
        !validStatus(status.text) ||
        status.text === "archived" ||
        !validStatus(detail.doc.status) ||
        detail.updated < detail.created
      )
        return "Invalid or unsupported row or detail fields";
      if (columns.includes("title") && cell("title")?.text !== detail.doc.title)
        return "Title mismatch or multiple divergences";
      if (detail.updated <= updated.text || status.text === detail.doc.status) continue;
      const rendered = renderRegistry(
        { columns: ["status", "updated"] },
        [{ path: target, data: { status: detail.doc.status, updated: detail.updated } }],
        posix.dirname(index.path),
      );
      const [, nextStatus, nextDay] = rendered
        .split("\n")
        .at(-1)!
        .split("|")
        .map((value) => value.trim());
      edits.push({ ...status, value: nextStatus }, { ...updated, value: nextDay });
      fixes.push(target + ": " + status.text + " → " + nextStatus + " (" + nextDay + ")");
    }
  }
  if (!edits.length) return detected ? "No eligible Status divergence" : null;
  if (!detected) return "No corresponding index-lag detection";
  if (today < index.updated) return "Index updated is later than the UTC clock";
  let after = body;
  for (const { start, end, value } of edits.sort((a, b) => b.start - a.start))
    after = after.slice(0, start) + value + after.slice(end);
  const result = editFrontmatter(index.raw.slice(0, index.offset) + after, { updated: today });
  return result
    ? { source: index, after: result, details, fix: fixes.join(", ") }
    : "Cannot preserve index frontmatter";
}

function checkConfig(brain: BrainContext) {
  const root = configurationRoot(brain.root);
  const active = existsSync(join(root, "brain.config.ts"))
    ? "brain.config.ts"
    : "brain.config.json";
  if (
    !brain.configPath ||
    basename(brain.configPath) !== active ||
    readFileSync(join(root, active), "utf8") !== brain.configSource
  )
    throw new Error("Configuration changed");
}

export function mechanicalHygiene(brain: BrainContext, today: string, expectPreview?: string) {
  const root = realpathSync(brain.root);
  const { taxonomy } = brain;
  const inboxType = taxonomy.types[taxonomy.inboxType()];
  const inbox = [...inboxType.prefixes];
  if (inboxType.dir) inbox.push(inboxType.dir.replace(/\/?$/, "/"));
  const manual: HygieneCandidate[] = [];
  const skip = (path: string, message: string) =>
    manual.push({ path, category: "mechanical-review", evidence: message, message });
  const docs = new Map<string, Doc>();
  for (const path of getMarkdownFiles(root, taxonomy)) {
    if (
      isWithin(HYGIENE_DIR, path) ||
      inbox.some((prefix) => path.startsWith(prefix)) ||
      path.split("/").some((part) => part === "archived" || part === "archive")
    )
      continue;
    try {
      const source = read(root, path);
      const block = frontmatterBlock(source.raw);
      if (!block) continue;
      if (!block.closed) {
        skip(path, "Unclosed frontmatter");
        continue;
      }
      const { data, content } = parseFrontmatter(source.raw, { dataOnly: true });
      if (data.status === "archived") continue;
      const fields = source.raw.slice(block.innerStart, block.innerEnd);
      const updated = dateField(fields, "updated"),
        created = dateField(fields, "created");
      if (!created || !updated || !validStatus(data.status)) {
        if (data.updated !== undefined || data.created !== undefined)
          skip(path, "Expected calendar dates and a supported status");
        continue;
      }
      if (
        data.registry !== undefined ||
        data.generated_from !== undefined ||
        /<!--\s*\/?brain:generated:/.test(source.raw)
      ) {
        if (updated < created || data.type === "index" || path.endsWith("_index.md"))
          skip(path, "Generated or registry-owned document");
        continue;
      }
      const doc: AuditDoc = {
        id: docs.size,
        path,
        content,
        title: typeof data.title === "string" ? data.title : "",
        type: String(data.type ?? ""),
        status: data.status,
        updated,
        relevance: "",
        next_review: null,
        generated_from: null,
        verification: null,
      };
      docs.set(path, { ...source, doc, created, updated, offset: block.end });
    } catch {
      skip(path, "Unreadable document or invalid frontmatter");
    }
  }
  const lag = new Set(
    indexTableLag([...docs.values()].map((item) => item.doc)).map((issue) => issue.path),
  );
  const patches: Patch[] = [];
  for (const source of docs.values()) {
    const { path, raw, updated, created, doc } = source;
    const index = doc.type === "index" || path.endsWith("_index.md");
    if (updated < created) {
      if (index && raw.includes("|")) {
        skip(path, "Review combined date and table edits together");
        continue;
      }
      const later = created > source.day ? created : source.day;
      const after = editFrontmatter(raw, { created: later, updated: later });
      if (!after) skip(path, "Cannot preserve date fields");
      else patches.push({ source, after, details: [], fix: "Set created and updated to " + later });
    } else if (index && (lag.has(path) || raw.includes("|"))) {
      const result = tablePatch(source, docs, today, lag.has(path));
      if (typeof result === "string") skip(path, result);
      else if (result) patches.push(result);
    }
  }
  const hash = createHash("sha256").update(
    JSON.stringify([today, brain.configSource, inbox, taxonomy.exclude]),
  );
  for (const { source, details, after } of patches) {
    for (const { path, raw, mtime } of [source, ...details])
      hash.update(JSON.stringify([path, raw, mtime]));
    hash.update(JSON.stringify(after));
  }
  const previewToken = hash.digest("hex");
  const applied: string[] = [];
  const proposals = patches.map(({ source, fix }) => ({ path: source.path, fix }));
  const result = { previewToken, proposals, manual, applied };
  if (expectPreview === undefined) return { ...result, status: "preview" };
  if (previewToken !== expectPreview)
    return { ...result, status: "stale", reason: "Preview inputs changed" };
  function verify(patch: Patch) {
    checkConfig(brain);
    for (const before of [patch.source, ...patch.details]) {
      const now = read(root, before.path);
      if (before.raw !== now.raw || before.mtime !== now.mtime) throw new Error("Source changed");
    }
  }
  try {
    for (const patch of patches) verify(patch);
    for (const patch of patches) {
      const { source, after } = patch;
      replaceIfUnchanged(source.full, after, source.raw, () => verify(patch));
      applied.push(source.path);
    }
  } catch {
    return {
      ...result,
      status: applied.length ? "interrupted" : "refused",
      reason: "Source or configuration changed, or safe publication failed",
    };
  }
  return { ...result, status: "applied" };
}
