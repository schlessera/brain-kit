/** #3614 offline qualification only. Nothing here is imported by production. */
import { git, gitEnv, receipts } from "./git-read-qualification";

/** A blob's exact bytes, untrimmed. */
async function blobBytes(mirror: string, blob: string): Promise<string> {
  const child = Bun.spawn(["/usr/bin/git", "-C", mirror, "cat-file", "blob", blob], {
    env: gitEnv,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  const [bytes, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), child.exited]);
  receipts.push({ args: ["cat-file", "blob", blob], code });
  if (code !== 0) throw new Error(`git cat-file exit ${code}`);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/**
 * The host-owned acquisition a writable worktree was made from: a host mirror
 * and the commit the managed acquisition fetched and bound (#3612, #3613).
 * Only the host names it; nothing in the worktree can.
 */
export interface Acquisition {
  mirror: string;
  commit: string;
}

/**
 * A file read as the host receives it once the tool call completed: the path
 * the tool named, relative to the worktree root, and the lines it returned
 * with the number of the first. `complete` is false when the backend's
 * rendering dropped or changed anything (a truncated line, a binary or image
 * view, a summary), so the delivered text cannot be turned back into bytes.
 */
export interface DeliveredRead {
  tool: string;
  path: string;
  firstLine: number;
  lines: readonly string[];
  complete: boolean;
  /** The user marked this file untrusted (#2673). */
  marked: boolean;
}

export type Verdict =
  | { trusted: true; blob: string; lines: [number, number] }
  | { trusted: false; reason: string };

/** Tools whose result is the file's own lines, not a derivation of them. */
const LINE_READ_TOOLS = new Set(["Read", "read_file"]);

/**
 * The rejected candidate: trust a worktree path because the checkout's root,
 * remote and HEAD once matched a trusted acquisition. Every input is worker
 * state.
 */
export async function lineageTrust(worktree: string, trusted: Acquisition, remote: string) {
  const head = await git(worktree, "rev-parse", "HEAD");
  const origin = await git(worktree, "remote", "get-url", "origin");
  return head.code === 0 && head.stdout === trusted.commit && origin.stdout === remote;
}

/**
 * The qualified check: the bytes the tool delivered are compared with the
 * regular blob the host's own acquisition holds at that path. It reads no
 * worktree file, so nothing written to the worktree before or after the read
 * changes the verdict, and nothing is checked at one time and used at another.
 */
export async function verifyDelivered(
  acquisition: Acquisition | undefined,
  read: DeliveredRead,
): Promise<Verdict> {
  if (read.marked) return { trusted: false, reason: "marked untrusted" };
  if (!acquisition) return { trusted: false, reason: "no host acquisition for this worktree" };
  if (!LINE_READ_TOOLS.has(read.tool)) return { trusted: false, reason: "unsupported tool" };
  if (!read.complete) return { trusted: false, reason: "rendering is not invertible" };
  const segments = read.path.split("/");
  if (
    read.path.startsWith("/") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  )
    return { trusted: false, reason: "not a normalized relative path" };
  if (!Number.isInteger(read.firstLine) || read.firstLine < 1 || read.lines.length === 0)
    return { trusted: false, reason: "no line range" };

  const listed = await git(
    acquisition.mirror,
    "ls-tree",
    "-z",
    acquisition.commit,
    "--",
    read.path,
  );
  const entries = listed.stdout.split("\0").filter(Boolean);
  if (listed.code !== 0 || entries.length !== 1)
    return { trusted: false, reason: "not in the acquired tree" };
  const [meta, name] = entries[0]!.split("\t");
  const [mode, type, blob] = meta!.split(" ");
  if (name !== read.path || type !== "blob" || (mode !== "100644" && mode !== "100755"))
    return { trusted: false, reason: `not a regular blob (${mode} ${type})` };

  let bytes: string;
  try {
    bytes = await blobBytes(acquisition.mirror, blob!);
  } catch {
    return { trusted: false, reason: "not UTF-8 text" };
  }
  const fileLines = bytes.split("\n");
  const last = read.firstLine + read.lines.length - 1;
  if (last > fileLines.length) return { trusted: false, reason: "beyond the blob" };
  for (const [index, line] of read.lines.entries())
    if (fileLines[read.firstLine - 1 + index] !== line)
      return { trusted: false, reason: `line ${read.firstLine + index} differs from the blob` };
  return { trusted: true, blob: blob!, lines: [read.firstLine, last] };
}
