import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { ATTACHMENT_DIR, ATTACHMENT_MAX_FILE_BYTES } from "@schlessera/brain-ui-sdk/protocol";
import { imageHeader } from "@schlessera/brain-common/internal/image-header";
import { safeResolve } from "../files/walker.js";
import type { LocalOwnership } from "../local/ownership.js";
import { detectKind } from "./detect.js";
import { PlaceTaken } from "./http.js";
import { photoNumber, sheetNumber, type FoundPhoto } from "./photo-sets.js";
import { FILE_ID, PHOTO_SET_NAME, type AttachmentRow, type NewAttachment } from "./store.js";

/**
 * The filesystem half of composer originals (#3153). The originals live at
 * `.brain-ui/attachments/<fileId>/<name>` inside the brain, so both backends'
 * file tools can open the stable reference with no new mount. Every host read
 * re-checks the recorded size and SHA-256 and never follows a link.
 *
 * `own` is what a local server made itself (#3138). With it, a file it can't
 * show it made is never removed, moved or replaced; a hosted server passes none.
 */

/** Absolute attachment root, created when absent. Refuses a root that is a link. */
export async function attachmentRoot(brainRoot: string): Promise<string> {
  const root = await safeResolve(ATTACHMENT_DIR, brainRoot);
  await mkdir(root, { recursive: true, mode: 0o755 });
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error("The attachment root is not a plain directory.");
  if ((await realpath(root)) !== root)
    throw new Error("The attachment root must not traverse a symlink.");
  return root;
}

type VerifiedRead = { ok: true; bytes: Uint8Array } | { ok: false; reason: "missing" | "changed" };
type VerifiedCheck = { ok: true } | { ok: false; reason: "missing" | "changed" };

const VERIFY_CHUNK_BYTES = 64 * 1024;

/**
 * Verify one recorded original against a pre-resolved attachment root by
 * streaming its bytes through SHA-256 without buffering the full file (#6206).
 */
export async function verifyAttachmentFile(
  root: string,
  row: Pick<AttachmentRow, "file_id" | "stored_name" | "bytes" | "sha256">,
): Promise<VerifiedCheck> {
  if (
    !FILE_ID.test(row.file_id) ||
    row.stored_name.includes("/") ||
    row.stored_name.startsWith(".")
  )
    return { ok: false, reason: "changed" };
  const dir = join(root, row.file_id);
  const abs = join(dir, row.stored_name);
  let file;
  try {
    const dirInfo = await lstat(dir);
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return { ok: false, reason: "changed" };
    if ((await realpath(abs)) !== abs) return { ok: false, reason: "changed" };
    file = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === "ENOENT" ? "missing" : "changed" };
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== row.bytes || stat.size > ATTACHMENT_MAX_FILE_BYTES)
      return { ok: false, reason: "changed" };
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(Math.min(VERIFY_CHUNK_BYTES, row.bytes + 1));
    let total = 0;
    const limit = row.bytes + 1;
    while (total < limit) {
      const toRead = Math.min(chunk.length, limit - total);
      const read = await file.read(chunk, 0, toRead, total);
      if (!read.bytesRead) break;
      total += read.bytesRead;
      if (total > row.bytes) return { ok: false, reason: "changed" };
      hash.update(chunk.subarray(0, read.bytesRead));
    }
    if (total !== row.bytes) return { ok: false, reason: "changed" };
    if (hash.digest("hex") !== row.sha256) return { ok: false, reason: "changed" };
    return { ok: true };
  } finally {
    await file.close();
  }
}

/**
 * Read one recorded original, verified against its record: a regular file
 * under the root reached through no link, of the recorded size and digest.
 * An altered original is `changed`; nothing of it is returned.
 */
export async function readVerified(
  brainRoot: string,
  row: Pick<AttachmentRow, "file_id" | "stored_name" | "bytes" | "sha256">,
): Promise<VerifiedRead> {
  if (
    !FILE_ID.test(row.file_id) ||
    row.stored_name.includes("/") ||
    row.stored_name.startsWith(".")
  )
    return { ok: false, reason: "changed" };
  let root: string;
  try {
    root = await attachmentRoot(brainRoot);
  } catch {
    return { ok: false, reason: "missing" };
  }
  const dir = join(root, row.file_id);
  const abs = join(dir, row.stored_name);
  let file;
  try {
    const dirInfo = await lstat(dir);
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return { ok: false, reason: "changed" };
    if ((await realpath(abs)) !== abs) return { ok: false, reason: "changed" };
    file = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === "ENOENT" ? "missing" : "changed" };
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== row.bytes || stat.size > ATTACHMENT_MAX_FILE_BYTES)
      return { ok: false, reason: "changed" };
    // One byte more than recorded proves growth after stat.
    const buffer = Buffer.allocUnsafe(row.bytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = await file.read(buffer, size, buffer.length - size, size);
      if (!read.bytesRead) break;
      size += read.bytesRead;
    }
    if (size !== row.bytes) return { ok: false, reason: "changed" };
    const bytes = buffer.subarray(0, size);
    if (createHash("sha256").update(bytes).digest("hex") !== row.sha256)
      return { ok: false, reason: "changed" };
    return { ok: true, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
  } finally {
    await file.close();
  }
}

/**
 * Sweep step 2's filesystem half: unlink one marked file's directory, after
 * checking it is a plain directory directly under the root. `rm` removes the
 * directory's entries without following links. False when part of it stays,
 * because a local server didn't make it.
 */
export async function unlinkAttachment(
  brainRoot: string,
  fileId: string,
  own?: LocalOwnership,
): Promise<boolean> {
  if (!FILE_ID.test(fileId)) throw new Error("Invalid attachment id");
  const root = await attachmentRoot(brainRoot);
  const dir = join(root, fileId);
  let info;
  try {
    info = await lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new Error("An attachment directory is not a plain directory.");
  if ((await realpath(dir)) !== dir || !isWithin(root, dir, { includeRoot: false }))
    throw new Error("An attachment directory left the root.");
  return discard(dir, own);
}

/** Remove a directory and what it holds; for a local server, only what it made. False when something stays. */
export async function discard(dir: string, own?: LocalOwnership): Promise<boolean> {
  if (own) return own.remove(dir);
  await rm(dir, { recursive: true, force: true });
  return true;
}

/** The published directories under the root, and the partials a crash left. */
export async function listAttachmentDirs(
  brainRoot: string,
): Promise<{ published: string[]; partials: string[] }> {
  const root = await attachmentRoot(brainRoot);
  const published: string[] = [];
  const partials: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const partial = /^\.([a-f0-9-]{36})\.partial$/.exec(entry.name);
    if (partial && FILE_ID.test(partial[1]!)) partials.push(entry.name);
    else if (FILE_ID.test(entry.name)) published.push(entry.name);
  }
  return { published, partials };
}

/** A JPEG's size as displayed, or null when the bytes are not a JPEG that states one. */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  const header = imageHeader(bytes);
  return header?.format === "jpeg" && header.width > 0 && header.height > 0
    ? { width: header.width, height: header.height }
    : null;
}

/** The set's own directory, checked to be a plain one directly under the root. */
async function photoSetDir(root: string, setId: string): Promise<string> {
  const dir = join(root, setId);
  const info = await lstat(dir);
  if (!FILE_ID.test(setId) || info.isSymbolicLink() || !info.isDirectory())
    throw new Error("A photo set's directory is not a plain directory.");
  return dir;
}

/**
 * Move one received photo or contact sheet to its place in the set, whole and read-only, in one operation. It
 * replaces what is there, except that a local server refuses to replace a file it didn't make.
 */
export async function publishInSet(
  root: string,
  setId: string,
  name: string,
  received: string,
  own?: LocalOwnership,
): Promise<void> {
  const made = await mkdir(join(root, setId), { recursive: true, mode: 0o755 });
  if (made) await own?.claim(join(root, setId));
  await chmod(received, 0o444);
  const target = join(await photoSetDir(root, setId), name);
  if (own && !own.owns(target)) await moveToFree(received, target);
  else await rename(received, target);
  await own?.claim(target);
}

/** Rename, but refuse when something has the name already. */
async function moveToFree(from: string, to: string): Promise<void> {
  try {
    await link(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new PlaceTaken();
    // A filesystem without hard links: look first, then rename.
    const taken = await lstat(to).then(
      () => true,
      (missing: NodeJS.ErrnoException) => {
        if (missing.code === "ENOENT") return false;
        throw missing;
      },
    );
    if (taken) throw new PlaceTaken();
    return rename(from, to);
  }
  await unlink(from);
}

/**
 * Remove one of a set's files and leave the directory, even an empty one: for a caller without the set's lock, whose
 * removal of it could cross a photo that is just arriving. False when the file stays, because a local server didn't
 * make it.
 */
export async function unlinkKeepingSet(
  root: string,
  setId: string,
  name: string,
  own?: LocalOwnership,
): Promise<boolean> {
  const path = join(await photoSetDir(root, setId), name);
  if (own) return own.remove(path);
  await rm(path, { force: true });
  return true;
}

/**
 * Remove one of a set's files, and the set's directory with its last one. A file that is already gone is fine. False
 * when the file stays, because a local server didn't make it.
 */
export async function unlinkInSet(
  root: string,
  setId: string,
  name: string,
  own?: LocalOwnership,
): Promise<boolean> {
  try {
    const dir = await photoSetDir(root, setId);
    if (own) {
      if (!(await own.remove(join(dir, name)))) return false;
      if (!own.owns(dir)) return true;
    } else await rm(join(dir, name), { force: true });
    await rmdir(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
  }
  return true;
}

/** The plain files in a set's directory. */
export async function photoSetFiles(root: string, setId: string): Promise<string[]> {
  return (await readdir(await photoSetDir(root, setId), { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
}

/** Remove the files of contact sheets that have no record: a sheet that was replaced, or never recorded (#6584). */
export async function pruneSheets(
  root: string,
  setId: string,
  recorded: readonly { number: number }[],
  own?: LocalOwnership,
): Promise<void> {
  const names = await photoSetFiles(root, setId).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of names) {
    const number = sheetNumber(name);
    if (number === null || recorded.some((sheet) => sheet.number === number)) continue;
    // Another local server may be about to record the sheet it just put here.
    if (own && !own.settled(join(root, setId, name))) continue;
    await unlinkInSet(root, setId, name, own);
  }
}

/**
 * Give a file that no photo of the set accounts for a directory of its own
 * and describe it, so it is adopted and charged as any other orphan. Null
 * when it cannot be described; it then stays in the new directory, as an
 * unrecognized one does.
 */
export async function separateStray(
  brainRoot: string,
  setId: string,
  name: string,
  own?: LocalOwnership,
): Promise<NewAttachment | null> {
  const root = await attachmentRoot(brainRoot);
  const fileId = crypto.randomUUID();
  await mkdir(join(root, fileId), { mode: 0o755 });
  await own?.claim(join(root, fileId));
  await rename(join(await photoSetDir(root, setId), name), join(root, fileId, name));
  return describeOrphan(brainRoot, fileId);
}

/**
 * The photos of a directory that holds nothing but a photo set's files, or null for any other. Its contact sheets
 * are left out: which photos they show is lost with the record, and they can be made again.
 */
async function describePhotos(dir: string, names: readonly string[]): Promise<FoundPhoto[] | null> {
  const found: FoundPhoto[] = [];
  for (const name of names) {
    if (sheetNumber(name) !== null) continue;
    const number = photoNumber(name);
    if (number === null) return null;
    const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const { size } = await file.stat();
      if (size === 0 || size > ATTACHMENT_MAX_FILE_BYTES) return null;
      const bytes = await file.readFile();
      const pixels = jpegSize(bytes);
      if (!pixels) return null;
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      found.push({ number, bytes: bytes.byteLength, sha256, ...pixels });
    } finally {
      await file.close();
    }
  }
  return found;
}

/**
 * Describe a published directory with no record so it can be adopted and
 * charged: one original, or the photos of a set (#6581). Anything else is null.
 */
export async function describeOrphan(
  brainRoot: string,
  fileId: string,
): Promise<NewAttachment | null> {
  const root = await attachmentRoot(brainRoot);
  const dir = join(root, fileId);
  const entries = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile());
  if (entries.length > 1) {
    const foundPhotos = await describePhotos(
      dir,
      entries.map((entry) => entry.name),
    );
    if (!foundPhotos?.length) return null;
    return {
      fileId,
      storedName: PHOTO_SET_NAME,
      incomingName: null,
      bytes: foundPhotos.reduce((sum, photo) => sum + photo.bytes, 0),
      sha256: "",
      mediaType: "image/jpeg",
      kind: "photo-set",
      reader: "none",
      trackRejected: false,
      track: null,
      foundPhotos,
    };
  }
  if (entries.length !== 1) return null;
  const name = entries[0]!.name;
  const stat = await lstat(join(dir, name));
  if (!stat.isFile() || stat.size === 0 || stat.size > ATTACHMENT_MAX_FILE_BYTES) return null;
  const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes: Buffer;
  try {
    bytes = await file.readFile();
  } finally {
    await file.close();
  }
  const path = `${ATTACHMENT_DIR}/${fileId}/${name}`;
  const detected = detectKind(bytes, { name, mediaType: "application/octet-stream", path });
  return {
    fileId,
    storedName: name,
    incomingName: null,
    bytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    mediaType: detected.mediaType ?? "application/octet-stream",
    kind: detected.kind,
    reader: detected.reader,
    trackRejected: false,
    track: null,
  };
}

export async function removePartial(
  brainRoot: string,
  name: string,
  own?: LocalOwnership,
): Promise<void> {
  if (!/^\.[a-f0-9-]{36}\.partial$/.test(name)) return;
  const root = await attachmentRoot(brainRoot);
  // A local server's own half upload, once the process that received it is gone.
  if (own && !own.settled(join(root, name))) return;
  await discard(join(root, name), own);
}

/** Whether a local server made this directory and all it holds, and no process can still be working on it. */
export async function madeAll(dir: string, own: LocalOwnership): Promise<boolean> {
  if (!own.settled(dir)) return false;
  return (await readdir(dir)).every((name) => own.settled(join(dir, name)));
}
