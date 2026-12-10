/**
 * One top-level block of `governance.md`, rewritten for a Settings proposal:
 * Settings › Apify (#3163) and Settings › Google (#4218). This writes no
 * file. It returns the complete proposed content, which the caller hands to
 * the existing policy proposals (`createOwnerPolicyReviews`), the only policy
 * writer; nothing changes until the owner approves that review.
 *
 * Every other byte stays as it was: only the block's own top-level lines are
 * replaced, spliced in by their byte offsets, or the block is added before the
 * closing delimiter (#5599 item 29). Lines outside the block keep their line
 * endings, mixed ones included; the new block ends its lines as the line it
 * replaces did (when added, as the last line before the delimiter did). The
 * result is parsed back and must equal the current data with exactly the
 * block's change, or nothing is proposed.
 */
import { parseFrontmatter } from "@schlessera/brain-common/internal/frontmatter";

/** A refusal with an HTTP status and a fixed message; it never carries policy text. */
export class PolicyBlockError extends Error {
  constructor(
    readonly status: 409 | 422,
    readonly code: "unsupported_layout" | "policy_invalid" | "unchanged",
    message: string,
  ) {
    super(message);
    this.name = "PolicyBlockError";
  }
}

/** A block value as YAML data holds it. */
export type PolicyPlain =
  | null
  | boolean
  | number
  | string
  | PolicyPlain[]
  | { [key: string]: PolicyPlain };

/** YAML's Date and the policy's ISO string name one instant; compare them as the string. */
function plain(value: unknown): PolicyPlain {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, plain(entry)]));
  return value as PolicyPlain;
}
const same = (left: unknown, right: unknown) =>
  JSON.stringify(plain(left)) === JSON.stringify(plain(right));

const valueRefused = () =>
  new PolicyBlockError(
    422,
    "unsupported_layout",
    "This policy has a value Settings cannot rewrite. Edit the policy file instead.",
  );

/** A number YAML reads back unchanged: no exponent form, which YAML 1.1 may read as a string. */
function yamlNumber(value: number): string {
  if (!Number.isFinite(value)) throw valueRefused();
  const text = String(value);
  return /e/iu.test(text) ? value.toFixed(12).replace(/\.?0+$/u, "") : text;
}
const MODES = new Set(["deny", "ask", "allow"]);
function yamlScalar(value: PolicyPlain): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return yamlNumber(value);
  if (typeof value === "string") return MODES.has(value) ? value : JSON.stringify(value);
  throw valueRefused();
}
/** Block YAML for a block's value: mappings, lists of scalars or mappings, and scalars. */
function yamlBlock(key: string, value: PolicyPlain, indent: string): string[] {
  if (Array.isArray(value)) {
    if (!value.length) return [`${indent}${key}: []`];
    const lines = [`${indent}${key}:`];
    for (const item of value) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const inner = Object.entries(item).flatMap(([name, entry]) =>
          yamlBlock(name, entry, `${indent}    `),
        );
        if (!inner.length) {
          lines.push(`${indent}  - {}`);
          continue;
        }
        lines.push(`${indent}  - ${inner[0]!.slice(indent.length + 4)}`, ...inner.slice(1));
      } else if (Array.isArray(item)) throw valueRefused();
      else lines.push(`${indent}  - ${yamlScalar(item)}`);
    }
    return lines;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (!entries.length) return [`${indent}${key}: {}`];
    return [
      `${indent}${key}:`,
      ...entries.flatMap(([name, entry]) => yamlBlock(name, entry, `${indent}  `)),
    ];
  }
  return [`${indent}${key}: ${yamlScalar(value)}`];
}

const FRONTMATTER = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?\r?\n)?((?:---|\.\.\.)[ \t]*(?:\r?\n|$))/u;
const TOP_LEVEL = /^[^\s#]/u;

/** One frontmatter line: its text without the ending, where it starts in the body, and its own ending. */
interface Line {
  text: string;
  at: number;
  ending: "\r\n" | "\n" | "";
}

/** The body's lines, split on `\n` and `\r\n` only, each with its offset and ending, so a splice keeps every other byte. */
function linesOf(body: string): Line[] {
  const lines: Line[] = [];
  for (let at = 0; at < body.length;) {
    const lf = body.indexOf("\n", at);
    const end = lf === -1 ? body.length : lf + 1;
    const ending = lf === -1 ? "" : lf > at && body[lf - 1] === "\r" ? "\r\n" : "\n";
    lines.push({ text: body.slice(at, end - ending.length), at, ending });
    at = end;
  }
  return lines;
}

/**
 * The complete proposed policy with `edit` applied to its top-level `key`
 * block. `edit` receives a copy of the block as the policy holds it (empty
 * when absent) and returns the new block; it may throw its own refusal. An
 * edit that changes nothing is refused as `unchanged`.
 */
export function editPolicyBlock(
  current: string | null,
  key: string,
  edit: (before: Record<string, PolicyPlain>) => Record<string, PolicyPlain>,
): string {
  if (!/^[a-z][a-z0-9_]*$/u.test(key)) throw new Error(`Not a policy block key: ${key}`);
  const unsupported = () =>
    new PolicyBlockError(
      422,
      "unsupported_layout",
      "Settings cannot rewrite this policy's layout safely. Edit the policy file instead; nothing was proposed.",
    );
  const text = current ?? "---\nschema_version: 1\n---\n";
  const match = FRONTMATTER.exec(text);
  if (!match) throw unsupported();
  let data: Record<string, unknown>;
  try {
    data = parseFrontmatter(text, { dataOnly: true }).data as Record<string, unknown>;
  } catch {
    throw new PolicyBlockError(
      422,
      "policy_invalid",
      "The policy file does not parse, so Settings cannot change it. Repair the policy file; nothing was proposed.",
    );
  }
  const held = data[key];
  const before = (
    held && typeof held === "object" && !Array.isArray(held) ? plain(held) : {}
  ) as Record<string, PolicyPlain>;
  if (held !== undefined && (typeof held !== "object" || held === null || Array.isArray(held)))
    throw unsupported();
  const after = edit(structuredClone(before));
  if (same(before, after))
    throw new PolicyBlockError(
      409,
      "unchanged",
      "The policy already says this. Nothing was proposed.",
    );

  const open = match[1]!,
    body = match[2] ?? "",
    close = match[3]!;
  const lines = linesOf(body);
  const block = yamlBlock(key, after, "");
  const opens = new RegExp(`^${key}[ \\t]*:`, "u");
  const start = lines.findIndex((line) => opens.test(line.text));
  // The bytes the block takes: its own lines, or none at the body's end when it is added.
  let from = body.length,
    to = body.length;
  let ending: string;
  if (start === -1) ending = lines.at(-1)?.ending || (open.endsWith("\r\n") ? "\r\n" : "\n");
  else {
    let end = start + 1;
    while (end < lines.length && !TOP_LEVEL.test(lines[end]!.text)) end++;
    // Blank lines and comments just before the next key belong to it, not to this block.
    while (end > start + 1 && /^\s*(?:#.*)?$/u.test(lines[end - 1]!.text)) end--;
    if (lines.slice(end).some((line) => opens.test(line.text))) throw unsupported();
    from = lines[start]!.at;
    to = end < lines.length ? lines[end]!.at : body.length;
    ending = lines[start]!.ending || "\n";
  }
  const spliced = `${body.slice(0, from)}${block.map((line) => `${line}${ending}`).join("")}${body.slice(to)}`;
  const next = `${open}${spliced}${close}${text.slice(match[0].length)}`;
  let parsed: Record<string, unknown>;
  try {
    parsed = parseFrontmatter(next, { dataOnly: true }).data as Record<string, unknown>;
  } catch {
    throw unsupported();
  }
  const keys = new Set([...Object.keys(data), ...Object.keys(parsed)]);
  for (const name of keys) {
    if (name === key) {
      if (!same(parsed[name], after)) throw unsupported();
    } else if (!same(parsed[name], data[name])) throw unsupported();
  }
  return next;
}
