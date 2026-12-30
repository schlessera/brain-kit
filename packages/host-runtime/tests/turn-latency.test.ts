import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as maintenanceWorker from "../src/server/maintenance-worker.js";
import {
  mountRowById,
  parseMountinfo,
  resolveMount,
} from "../src/server/namespace-qualification.js";
import { saveNativeObservations } from "../src/server/native-observation-storage.js";
import { readReceivedHead, readRelayRequestHead } from "../src/server/relay-response.js";
import { prepareWorkerSandboxAsync } from "../src/server/worker-sandbox-prepare.js";
import { mountPointsUnder, scanForOutsideLinks } from "../src/server/worker-mount-scan.js";
import { resolveWorkerProtection } from "../src/server/worker-protection.js";
import { isStaticNativeElf } from "../src/server/worker-rtk.js";
import { resolveScratchMount } from "../src/server/worker-scratch-mount.js";

const scratch: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function buildStaticElf64(sizeBytes: number): Buffer {
  const buf = Buffer.alloc(sizeBytes);
  // ELF64 little-endian header
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = 2; // ELFCLASS64
  buf[5] = 1; // ELFDATA2LSB
  buf.writeUInt16LE(2, 16); // ET_EXEC
  buf.writeUInt16LE(process.arch === "arm64" ? 183 : 62, 18); // EM_X86_64 / EM_AARCH64
  buf.writeBigUInt64LE(64n, 32); // e_phoff
  buf.writeUInt16LE(56, 54); // e_phentsize
  buf.writeUInt16LE(1, 56); // e_phnum
  // Single PT_LOAD program header (p_type = 1)
  buf.writeUInt32LE(1, 64);
  return buf;
}

function doneGitSteps(value: number): ReturnType<typeof maintenanceWorker.brainGitSteps> {
  return {
    next: () => ({ done: true as const, value }),
    return: (v: number) => ({ done: true as const, value: v }),
    throw: (err: unknown) => {
      throw err;
    },
    [Symbol.iterator]() {
      return this;
    },
  } as unknown as ReturnType<typeof maintenanceWorker.brainGitSteps>;
}

describe("Wave 4 host-runtime turn latency optimizations", () => {
  test("indexed resolveMount and mountRowById preserve nested resolution, tie ambiguity, and mutation safety", () => {
    const table = parseMountinfo(
      [
        "1 0 8:1 / / rw,relatime - ext4 /dev/sda1 rw",
        "10 1 0:20 / /var rw,relatime - tmpfs tmpfs rw",
        "11 10 0:21 / /var/lib/odysseus rw,relatime - tmpfs tmpfs rw",
        "12 1 0:22 / /var/lib/odysseus/masked rw,relatime - tmpfs tmpfs rw",
      ].join("\n"),
    )!;

    expect(resolveMount(table, "/var/lib/odysseus/log.md")).toEqual({ row: table[2]! });
    expect(resolveMount(table, "/var/other")).toEqual({ row: table[1]! });
    expect(mountRowById(table, 11)).toBe(table[2]!);
    expect(mountRowById(table, 999)).toBeUndefined();

    // Mutating the array invalidates the cached index by length.
    table.push({ ...table[1]!, id: 99 });
    expect(resolveMount(table, "/var/other")).toEqual({
      ambiguous: "two mounts share the mount point /var",
    });
  });

  test("resolveScratchMount settles parent-repo gitignore in a single brainGitSteps call", () => {
    const root = tempDir("odysseus-scratch-single-");
    const brain = join(root, "nested", "brain");
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(brain, { recursive: true });

    const calls: string[][] = [];
    const spy = spyOn(maintenanceWorker, "brainGitSteps").mockImplementation((_brain, args) => {
      calls.push([...args]);
      return doneGitSteps(0);
    });
    try {
      const result = resolveScratchMount(brain);
      expect(result.mount.writable).toBe(true);
      expect(calls, "PARENT_REPO_SINGLE_GIT_CHECK").toEqual([
        ["check-ignore", "-q", "--no-index", "--", ".brain/scratch"],
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test("prepareWorkerSandboxAsync skips legacyWorkspaceNote subprocess when workspaces/ is absent or codeChanges already ran", async () => {
    const root = tempDir("odysseus-legacy-ws-");
    const brain = join(root, "brain");
    mkdirSync(brain, { recursive: true });

    const gitSpy = spyOn(maintenanceWorker, "brainGitSteps").mockImplementation(() =>
      doneGitSteps(0),
    );
    const spawnSpy = spyOn(Bun, "spawn");
    try {
      const missingRes = await prepareWorkerSandboxAsync(brain, {
        legacyWorkspaceNote: true,
        areas: ["workspaces"],
      });
      expect(missingRes.noteFacts?.legacyWorkspaces).toEqual({
        writable: false,
        reason: "workspaces/ does not exist",
        missing: true,
      });
      expect(spawnSpy.mock.calls.length, "ABSENT_WORKSPACES_NO_LEGACY_SPAWN").toBe(0);

      mkdirSync(join(brain, "workspaces"), { recursive: true });
      const codeChangesRes = await prepareWorkerSandboxAsync(brain, {
        legacyWorkspaceNote: true,
        codeChanges: true,
        areas: ["workspaces"],
      });
      expect(codeChangesRes.noteFacts?.legacyWorkspaces?.writable).toBe(true);
      expect(spawnSpy.mock.calls.length, "CODE_CHANGES_REUSES_WORKSPACES_NO_SPAWN").toBe(0);
    } finally {
      spawnSpy.mockRestore();
      gitSpy.mockRestore();
    }
  });

  test("scanForOutsideLinks and resolveWorkerProtection detect outside hardlinks while allowing internal ones", () => {
    const root = tempDir("odysseus-scan-");
    const brain = join(root, "brain");
    const outside = join(root, "outside.txt");
    mkdirSync(join(brain, "area"), { recursive: true });
    writeFileSync(outside, "Trojan secret");
    writeFileSync(join(brain, "area", "a.txt"), "internal");
    linkSync(join(brain, "area", "a.txt"), join(brain, "area", "b.txt"));
    linkSync(outside, join(brain, "area", "leak.txt"));

    const scan = scanForOutsideLinks(brain, join(brain, "area"));
    expect(scan.outside).toEqual(["area/leak.txt"]);

    const rootMounts = mountPointsUnder("/");
    expect(rootMounts).toContain("/");

    // Remove the outside hardlink so resolveWorkerProtection verifies a clean brain.
    rmSync(join(brain, "area", "leak.txt"));
    const prot = resolveWorkerProtection(brain, { paths: ["context/policies"] });
    expect(prot.reason).toBeUndefined();
    expect(prot.protection.paths.some((p) => p.rel === "context/policies")).toBe(true);
  });

  test("isStaticNativeElf caches verified >=64 KiB static ELF binaries and invalidates on overwrite", () => {
    const dir = tempDir("odysseus-elf-");
    const bin = join(dir, "rtk-static");
    writeFileSync(bin, buildStaticElf64(70 * 1024));

    const openSpy = spyOn(fs, "openSync");
    try {
      expect(isStaticNativeElf(bin)).toBe(true);
      expect(isStaticNativeElf(bin)).toBe(true);
      const opens = openSpy.mock.calls.filter(([p]) => p === bin).length;
      expect(opens, "STATIC_ELF_CACHE_HITS").toBe(1);
    } finally {
      openSpy.mockRestore();
    }

    // Overwrite with an invalid binary (different size) — cache must miss immediately.
    writeFileSync(bin, Buffer.alloc(71 * 1024, 0x41));
    expect(isStaticNativeElf(bin), "STATIC_ELF_CACHE_INVALIDATES_ON_CHANGE").toBe(false);
  });

  test("readRelayRequestHead computes header bytes once and matches readReceivedHead exactly", () => {
    const headers = new Headers({
      "content-type": "application/json",
      "x-odysseus-voyage": "ithaca-2026-07-12",
    });
    const forEachSpy = spyOn(headers, "forEach");
    let headCharged = 0;
    try {
      const reqHead = readRelayRequestHead("POST /v1/messages HTTP/1.1", headers, {
        remaining: () => 1024 * 1024,
        charge: (n) => {
          headCharged += n;
          return undefined;
        },
      });
      expect(reqHead.failure).toBeUndefined();
      expect(forEachSpy.mock.calls.length, "REQUEST_HEAD_SINGLE_PASS").toBe(1);
    } finally {
      forEachSpy.mockRestore();
    }

    let rawCharged = 0;
    readReceivedHead(
      "POST /v1/messages HTTP/1.1",
      [...headers].flat(),
      {
        remaining: () => 1024 * 1024,
        charge: (n) => {
          rawCharged += n;
          return undefined;
        },
      },
      1024,
    );
    expect(headCharged, "HEADER_BYTES_EXACT_MATCH").toBe(rawCharged);
  });

  test("saveNativeObservations resolves brainPath once and skips rm after successful rename", async () => {
    const root = tempDir("odysseus-obs-save-");
    const brain = join(root, "brain");
    const obsDir = join(root, "obs");
    mkdirSync(brain, { recursive: true });
    mkdirSync(obsDir, { recursive: true });

    const realpathSpy = spyOn(fsp, "realpath");
    const rmSpy = spyOn(fsp, "rm");
    try {
      await saveNativeObservations(
        { directory: obsDir, brainPath: brain, sessionId: "voyage-1" },
        { incomplete: false, observed: [] },
      );
      const brainRealpaths = realpathSpy.mock.calls.filter(([p]) => p === brain).length;
      expect(brainRealpaths, "SAVE_OBSERVATIONS_SINGLE_BRAIN_REALPATH").toBe(1);
      expect(rmSpy.mock.calls.length, "SAVE_OBSERVATIONS_NO_POST_RENAME_RM").toBe(0);
    } finally {
      realpathSpy.mockRestore();
      rmSpy.mockRestore();
    }
  });
});
