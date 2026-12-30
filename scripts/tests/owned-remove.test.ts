import { expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { requireNativeHostCleanup } from "../prove-native-host";
import { verifyIndexReleaseReproduction } from "../native-proof/verify-index-release-repro";
import {
  DEADLINE_ABORT_REASONS,
  DEADLINE_CLIENT_ERRORS,
} from "../native-proof/native-release-observation";
import { ownedCleanupComplete, verifyOwnedRemove } from "../native-proof/verify-owned-remove";
const busy = { startNs: 100, endNs: 200, errno: 16, error: "[Errno 16] busy" };
const success = { startNs: 20_000_200, endNs: 20_000_300, errno: null };
test("owned removal receipt retains EBUSY and accepts only bounded success", () => {
  expect(
    verifyOwnedRemove({ identityCaptured: true, outcome: "removed", attempts: [busy, success] }),
  ).toBe(true);
  expect(
    verifyOwnedRemove({
      identityCaptured: true,
      outcome: "removed",
      attempts: [{ startNs: 1, endNs: 2, errno: null }],
    }),
  ).toBe(true);
  for (const value of [
    undefined,
    {},
    { identityCaptured: true, outcome: "removed", attempts: [] },
    { outcome: "failed", attempts: [busy] },
    { identityCaptured: true, outcome: "removed", attempts: [{ ...busy, errno: 1 }, success] },
    { identityCaptured: true, outcome: "removed", attempts: [busy, { ...success, startNs: 201 }] },
    {
      identityCaptured: true,
      outcome: "removed",
      attempts: [busy, { ...success, startNs: 1_000_000_200, endNs: 1_000_000_300 }],
    },
    { identityCaptured: true, outcome: "removed", attempts: [busy, { ...success, errno: 16 }] },
  ])
    expect(verifyOwnedRemove(value)).toBe(false);
});
test("file-only removal and refusal controls", () => {
  const child = Bun.spawnSync(
    ["python3", "-B", join(import.meta.dir, "../native-proof/owned-remove-control.py")],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(child.exitCode, child.stderr.toString()).toBe(0);
});

const validReceipt = { identityCaptured: true, outcome: "removed", attempts: [busy, success] };
const clean = {
  kind: "cleanup",
  mounted: false,
  attached: false,
  loopCreated: false,
  backingExists: false,
  errors: [],
  removeReceipt: validReceipt,
};
test("shared cleanup rejects missing, malformed and changed ownership receipts", () => {
  expect(ownedCleanupComplete(clean)).toBe(true);
  expect(() => requireNativeHostCleanup(clean)).not.toThrow();
  for (const value of [
    null,
    {},
    ...["mounted", "attached", "loopCreated", "backingExists"].map((key) => ({
      ...clean,
      [key]: true,
    })),
    { ...clean, errors: ["original failure"] },
    { ...clean, errors: "" },
    { ...clean, removeReceipt: undefined },
    ...[
      {},
      { ...validReceipt, identityCaptured: false },
      { ...validReceipt, attempts: [] },
      { ...validReceipt, failure: "bad" },
      { ...validReceipt, attempts: [{ ...success, startNs: NaN }] },
      { ...validReceipt, attempts: [{ ...success, startNs: 2 ** 53 }] },
      { ...validReceipt, attempts: [{ ...success, startNs: -1 }] },
      { ...validReceipt, attempts: [{ ...success, endNs: 1 }] },
    ].map((removeReceipt) => ({ ...clean, removeReceipt })),
  ])
    expect(ownedCleanupComplete(value)).toBe(false);
});
test("both controller call sites require shared cleanup validation", () => {
  // Composition is an explicit controller boundary: deleting either call must fail.
  expect(readFileSync(join(import.meta.dir, "../prove-native-host.ts"), "utf8")).toContain(
    "requireNativeHostCleanup(cleanup);",
  );
  expect(
    readFileSync(join(import.meta.dir, "../native-proof/verify-index-release-repro.ts"), "utf8"),
  ).toContain('requireFact(ownedCleanupComplete(cleanup), "OWNED_CLEANUP")');
  const directory = mkdtempSync(join(tmpdir(), "owned-cleanup-control-"));
  try {
    const stderr =
      `error: NATIVE_AUTOMATIC_INDEX_COMPLETED: NativeBrainManagerError: ${DEADLINE_CLIENT_ERRORS[0]} TimeoutError: The operation timed out.\n` +
      "(fail) native hosted pi uid 0 first/warm admission, health, WebSocket, Stop and cancellation [1ms]\n" +
      ["descriptor records", "cwd records", "descriptor released just after its delete"]
        .map((name) => `(pass) ${name} [1ms]`)
        .join("\n") +
      "\n1 fail\n";
    for (const cleanup of [
      { ...clean, removeReceipt: undefined },
      { ...clean, errors: ["bad"] },
    ]) {
      writeFileSync(
        join(directory, "native-fixture.json"),
        JSON.stringify([
          {
            kind: "command",
            argv: [
              "/usr/local/bin/bun",
              "--no-env-file",
              "test",
              "--timeout",
              "30000",
              "/repo/scripts/native-proof/hosted-app.test.ts",
            ],
            code: 1,
            stderr,
          },
          cleanup,
        ]),
      );
      expect(() => requireNativeHostCleanup(cleanup)).toThrow(
        "Native hosted proof did not provide complete owned-resource cleanup evidence.",
      );
      expect(() => verifyIndexReleaseReproduction(directory, 1)).toThrow(
        "NATIVE_INDEX_RELEASE_REPRO_OWNED_CLEANUP",
      );
    }
  } finally {
    rmSync(directory, { recursive: true });
  }
});

// A complete expected-failure fixture whose only variables are the kill signals and the client's error.
const [UNKNOWN, INTERRUPTED] = DEADLINE_CLIENT_ERRORS.map(
  (wording) => `NativeBrainManagerError: ${wording}`,
);
const timedOut = `${UNKNOWN} TimeoutError: The operation timed out.`;
const requestAborted = `${UNKNOWN} AbortError [ABORT_ERR]: The operation was aborted`;
function reproduction(
  directory: string,
  signals: object[],
  clientError = timedOut,
  stderrError = clientError,
) {
  const stderr =
    `error: NATIVE_AUTOMATIC_INDEX_COMPLETED: ${stderrError}\n` +
    "(fail) native hosted pi uid 0 first/warm admission, health, WebSocket, Stop and cancellation [1ms]\n" +
    ["descriptor records", "cwd records", "descriptor released just after its delete"]
      .map((name) => `(pass) ${name} [1ms]`)
      .join("\n") +
    "\n1 fail\n";
  const run = join(directory, "run"),
    pin = {
      pid: 10,
      namespace: "mnt:[4026532000]",
      fd: 7,
      openedWallAt: 100,
      closedWallAt: 300,
      closedReason: "native-sync-failed",
    };
  mkdirSync(join(run, "native-release"), { recursive: true });
  writeFileSync(
    join(directory, "native-fixture.json"),
    JSON.stringify([
      {
        kind: "command",
        argv: [
          "/usr/local/bin/bun",
          "--no-env-file",
          "test",
          "--timeout",
          "30000",
          "/repo/scripts/native-proof/hosted-app.test.ts",
        ],
        code: 1,
        stderr,
      },
      { kind: "parent-userns-quota", unchanged: true },
      clean,
    ]),
  );
  writeFileSync(join(directory, "runner-quota.json"), JSON.stringify({ unchanged: true }));
  writeFileSync(
    join(run, "index-descendant-lifetime.json"),
    JSON.stringify({
      truncated: false,
      pinned: pin,
      records: [{ pid: 10, mountNamespace: pin.namespace, deadObservedWallAt: 200 }],
    }),
  );
  writeFileSync(
    join(run, "events.jsonl"),
    [
      { kind: "automatic_index_failed", ordinal: 1, error: clientError, wallAt: 250 },
      { kind: "automatic_index_finished", ordinal: 2, wallAt: 400 },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  );
  const coverage = {
    processesTruncated: false,
    descriptorsTruncated: false,
    referencesTruncated: false,
    namespaceReferencesTruncated: false,
    mountsTruncated: false,
  };
  const sample = {
    namespaceReferences: [{ pid: 20, fd: 7, namespace: pin.namespace }],
    references: [],
    mounts: [],
    processes: [],
    coverage,
  };
  writeFileSync(
    join(run, "native-release", "sync.json"),
    JSON.stringify({
      code: 137,
      root: { rootId: "256" },
      samples: [sample, sample, sample, sample],
      signals,
    }),
  );
  const sync = ["subvolume", "sync", "/brain-fixture", "256"];
  writeFileSync(
    join(run, "native-operations.jsonl"),
    [
      { stage: "end", command: sync, code: 137, wallAt: 200 },
      { stage: "end", command: sync, code: 0, wallAt: 300 },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  );
}
const kill = (reason?: string, signal: string | number = "SIGKILL") =>
  reason === undefined ? { signal } : { signal, abort: { reason } };

const compactSource = (text: string) =>
  text
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/,\s*\)/g, ")");

test("the expected sync kill accepts either equal deadline's abort reason and nothing else (#5027)", () => {
  // The manager's reason is the String() of the Error it aborts with; a reworded message must update the list.
  const manager = compactSource(
    readFileSync(
      join(import.meta.dir, "../../packages/host-runtime/src/server/native-brain-manager.ts"),
      "utf8",
    ),
  );
  expect(manager).toContain(
    `controller.abort(new Error("${DEADLINE_ABORT_REASONS[1].slice("Error: ".length)}"))`,
  );
  const directory = mkdtempSync(join(tmpdir(), "index-release-abort-"));
  try {
    for (const reason of DEADLINE_ABORT_REASONS) {
      reproduction(
        directory,
        [kill(reason)],
        reason === DEADLINE_ABORT_REASONS[0] ? timedOut : INTERRUPTED,
      );
      expect(verifyIndexReleaseReproduction(directory, 1).kind, reason).toBe(
        "expected-automatic-index-failure",
      );
    }
    // A redundant kill after the deadline kill (the manager's catch path) does not change what ended the process.
    reproduction(directory, [kill(DEADLINE_ABORT_REASONS[1]), kill()], INTERRUPTED);
    expect(verifyIndexReleaseReproduction(directory, 1).kind).toBe(
      "expected-automatic-index-failure",
    );
    for (const signals of [
      [kill("Error: Native release cleanup")],
      [kill()],
      [kill(DEADLINE_ABORT_REASONS[0], "SIGTERM")],
      // The first SIGKILL ended the process; a deadline kill recorded after it is not the cause.
      [kill("Error: Native release cleanup"), kill(DEADLINE_ABORT_REASONS[1])],
      [kill(), kill(DEADLINE_ABORT_REASONS[0])],
    ]) {
      reproduction(directory, signals);
      expect(() => verifyIndexReleaseReproduction(directory, 1), JSON.stringify(signals)).toThrow(
        "NATIVE_INDEX_RELEASE_REPRO_CONNECTION_ABORT",
      );
    }
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test("the expected client failure accepts either deadline outcome's wording and nothing else (#5027)", () => {
  // Both wordings are pinned to the strings the client and the manager build.
  const client = compactSource(
    readFileSync(
      join(
        import.meta.dir,
        "../../packages/host-runtime/src/server/native-brain-manager-client.ts",
      ),
      "utf8",
    ),
  );
  const manager = compactSource(
    readFileSync(
      join(import.meta.dir, "../../packages/host-runtime/src/server/native-brain-manager.ts"),
      "utf8",
    ),
  );
  expect(client).toContain(
    `new NativeBrainManagerError("unknown", \`${DEADLINE_CLIENT_ERRORS[0]} \${String(error)}\`)`,
  );
  const interrupted = DEADLINE_CLIENT_ERRORS[1].slice(0, -DEADLINE_ABORT_REASONS[1].length);
  expect(`${interrupted}${DEADLINE_ABORT_REASONS[1]}`).toBe(DEADLINE_CLIENT_ERRORS[1]);
  expect(manager).toContain(
    `new NativeBrainManagerError("unknown", \`${interrupted}\${String(running.signal.reason)}\`)`,
  );
  const directory = mkdtempSync(join(tmpdir(), "index-release-client-"));
  try {
    for (const clientError of [timedOut, requestAborted, INTERRUPTED]) {
      const reason = DEADLINE_ABORT_REASONS[clientError === INTERRUPTED ? 1 : 0];
      reproduction(directory, [kill(reason)], clientError);
      expect(verifyIndexReleaseReproduction(directory, 1).kind, clientError).toBe(
        "expected-automatic-index-failure",
      );
    }
    for (const clientError of [
      "NativeBrainManagerError: Native manager refused the operation.",
      `${INTERRUPTED.slice(0, -DEADLINE_ABORT_REASONS[1].length)}${DEADLINE_ABORT_REASONS[0]}`,
      `Error: ${DEADLINE_CLIENT_ERRORS[0]}`,
    ]) {
      reproduction(directory, [kill(DEADLINE_ABORT_REASONS[1])], clientError);
      expect(() => verifyIndexReleaseReproduction(directory, 1), clientError).toThrow(
        "NATIVE_INDEX_RELEASE_REPRO_EXACT_HOSTED_ASSERTION",
      );
    }
  } finally {
    rmSync(directory, { recursive: true });
  }
});

const [closed, managerTimeout] = DEADLINE_ABORT_REASONS;
for (const { label, signals, error, stderr, fact } of [
  {
    label: "socket reset never proves the request deadline",
    signals: [kill(closed)],
    error: `${UNKNOWN} Error: socket hang up`,
    fact: "EXACT_HOSTED_ASSERTION",
  },
  {
    label: "a manager interruption requires a manager timeout kill",
    signals: [kill(closed)],
    error: INTERRUPTED,
    fact: "CONNECTION_ABORT",
  },
  {
    label: "a lost request requires a connection-close kill",
    signals: [kill(managerTimeout)],
    error: timedOut,
    fact: "CONNECTION_ABORT",
  },
  {
    label: "an earlier numeric kill cannot be skipped",
    signals: [kill(undefined, 9), kill(closed)],
    error: timedOut,
    fact: "CONNECTION_ABORT",
  },
  {
    label: "stderr must repeat the ordinal-1 event exactly",
    signals: [kill(managerTimeout)],
    error: INTERRUPTED,
    stderr: timedOut,
    fact: "EVENT_MISMATCH",
  },
]) {
  test(`index release refuses inconsistent evidence: ${label}`, () => {
    const directory = mkdtempSync(join(tmpdir(), "index-release-inconsistent-"));
    try {
      reproduction(directory, signals, error, stderr);
      expect(() => verifyIndexReleaseReproduction(directory, 1), label).toThrow(
        `NATIVE_INDEX_RELEASE_REPRO_${fact}`,
      );
    } finally {
      rmSync(directory, { recursive: true });
    }
  });
}

test("a lone numeric SIGKILL records the same request deadline", () => {
  const directory = mkdtempSync(join(tmpdir(), "index-release-numeric-"));
  try {
    reproduction(directory, [kill(closed, 9)], requestAborted);
    expect(verifyIndexReleaseReproduction(directory, 1).kind).toBe(
      "expected-automatic-index-failure",
    );
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test("the native index control rejects a deadline failure without a successful second refresh", () => {
  const directory = mkdtempSync(join(tmpdir(), "index-release-recovery-"));
  try {
    reproduction(directory, [kill(DEADLINE_ABORT_REASONS[0])]);
    const path = join(directory, "run", "events.jsonl");
    const complete = readFileSync(path, "utf8");
    const first = complete.split("\n")[0]!;
    for (const tail of ["", "automatic_index_started", "automatic_index_failed"]) {
      writeFileSync(
        path,
        tail ? first + "\n" + JSON.stringify({ kind: tail, ordinal: 2, wallAt: 400 }) : first,
      );
      expect(() => verifyIndexReleaseReproduction(directory, 1)).toThrow(
        "NATIVE_INDEX_RELEASE_REPRO_FAILED_FIRST_RECOVERED_SECOND",
      );
    }
    writeFileSync(path, complete);
    expect(verifyIndexReleaseReproduction(directory, 1).recoveredOrdinal).toBe(2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
