import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, read, readSync, realpathSync } from "node:fs";
import { readdir, stat, realpath } from "node:fs/promises";
import { join, relative, resolve, sep, posix } from "node:path";
import ignore, { type Ignore } from "ignore";
import {
  isWithin,
  resolveContained,
  type ContainmentPolicy,
} from "@schlessera/brain-common/internal/safe-path";
import {
  BRAIN_SCRATCH_DIR,
  BRAIN_WORKSPACES_DIR,
} from "@schlessera/brain-common/internal/worker-areas";
import type { FileContentKind } from "@schlessera/brain-ui-sdk/protocol";
import type { FileEntry } from "@schlessera/brain-ui-sdk/internal";
import { ATTACHMENT_DIR, FILE_PREVIEW_LIMIT_BYTES } from "@schlessera/brain-ui-sdk/protocol";
import { FILE_ID } from "../attachments/store.js";

const HARD_EXCLUDE_DIRS = new Set([".git", "node_modules"]);
const HARD_EXCLUDE_FILE_PATTERNS = [/\.db$/i, /\.db-wal$/i, /\.db-shm$/i];
// Build / dependency manifests that aren't browseable content. Matched by
// exact name (case-insensitive) at any depth.
const HARD_EXCLUDE_FILE_NAMES = new Set(
  [
    "package.json",
    "package-lock.json",
    "bun.lock",
    "bun.lockb",
    "yarn.lock",
    "pnpm-lock.yaml",
    "skills-lock.json",
  ].map((n) => n.toLowerCase()),
);

export class PathEscapeError extends Error {
  constructor(rel: string) {
    super(`path_escape: ${rel}`);
    this.name = "PathEscapeError";
  }
}

export class NotFoundError extends Error {
  constructor(rel: string) {
    super(`not_found: ${rel}`);
    this.name = "NotFoundError";
  }
}

export class TooLargeError extends Error {
  constructor(
    public size: number,
    public mtime?: number,
  ) {
    super(`file_too_large: ${size}`);
    this.name = "TooLargeError";
  }
}

const [BRAIN_AREA, SCRATCH_NAME] = BRAIN_SCRATCH_DIR.split("/");

/**
 * Whether a normalized repo-relative path names `.brain` itself, the scratch
 * area (`BRAIN_SCRATCH_DIR`, `.brain/scratch`) or something in it. Wider than
 * the scratch area on purpose: `.brain` is included, so `safeResolve` follows
 * no link anywhere on a path into scratch and the walker lists no link there.
 */
export function isScratchPath(rel: string): boolean {
  const parts = rel.split("/").filter((part) => part && part !== ".");
  return parts[0] === BRAIN_AREA && (parts.length === 1 || parts[1] === SCRATCH_NAME);
}

/**
 * ui-server's row of the shared resolver (`@schlessera/brain-common/internal/safe-path`,
 * #2506): every existing component, not only the final path, stays inside;
 * a dangling link is refused wherever it points; and a root whose realpath
 * fails refuses everything (#3422), as core and the SDK do.
 */
const SERVER_CONTAINMENT = {
  missingRoot: "refuse",
  danglingLinks: "refuse",
  components: "every",
} as const satisfies ContainmentPolicy;

/** Return the validated lexical path. Callers that open a file also use its canonical path. */
export async function safeResolve(rel: string, root: string): Promise<string> {
  return (await resolveFilePath(rel, root)).lexical;
}

async function resolveFilePath(rel: string, root: string) {
  if (typeof rel !== "string") throw new PathEscapeError(String(rel));
  const requestSegments = rel.split("/");
  if (
    rel.startsWith("/") ||
    rel.startsWith("\\") ||
    rel.includes("\0") ||
    requestSegments.some(
      (segment) => segment === ".." || segment.includes(":") || segment.includes("\\"),
    )
  ) {
    throw new PathEscapeError(rel);
  }
  // The scratch area is agent-writable in a hosted worker (#1626), so nothing
  // under `.brain/` is followed through a link: a scratch symlink cannot make
  // the server serve, preview or list another file under a scratch path.
  const policy: ContainmentPolicy = isScratchPath(rel)
    ? {
        ...SERVER_CONTAINMENT,
        refuseLinkAt: (path, absRoot) =>
          isWithin(join(absRoot, BRAIN_AREA!), path, { separator: sep }),
      }
    : SERVER_CONTAINMENT;
  const result = await resolveContained(root, rel, policy);
  if (result.ok) return result;
  if (result.reason === "error") throw result.error;
  throw new PathEscapeError(rel);
}

type ResolvedPath = Awaited<ReturnType<typeof resolveFilePath>>;

/**
 * Whether one request may reach composer original `fileId` by its path: the rule
 * `GET /api/attachments/:fileId` reads it under (`attachmentReadableBy`, #5948), for
 * the request's caller. Absent, no original is reachable.
 */
export type AttachmentAdmission = (fileId: string) => boolean;

const ATTACHMENT_AREA = ATTACHMENT_DIR.toLowerCase().split("/");

/**
 * Where `abs`, under the canonical brain `root`, stands in the attachment area
 * (`ATTACHMENT_DIR`): null outside it; the original's file id inside one
 * original's directory; `"area"` for the area itself, an original's directory,
 * or an entry no original is stored under. Compared without case: a
 * case-insensitive filesystem resolves another spelling to the same directory.
 */
function attachmentTarget(root: string, abs: string): string | "area" | null {
  const parts = relative(root, abs).split(sep).filter(Boolean);
  if (!ATTACHMENT_AREA.every((part, index) => parts[index]?.toLowerCase() === part)) return null;
  const fileId = parts[ATTACHMENT_AREA.length];
  return parts.length > ATTACHMENT_AREA.length + 1 && fileId !== undefined && FILE_ID.test(fileId)
    ? fileId
    : "area";
}

/**
 * `resolveFilePath` for a client's request (#5948). A path in the attachment
 * area resolves only when `admit` holds for the original it names. It is
 * decided on the canonical path, where every spelling (`./`, a doubled slash,
 * another case) and every link to an original arrives: the store keeps
 * originals only in a plain area that no link leads to (`attachmentRoot`). The
 * area itself and an original's directory resolve for no one: listing them
 * would name file ids or originals. Refused exactly as a missing file is.
 */
async function resolveClientPath(rel: string, root: string, admit?: AttachmentAdmission) {
  const path = await resolveFilePath(rel, root);
  const target = attachmentTarget(path.root, path.canonical);
  if (target !== null && (target === "area" || !admit?.(target))) throw new NotFoundError(rel);
  return path;
}

/** The validated lexical path of a client's request, `resolveClientPath`'s rule applied. */
export async function resolveForClient(
  rel: string,
  root: string,
  admit?: AttachmentAdmission,
): Promise<string> {
  return (await resolveClientPath(rel, root, admit)).lexical;
}

/** Open a regular file through descriptors that never follow a link (#1626). */
function openAnchoredFile(abs: string, absRoot: string, rel: string): number {
  const segments = relative(absRoot, abs).split(sep).filter(Boolean);
  const name = segments.pop();
  if (!name) throw new NotFoundError(rel);
  const fail = (err: unknown): never => {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENOTDIR") throw new PathEscapeError(rel);
    throw new NotFoundError(rel);
  };
  let dir: number;
  try {
    dir = openSync(absRoot, constants.O_RDONLY | constants.O_DIRECTORY);
  } catch (err) {
    return fail(err);
  }
  try {
    for (const segment of segments) {
      let next: number;
      try {
        next = openSync(
          `/proc/self/fd/${dir}/${segment}`,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
      } catch (err) {
        return fail(err);
      }
      closeSync(dir);
      dir = next;
    }
    try {
      return openSync(
        `/proc/self/fd/${dir}/${name}`,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (err) {
      return fail(err);
    }
  } finally {
    closeSync(dir);
  }
}

function fileInfo(fd: number, rel: string) {
  const info = fstatSync(fd);
  if (!info.isFile()) throw new NotFoundError(rel);
  return info;
}

/** Read no more than the caller's bound, even if the opened file grows. */
function readPrefix(fd: number, size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  let length = 0;
  while (length < size) {
    const read = readSync(fd, bytes, length, size - length, length);
    if (read === 0) break;
    length += read;
  }
  return bytes.subarray(0, length);
}

export function readDescriptor(
  fd: number,
  bytes: Uint8Array,
  offset: number,
  position: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    read(fd, bytes, offset, bytes.length - offset, position, (error, count) => {
      if (error) reject(error);
      else resolve(count);
    });
  });
}

/** Read a bounded byte window from a known position on the open file. */
export async function readDescriptorBytes(fd: number, start: number, size: number) {
  const bytes = new Uint8Array(size);
  let length = 0;
  while (length < size) {
    const count = await readDescriptor(fd, bytes, length, start + length);
    if (count === 0) break;
    length += count;
  }
  return bytes.subarray(0, length);
}

const IGNORE_SNAPSHOT_MAX_BYTES = 10 * 1024 * 1024;

/** The bounded snapshot used by the ignore parser and anchored-read tests. */
export function readAnchoredSnapshot(
  abs: string,
  absRoot: string,
  rel: string,
  maxBytes = IGNORE_SNAPSHOT_MAX_BYTES,
): { bytes: Uint8Array<ArrayBuffer>; size: number; mtimeMs: number } | null {
  if (process.platform !== "linux") return null;
  const fd = openAnchoredFile(abs, absRoot, rel);
  try {
    const info = fileInfo(fd, rel);
    if (info.size > maxBytes) throw new TooLargeError(info.size);
    const bytes = readPrefix(fd, info.size);
    return { bytes, size: bytes.length, mtimeMs: info.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

/** Directories a hosted agent can write (#1626): `.brain/scratch` and `workspaces`. */
const AGENT_WRITABLE = [BRAIN_SCRATCH_DIR, BRAIN_WORKSPACES_DIR];

/**
 * Anchor files requested through or resolving into an agent-writable area.
 * Use the path already validated by the resolver. A link swapped in after
 * validation fails the open, and the caller owns the descriptor thereafter.
 */
function openAreaFile(rel: string, path: ResolvedPath) {
  if (process.platform !== "linux") return undefined;
  const inArea = (absolute: string) =>
    AGENT_WRITABLE.some((area) => isWithin(join(path.root, area), absolute, { separator: sep }));
  if (isScratchPath(rel)) return openAnchoredFile(path.lexical, path.root, rel);
  if (inArea(path.lexical) || inArea(path.canonical))
    return openAnchoredFile(path.canonical, path.root, rel);
  return undefined;
}

function openRegularFile(abs: string, rel: string): number {
  try {
    // Refuse special files via fstat without blocking on a FIFO during open.
    return openSync(abs, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    throw new NotFoundError(rel);
  }
}

/** The ignore parser consumes only these captured data bytes; it executes no repository code. */
function loadIgnore(root: string): Ignore {
  const matcher = ignore();
  const canonical = realpathSync(root);
  try {
    const snapshot = readAnchoredSnapshot(join(canonical, ".gitignore"), canonical, ".gitignore");
    if (snapshot) matcher.add(Buffer.from(snapshot.bytes).toString("utf8"));
    return matcher;
  } catch (error) {
    if (error instanceof NotFoundError) return matcher;
    throw error;
  }
}

function isHardExcluded(name: string, isDir: boolean): boolean {
  // Hide all dotfiles and dot-directories — they are tooling/config noise
  // (.git, .gitignore, .agents, .claude, .brain-ui, etc.) that the user
  // doesn't want to navigate as content.
  if (name.startsWith(".")) return true;
  if (isDir) return HARD_EXCLUDE_DIRS.has(name);
  if (HARD_EXCLUDE_FILE_NAMES.has(name.toLowerCase())) return true;
  return HARD_EXCLUDE_FILE_PATTERNS.some((re) => re.test(name));
}

/**
 * Whether a brain-relative path names content the file browser shows: no
 * dot segment, no tooling directory, no database or lockfile. The handoff
 * (#61) offers a reference to the destination only on these terms.
 */
export function isBrowseablePath(rel: string): boolean {
  const parts = rel.replace(/\\/g, "/").split("/").filter(Boolean);
  return (
    parts.length > 0 &&
    parts.every((part, index) => !isHardExcluded(part, index < parts.length - 1))
  );
}

/**
 * List entries of a directory, applying ignore rules.
 * Always excludes: .git, node_modules, *.db*. Then applies .gitignore.
 */
export async function listDirectory(rel: string, root: string): Promise<FileEntry[]> {
  const matcher = loadIgnore(root);
  // No original is listed (#5948): the area and an original's directory resolve for no one.
  const { lexical: abs, root: canonicalRoot } = await resolveClientPath(rel, root);
  let s;
  try {
    s = await stat(abs);
  } catch {
    throw new NotFoundError(rel);
  }
  if (!s.isDirectory()) throw new NotFoundError(rel);

  const dirents = await readdir(abs, { withFileTypes: true });

  const entries: FileEntry[] = [];
  for (const d of dirents) {
    const isDir = d.isDirectory();
    const isFile = d.isFile();
    const isSymlink = d.isSymbolicLink();
    if (!isDir && !isFile && !isSymlink) continue;
    if (isHardExcluded(d.name, isDir)) continue;

    const relChild = rel ? posix.join(rel, d.name) : d.name;
    // ignore expects trailing slash on dirs to match dir-only rules
    const matchPath = isDir ? `${relChild}/` : relChild;
    if (matcher.ignores(matchPath)) continue;
    // A scratch listing shows no link: safeResolve would refuse to open it.
    if (isSymlink && isScratchPath(relChild)) continue;

    let childStat;
    try {
      childStat = await stat(join(abs, d.name));
    } catch {
      continue; // broken symlink
    }
    // Resolve symlinks: drop ones that escape the root, or lead into the attachment area (#5948)
    if (isSymlink) {
      try {
        const real = await realpath(join(abs, d.name));
        const absRoot = resolve(root);
        if (!isWithin(absRoot, real, { separator: sep })) continue;
        if (attachmentTarget(canonicalRoot, real) !== null) continue;
      } catch {
        continue;
      }
    }

    entries.push({
      name: d.name,
      path: relChild,
      type: childStat.isDirectory() ? "dir" : "file",
      size: childStat.isFile() ? childStat.size : undefined,
      mtime: Math.floor(childStat.mtimeMs),
    });
  }

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
  return entries;
}

const MARKDOWN_EXT = new Set([".md", ".markdown", ".mdx"]);
const HTML_EXT = new Set([".html", ".htm"]);
const KNOWN_TEXT_EXT = new Set([
  ".txt",
  ".text",
  ".log",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".tsv",
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".cc",
  ".cs",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".sql",
  ".env",
  ".ini",
  ".conf",
  ".cfg",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".prettierrc",
  ".dockerfile",
  ".lock",
]);
// Binary by definition, whatever their first bytes look like. A PDF written
// uncompressed is plain ASCII, and sniffing it as text would show its source
// instead of its pages.
const KNOWN_BINARY_EXT = new Set([".svg", ".pdf", ".mp3", ".wav", ".mp4", ".webm"]);

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  if (i < 0) return "";
  return name.slice(i).toLowerCase();
}

const KIND_SNIFF_BYTES = 4096;

export function classifyKind(name: string, bytes?: Uint8Array): FileContentKind {
  const ext = extOf(name);
  if (MARKDOWN_EXT.has(ext)) return "markdown";
  if (HTML_EXT.has(ext)) return "html";
  if (KNOWN_TEXT_EXT.has(ext)) return "text";
  if (KNOWN_BINARY_EXT.has(ext)) return "binary";
  // Bare names like "Dockerfile", "Makefile", "LICENSE", "README"
  const base = name.toLowerCase();
  if (
    [
      "dockerfile",
      "makefile",
      "license",
      "licence",
      "readme",
      "changelog",
      "authors",
      "contributors",
      "notice",
    ].includes(base)
  ) {
    return "text";
  }
  // Fall back to byte sniff: a buffer is "text" if no NUL byte in first 4KB and decodes as UTF-8.
  if (bytes) {
    const slice = bytes.subarray(0, KIND_SNIFF_BYTES);
    if (slice.includes(0)) return "binary";
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(slice);
      return "text";
    } catch {
      return "binary";
    }
  }
  return "binary";
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

function mimeFor(name: string, kind: FileContentKind): string {
  const ext = extOf(name);
  if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  if (kind === "markdown") return "text/markdown; charset=utf-8";
  if (kind === "html") return "text/html; charset=utf-8";
  if (kind === "text") return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

interface FileContent {
  kind: FileContentKind;
  size: number;
  mtime: number;
  mime: string;
  content?: string;
  htmlSha256?: string;
}

export async function readFileContent(
  rel: string,
  root: string,
  admit?: AttachmentAdmission,
): Promise<FileContent> {
  const path = await resolveClientPath(rel, root, admit);
  const fd = openAreaFile(rel, path) ?? openRegularFile(path.canonical, rel);
  try {
    const info = fileInfo(fd, rel);
    // Known extensions are classified without I/O. Ambiguous names need
    // only the prefix, even when the file is larger than the preview limit.
    const file = Bun.file(fd);
    const expected = classifyKind(path.lexical);
    const kind =
      expected === "binary" && !KNOWN_BINARY_EXT.has(extOf(path.lexical))
        ? classifyKind(path.lexical, await file.slice(0, KIND_SNIFF_BYTES).bytes())
        : expected;
    const metadata = {
      kind,
      size: info.size,
      mtime: Math.floor(info.mtimeMs),
      mime: mimeFor(rel, kind),
    };
    if (kind === "binary") return metadata;
    if (info.size > FILE_PREVIEW_LIMIT_BYTES) throw new TooLargeError(info.size, metadata.mtime);
    // The classification read can advance the fd's cursor. Start at byte zero.
    const bytes = await readDescriptorBytes(fd, 0, info.size);
    return {
      ...metadata,
      size: bytes.length,
      content: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes),
      ...(kind === "html" ? { htmlSha256: createHash("sha256").update(bytes).digest("hex") } : {}),
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * Resolve raw metadata on one open descriptor, which the caller owns. An
 * agent-writable file is anchored (`anchored`); any other file is opened by its
 * resolved path. `size` and `mtimeNs` are what the response's headers and its
 * change check are built from.
 */
export async function resolveForRaw(
  rel: string,
  root: string,
  admit?: AttachmentAdmission,
): Promise<{
  abs: string;
  mime: string;
  size: number;
  mtimeNs: bigint;
  kind: FileContentKind;
  fd: number;
  anchored: boolean;
}> {
  const path = await resolveClientPath(rel, root, admit);
  const abs = path.canonical;
  const anchoredFd = openAreaFile(rel, path);
  const fd = anchoredFd ?? openRegularFile(abs, rel);
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile()) throw new NotFoundError(rel);
    const anchored = anchoredFd !== undefined;
    const kind = classifyKind(anchored ? abs : path.lexical);
    return {
      abs,
      mime: mimeFor(rel, kind),
      size: Number(info.size),
      mtimeNs: info.mtimeNs,
      kind,
      fd,
      anchored,
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Load at most the preview limit from the same descriptor as the size check. */
export async function readHtmlPreview(
  rel: string,
  root: string,
  head: boolean,
  admit?: AttachmentAdmission,
) {
  const path = await resolveClientPath(rel, root, admit);
  const fd = openAreaFile(rel, path) ?? openRegularFile(path.canonical, rel);
  try {
    const info = fileInfo(fd, rel);
    if (info.size > FILE_PREVIEW_LIMIT_BYTES) throw new TooLargeError(info.size);
    if (classifyKind(path.canonical) !== "html") return null;
    const bytes = head ? null : await Bun.file(fd).slice(0, info.size).bytes();
    return { size: bytes?.length ?? info.size, bytes };
  } finally {
    closeSync(fd);
  }
}

/**
 * Walk the brain repo and build a slug -> repo-relative-path map for all
 * markdown files (.md / .markdown / .mdx), respecting the same ignore
 * rules as listDirectory. Slug = basename without extension, lowercase.
 *
 * If two files share a slug (rare), the first one encountered wins —
 * deterministic given the sorted directory traversal.
 */
export async function buildWikilinkMap(root: string): Promise<Record<string, string>> {
  const matcher = await loadIgnore(root);
  const out: Record<string, string> = Object.create(null);
  const visited = new Set<string>();
  const canonicalRoot = await realpath(root);

  async function walk(rel: string): Promise<void> {
    const abs = await safeResolve(rel, root);
    let dirents;
    try {
      const canonical = await realpath(abs);
      // A link into the attachment area, or to a directory above it, would name its originals (#5948).
      if (visited.has(canonical) || attachmentTarget(canonicalRoot, canonical) !== null) return;
      visited.add(canonical);
      dirents = await readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    // Sort for deterministic precedence
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      const isDir = d.isDirectory();
      const isFile = d.isFile();
      const isSymlink = d.isSymbolicLink();
      if (!isDir && !isFile && !isSymlink) continue;
      if (isHardExcluded(d.name, isDir)) continue;
      const relChild = rel ? posix.join(rel, d.name) : d.name;
      const matchPath = isDir ? `${relChild}/` : relChild;
      if (matcher.ignores(matchPath)) continue;

      // The directory entry already says what it is; only a symlink needs its target's type.
      let isDirectory = isDir;
      if (isSymlink) {
        try {
          isDirectory = (await stat(join(abs, d.name))).isDirectory();
          const real = await realpath(join(abs, d.name));
          const absRoot = resolve(root);
          if (!isWithin(absRoot, real, { separator: sep })) continue;
        } catch {
          continue;
        }
      }

      if (isDirectory) {
        try {
          await walk(relChild);
        } catch (err) {
          // Directory names come from readdir rather than an external request.
          // Keep request-facing validation strict, but skip a discovered path
          // that safeResolve rejects instead of discarding the whole map.
          if (!(err instanceof PathEscapeError)) throw err;
        }
        continue;
      }
      const lower = d.name.toLowerCase();
      const dot = lower.lastIndexOf(".");
      const ext = dot >= 0 ? lower.slice(dot) : "";
      if (ext !== ".md" && ext !== ".markdown" && ext !== ".mdx") continue;
      const slug = lower.slice(0, dot);
      if (slug && !out[slug]) out[slug] = relChild;
    }
  }

  await walk("");
  return out;
}

/**
 * Return ancestor directories of a path, root-first (excluding root and the path itself).
 *   resolve("a/b/c.md") -> { ancestors: ["a", "a/b"], exists, type }
 */
export async function resolveAncestors(
  rel: string,
  root: string,
  admit?: AttachmentAdmission,
): Promise<{ ancestors: string[]; exists: boolean; type?: "dir" | "file" }> {
  const normalized = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalized) return { ancestors: [], exists: true, type: "dir" };
  const parts = normalized.split("/");
  const ancestors: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    ancestors.push(parts.slice(0, i).join("/"));
  }
  try {
    const abs = await resolveForClient(normalized, root, admit);
    const s = await stat(abs);
    return { ancestors, exists: true, type: s.isDirectory() ? "dir" : "file" };
  } catch {
    return { ancestors, exists: false };
  }
}

// Re-export for callers
