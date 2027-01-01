/**
 * The program a credential-free maintenance worker runs for the application
 * route (#1648): capture planning and the index refresh after applied
 * changes, batched over their exact paths (#2835). Both evaluate the brain's config and whatever it imports, so they
 * run here, inside the worker, never in the server.
 *
 * One JSON request arrives on stdin; one JSON line answers on stdout. The
 * server treats the answer as untrusted data: code the brain supplies runs in
 * this process too (a config import, a `bunfig.toml` preload), so it could
 * have written anything. The server re-validates every path, bound and base
 * it uses from here.
 */
import { requireCore } from "../core-peer.js";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

import { maintenanceDataRoot } from "../config/env.js";
import { isProviderMasked } from "./provider-mask-refusal.js";

interface PlanRequest {
  op: "plan-add";
  root: string;
  input: Record<string, unknown>;
  masked?: string[];
  /** A turn's own index, mounted read-only (#2846). */ readonlyIndex?: boolean;
}
interface IndexRequest {
  op: "index";
  root: string;
  paths?: string[];
}
interface StorageRequest {
  op: "storage-facts";
  root: string;
  paths: string[];
}

const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;

/** Reads a brain document for the planner without following a final link; null when absent. */
function readDocument(root: string, path: string): string | null {
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === "..") || !path.endsWith(".md"))
    throw new Error("invalid document path");
  let fd: number;
  try {
    fd = openSync(
      `${root}/${path}`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_DOCUMENT_BYTES)
      throw new Error("not a readable document");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

async function main(): Promise<unknown> {
  const request = JSON.parse(await Bun.stdin.text()) as PlanRequest | IndexRequest | StorageRequest;
  // Only the trusted launch sets this separate, disposable output root.
  const root = maintenanceDataRoot() ?? request.root;
  if (request.op === "storage-facts") {
    const { inspectStorageAttachmentFacts } = requireCore<
      typeof import("@schlessera/brain/storage")
    >("storage", ["inspectStorageAttachmentFacts"], root);
    return { ok: true, facts: inspectStorageAttachmentFacts(root, request.paths) };
  }
  type Host = typeof import("@schlessera/brain/host");
  if (request.op === "plan-add") {
    const { planCapture } = requireCore<Host>("host", ["planCapture"]);
    const plan = await planCapture(
      root,
      request.input as unknown as Parameters<typeof planCapture>[1],
      // A provider-masked document is absent to planning (#2690).
      (path) => (isProviderMasked(path, request.masked ?? []) ? null : readDocument(root, path)),
      request.readonlyIndex === true,
    );
    return { ok: true, plan };
  }
  // Core limits targeted reads to the Markdown it would scan anyway.
  const paths =
    Array.isArray(request.paths) && request.paths.every((path) => typeof path === "string")
      ? request.paths
      : undefined;
  const { indexBrain } = requireCore<Host>("host", ["indexBrain"]);
  await indexBrain(root, paths);
  return { ok: true };
}

try {
  process.stdout.write(`${JSON.stringify(await main())}\n`);
} catch (error) {
  // The error's own structured code (a SQLite or errno code) travels beside
  // its text, so the host can classify the failure without reading it (#5088).
  const code = (error as { code?: unknown } | null)?.code;
  process.stdout.write(
    `${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error), ...(typeof code === "string" ? { code } : {}) })}\n`,
  );
}
