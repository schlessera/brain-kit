import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  renameSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeBrainManagerClient } from "../src/server/native-brain-manager-client";
import {
  NativeBrainManagerError,
  nativeManagerRequest,
  REFERENCE_POOL_CHECKPOINT_BYTES,
  NATIVE_CONTROL_BYTES,
} from "../src/server/native-brain-manager-protocol";
import {
  serveNativeBrainRequests,
  validateNativeBrainManagerConfig,
} from "../src/server/native-brain-manager";
import {
  createPoolCheckpoint,
  parsePoolObservation,
  poolCheckpointError,
  referencePoolAccounting,
  referencePoolGrowth,
  referencePoolMount,
  reservePhysical,
  poolReservationFactor,
  validateNativeReferencePoolConfig,
  REFERENCE_POOL_GROWTH_THRESHOLDS,
  REFERENCE_POOL_COMBINED_BYTES,
  REFERENCE_POOL_OPERATION_BYTES,
  REFERENCE_POOL_QGROUP,
  type PoolIntent,
  type PoolObservation,
  type QualifiedReferencePoolConfig,
} from "../src/server/native-reference-pool";

const MIB = 1024 ** 2;
const ID = "11111111-1111-4111-8111-111111112428",
  SECOND = "22222222-2222-4222-8222-222222222428";
const store = {
  storePath: "/mnt/odysseus",
  devicePath: "/dev/odysseus",
  socketPath: "/run/odysseus/native.sock",
  appGid: 1000,
  fsid: "11111111-1111-4111-8111-111111111790",
  brainUuid: "11111111111141118111111111111790",
  capacityBytes: 1024 ** 3,
  recoveryReserveBytes: 4096,
};
const pool = () => ({
  storePath: "/srv/ithaca-reference",
  devicePath: "/dev/ithaca-reference",
  fsid: "33333333-3333-4333-8333-333333332428",
  emergencyBytes: 4 * MIB,
  physicalFloorBytes: 64 * MIB,
  combinedLimitBytes: 256 * MIB,
  operationLimitBytes: 32 * MIB,
});
const limits = (): QualifiedReferencePoolConfig => validateNativeReferencePoolConfig(pool(), store);
const COMBINED = String((1n << 48n) | 2428n);
const qgroup = (referenced: number, limit = 0) => ({
  referenced,
  exclusive: referenced,
  max_referenced: limit,
  max_exclusive: limit,
  limit_flags: limit ? 3 : 0,
  rsv_data: 0,
  rsv_meta_pertrans: 0,
  rsv_meta_prealloc: 0,
});
const space = (profile: string, used: number) => ({
  profiles: [profile],
  disk_used: used,
  disk_total: 64 * MIB,
  bytes_used: profile === "dup" ? used / 2 : used,
  bytes_reserved: 0,
  bytes_may_use: 0,
  bytes_pinned: 0,
});
function observation(
  roots: Array<{ id: string; rootId: string; referenced: number; limit?: number }>,
  data: number,
  metadata: number,
): PoolObservation {
  return {
    stable: true,
    reads: 2,
    generation: "40",
    mode: "squota",
    inconsistent: "0",
    override: "0",
    nodesize: 16384,
    sectorsize: 4096,
    features: ["free_space_tree", "no_holes", "simple_quota", "skinny_metadata"],
    statusFlags: "17",
    enableGeneration: "6",
    spaces: {
      data: space("single", data),
      metadata: space("dup", metadata),
      system: space("dup", 32768),
    },
    qgroups: {
      "0/5": qgroup(16384),
      [REFERENCE_POOL_QGROUP]: qgroup(
        roots.reduce((sum, root) => sum + root.referenced, 0),
        256 * MIB,
      ),
      ...Object.fromEntries(
        roots.map((root) => [`0/${root.rootId}`, qgroup(root.referenced, root.limit ?? 32 * MIB)]),
      ),
    },
    relations: roots.map((root) => [root.rootId, COMBINED] as [string, string]),
    subvolumes: roots.map((root) => ({
      rootId: root.rootId,
      parentId: "5",
      dirId: "257",
      name: root.id,
    })),
    dropping: [],
  };
}
const intent = (
  id: string,
  rootId: string | null,
  state: PoolIntent["state"],
  from: string | null = null,
): PoolIntent => ({
  version: 1,
  fsid: pool().fsid,
  id,
  purpose: from ? "worktree" : "source",
  from,
  allowanceBytes: 32 * MIB,
  state,
  root: rootId ? { rootId, uuid: "a".repeat(32), otransid: "10" } : null,
  path: null,
  ownerBytes: null,
  reason: null,
  view: null,
  access: null,
  reservedGeneration: "9",
});
const VIEW = "44444444-4444-4444-8444-444444442429";
const account = (observed: PoolObservation, intents: PoolIntent[]) =>
  referencePoolAccounting({
    observation: observed,
    intents,
    limits: limits(),
    rootsDirId: "257",
    emergencyAllocatedBytes: 4 * MIB,
    emergencyIntact: true,
    viewDirIds: new Map([["900", VIEW]]),
  });

test("pool operations accept only generated identities and bounded allowances, never host paths", () => {
  for (const operation of [
    {
      operation: "poolCreate",
      id: ID,
      purpose: "source",
      from: null,
      allowanceBytes: MIB,
      path: "/srv/other",
    },
    { operation: "poolCreate", id: "../roots", purpose: "source", from: null, allowanceBytes: MIB },
    { operation: "poolCreate", id: ID, purpose: "cache", from: null, allowanceBytes: MIB },
    {
      operation: "poolCreate",
      id: ID,
      purpose: "worktree",
      from: "/srv/ithaca",
      allowanceBytes: MIB,
    },
    { operation: "poolRelease", id: ID, recursive: true },
    { operation: "poolStatus", fsid: pool().fsid },
  ])
    expect(nativeManagerRequest.safeParse(operation).success, "REFERENCE_POOL_NO_CALLER_PATH").toBe(
      false,
    );
  expect(
    nativeManagerRequest.parse({
      operation: "poolCreate",
      id: SECOND,
      purpose: "worktree",
      from: ID,
      allowanceBytes: MIB,
    }).operation,
  ).toBe("poolCreate");
});

test("pool configuration is a separate volume with explicit finite page-aligned bounds and the ruled defaults", () => {
  const fixed = validateNativeReferencePoolConfig(
    { ...pool(), combinedLimitBytes: undefined, operationLimitBytes: undefined },
    store,
  );
  expect(
    [fixed.combinedLimitBytes, fixed.operationLimitBytes],
    "REFERENCE_POOL_RULED_DEFAULTS",
  ).toEqual([10 * 1024 ** 3, 2 * 1024 ** 3]);
  expect([REFERENCE_POOL_COMBINED_BYTES, REFERENCE_POOL_OPERATION_BYTES]).toEqual([
    10 * 1024 ** 3,
    2 * 1024 ** 3,
  ]);
  for (const input of [
    { ...pool(), fsid: store.fsid },
    { ...pool(), storePath: "/mnt/odysseus/reference" },
    { ...pool(), storePath: "/mnt" },
    { ...pool(), operationLimitBytes: 512 * MIB },
    { ...pool(), emergencyBytes: 4097 },
    { ...pool(), physicalFloorBytes: 0 },
    { ...pool(), combinedLimitBytes: Infinity },
    { ...pool(), maxIdentities: 0 },
    { ...pool(), headroomLedgerPath: "relative/ledger" },
    { ...pool(), devicePath: "/dev/../sda" },
  ])
    expect(
      () => validateNativeReferencePoolConfig(input as never, store),
      "REFERENCE_POOL_SEPARATE_FINITE_CONFIG",
    ).toThrow();
  expect(
    () =>
      validateNativeBrainManagerConfig({
        ...store,
        referencePool: { ...pool(), fsid: store.fsid },
      }),
    "REFERENCE_POOL_VALIDATED_WITH_MANAGER",
  ).toThrow();
  expect(() => validateNativeBrainManagerConfig({ ...store, referencePool: pool() })).not.toThrow();
});

test("pool mount is one top-level read-write tree with no unmanaged alias or nested mount", () => {
  const top =
    "51 25 7:2429 / /srv/ithaca-reference rw,nosuid,nodev - btrfs /dev/ithaca-reference rw,discard=async,subvolid=5,subvol=/\n";
  const device = "/dev/ithaca-reference";
  expect(referencePoolMount(top, "/srv/ithaca-reference", device).options).toContain(
    "discard=async",
  );
  expect(() =>
    referencePoolMount(
      top + "52 25 0:41 /roots/x /run/view ro - btrfs /dev/ithaca-reference ro\n",
      "/srv/ithaca-reference",
      device,
    ),
  ).not.toThrow();
  expect(() =>
    referencePoolMount(
      top + "52 25 0:41 /views/x /run/reference ro - btrfs /dev/ithaca-reference ro\n",
      "/srv/ithaca-reference",
      device,
    ),
  ).not.toThrow();
  for (const input of [
    top.replace("btrfs", "ext4"),
    top.replace(" / /srv", " /roots /srv"),
    top.replace("btrfs /dev/ithaca-reference", "btrfs /dev/other"),
    top + "52 25 0:41 / /srv/alias rw - btrfs /dev/ithaca-reference rw\n",
    top + "53 51 0:40 / /srv/ithaca-reference/roots/x rw - tmpfs tmpfs rw\n",
    top.replace("rw,discard=async", "rw,user_subvol_rm_allowed"),
  ])
    expect(
      () => referencePoolMount(input, "/srv/ithaca-reference", device),
      "REFERENCE_POOL_ONE_PRESENTED_CAPACITY",
    ).toThrow();
});

test("observations with missing or malformed counters are unknown evidence", () => {
  const good = observation([], 0, 262144);
  expect(parsePoolObservation(good)).toBe(good);
  for (const broken of [
    { ...good, generation: 40 },
    { ...good, spaces: { ...good.spaces, metadata: undefined } },
    { ...good, qgroups: { "0/5": { ...qgroup(0), referenced: -1 } } },
    { ...good, relations: [["1", "x"]] },
    { ...good, subvolumes: [{ rootId: "256" }] },
  ])
    expect(
      () => parsePoolObservation(broken),
      "REFERENCE_POOL_INCOMPLETE_EVIDENCE_REFUSES",
    ).toThrow(/incomplete/);
});

test("aggregate is the filesystem's unique physical allocation with replication, not a sum of root charges", () => {
  // A sealed 40 MiB source and a snapshot that wrote 4 MiB: squota charges each
  // extent once to its owner, and disk_used holds the union with DUP metadata.
  const observed = observation(
    [
      { id: ID, rootId: "256", referenced: 40 * MIB },
      { id: SECOND, rootId: "257", referenced: 4 * MIB },
    ],
    44 * MIB,
    2 * MIB,
  );
  const { accounting, refusal } = account(observed, [
    intent(ID, "256", "sealed"),
    intent(SECOND, "257", "writable", ID),
  ]);
  expect(refusal).toBeNull();
  expect(accounting.aggregateBytes, "REFERENCE_POOL_UNION_INCLUDES_METADATA_REPLICATION").toBe(
    44 * MIB + 2 * MIB + 32768,
  );
  // Summing what each root references would charge the source again for its snapshot.
  expect(accounting.chargedBytes, "REFERENCE_POOL_SHARED_EXTENT_CHARGED_ONCE").toBeLessThan(
    2 * 40 * MIB,
  );
  expect(accounting.chargedBytes, "REFERENCE_POOL_EMERGENCY_OUTSIDE_BUDGET").toBe(
    accounting.aggregateBytes - 4 * MIB,
  );
  expect(accounting.ownerBytes).toBe(44 * MIB + 16384);
  expect(accounting.globalBytes).toBe(accounting.aggregateBytes - accounting.ownerBytes);
  expect(accounting.reservationFactor, "REFERENCE_POOL_FACTOR_FROM_ACTUAL_PROFILES").toEqual({
    numerator: 17,
    denominator: 8,
  });
  expect(accounting.pendingBytes, "REFERENCE_POOL_WRITABLE_REMAINDER_RESERVED").toBe(
    reservePhysical(28 * MIB, accounting.reservationFactor),
  );
  expect(accounting.availableBytes).toBe(
    256 * MIB - accounting.chargedBytes - accounting.pendingBytes,
  );
});

test("materialized bytes replace their reservation instead of being charged twice", () => {
  const factor = poolReservationFactor({ data: space("single", 0), metadata: space("dup", 0) });
  const before = account(observation([{ id: ID, rootId: "256", referenced: 0 }], 0, MIB), [
    intent(ID, "256", "writable"),
  ]).accounting;
  const after = account(
    observation([{ id: ID, rootId: "256", referenced: 16 * MIB }], 16 * MIB, MIB),
    [intent(ID, "256", "writable")],
  ).accounting;
  expect(after.pendingBytes, "REFERENCE_POOL_CONSUMED_RESERVATION_RELEASED").toBe(
    before.pendingBytes - (reservePhysical(32 * MIB, factor) - reservePhysical(16 * MIB, factor)),
  );
  expect(
    after.chargedBytes + after.pendingBytes,
    "REFERENCE_POOL_NO_DUPLICATE_MATERIALIZED_CHARGE",
  ).toBeLessThanOrEqual(before.chargedBytes + before.pendingBytes);
  // Kernel reservations (delalloc) are not yet in disk_used and must not release reservation.
  const delalloc = observation([{ id: ID, rootId: "256", referenced: 0 }], 0, MIB);
  delalloc.qgroups["0/256"]!.rsv_data = 16 * MIB;
  expect(
    account(delalloc, [intent(ID, "256", "writable")]).accounting.pendingBytes,
    "REFERENCE_POOL_INFLIGHT_STAYS_RESERVED",
  ).toBe(before.pendingBytes);
  const reserved = account(observation([], 0, MIB), [intent(ID, null, "reserved")]).accounting;
  expect(reserved.pendingBytes, "REFERENCE_POOL_RESERVED_BEFORE_WORK").toBe(
    reservePhysical(32 * MIB, factor),
  );
});

test("deleted roots keep their measured owner charge until squota shows it gone", () => {
  const observed = observation(
    [{ id: SECOND, rootId: "257", referenced: 4 * MIB }],
    44 * MIB,
    2 * MIB,
  );
  observed.qgroups["0/256"] = qgroup(40 * MIB, 32 * MIB);
  observed.relations.push(["256", COMBINED]);
  const { accounting, owner, refusal } = account(observed, [
    intent(ID, "256", "deleted"),
    intent(SECOND, "257", "writable", ID),
  ]);
  expect(refusal).toBeNull();
  expect(owner.get(ID), "REFERENCE_POOL_SHARED_REFERENCE_PREVENTS_CREDIT").toBe(40 * MIB);
  expect(accounting.chargedBytes).toBeGreaterThan(40 * MIB);
});

// Use the very operation the pool exposes to the manager. Only the volume
// measurements and snapshot backend are doubles. The destination and Unix
// transport are real, and the fixture never starts a native helper.
for (const retained of [false, true])
  test(`pool checkpoint propagates the actual measurement refusal (retained: ${retained})`, async () => {
    const root = mkdtempSync(join(tmpdir(), "ithaca-checkpoint-"));
    const socketPath = join(root, "manager.sock");
    const id = VIEW;
    const source = intent(SECOND, "257", "writable", ID);
    const intents = new Map([[SECOND, source]]);
    if (retained)
      intents.set(id, {
        ...intent(id, null, "reserved", SECOND),
        purpose: "checkpoint",
        allowanceBytes: REFERENCE_POOL_CHECKPOINT_BYTES,
      });
    const before = structuredClone(intents);
    const observed = observation([{ id: SECOND, rootId: "257", referenced: MIB }], 16 * MIB, MIB);
    observed.stable = false;
    const calls: string[] = [];
    const directory = join(root, "roots");
    mkdirSync(directory);
    const { dev, ino } = statSync(directory, { bigint: true });
    const checkpoint = createPoolCheckpoint({
      intents,
      forgotten: new Set(),
      directory: { path: directory, dev, ino },
      maxIdentities: retained ? intents.size : limits().maxIdentities,
      emergencyConsumed: () => false,
      async measure() {
        calls.push("measure");
        return { observation: observed, ...account(observed, [...intents.values()]) };
      },
      async headroom(operation) {
        calls.push(operation);
        return 0;
      },
      async verifyRoot(worktree) {
        calls.push(worktree.id);
        return { readOnly: false };
      },
      async checkpointRecord() {
        throw Error("No sealed checkpoint in this fixture");
      },
      async createCheckpoint(request, generation) {
        calls.push(`create:${generation}`);
        mkdirSync(join(directory, request.id));
        throw Error("Snapshot backend reached");
      },
    });
    const server = serveNativeBrainRequests(socketPath, {
      async run(request, signal) {
        if (request.operation !== "poolCheckpoint") throw Error("Unexpected operation");
        return Response.json(await checkpoint(request, signal));
      },
    });
    try {
      const client = createNativeBrainManagerClient({ socketPath });
      const refused = async () => {
        calls.length = 0;
        const error = await client.poolCheckpoint(id, SECOND).then(
          () => {
            throw Error("Expected a changing measurement");
          },
          (error: NativeBrainManagerError) => error,
        );
        expect(error).toBeInstanceOf(NativeBrainManagerError);
        expect(error.code).toBe("unavailable");
        expect(intents).toEqual(before);
        expect(calls).not.toContain("ledger");
        return error;
      };
      const destination = join(directory, id);
      // Stable measurements continue to charge new identities exactly once.
      observed.stable = true;
      await expect(checkpoint({ id, from: SECOND })).rejects.toThrow("Snapshot backend reached");
      expect(calls, "CHECKPOINT_STABLE_RESERVATION").toEqual(
        retained ? ["measure", "create:null"] : ["measure", "ledger", "create:40"],
      );
      rmSync(destination, { recursive: true });
      observed.stable = false;
      const clean = await refused();
      expect(clean.checkpointRefusal, `CHECKPOINT_PRODUCTION_PROPAGATION_${retained}`).toBe(
        "changing",
      );
      expect(calls).toEqual(retained ? ["measure", SECOND] : ["measure", "ledger-inspect", SECOND]);
      for (const kind of ["file", "directory", "dangling", "missing", "replaced", "unreadable"]) {
        if (kind === "file") writeFileSync(destination, "Ithaca");
        if (kind === "directory") mkdirSync(destination);
        if (kind === "dangling") symlinkSync("absent", destination);
        if (kind === "missing") renameSync(directory, join(root, "parked"));
        if (kind === "replaced") mkdirSync(directory);
        if (kind === "unreadable") {
          rmSync(directory, { recursive: true });
          symlinkSync("roots", directory);
        }
        const mixed = await refused();
        expect(mixed.message).toBe(clean.message);
        expect(
          mixed.checkpointRefusal,
          `CHECKPOINT_DESTINATION_${retained}_${kind}`,
        ).toBeUndefined();
        expect(calls).toEqual(["measure"]);
        if (kind === "file" && retained) {
          observed.stable = true;
          calls.length = 0;
          await expect(checkpoint({ id, from: SECOND })).rejects.toMatchObject({ code: "EEXIST" });
          expect(calls).toEqual(["measure", "create:null"]);
          expect(intents).toEqual(before);
          observed.stable = false;
        }
        if (["file", "directory", "dangling"].includes(kind))
          rmSync(destination, { recursive: true });
      }
    } finally {
      await server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

async function changingRefusal(
  observed: PoolObservation,
  records: PoolIntent[],
  allocated: number,
  reserved: boolean,
  emergencyIntact = true,
) {
  const result = referencePoolAccounting({
    observation: observed,
    intents: records,
    limits: limits(),
    rootsDirId: "257",
    emergencyAllocatedBytes: allocated,
    emergencyIntact,
  });
  expect(result.refusal?.code).toBe("changing");
  expect(result.accounting.availableBytes).toBeGreaterThan(2_228_224);
  const error = await poolCheckpointError(result.refusal!, result, {
    reservation: reserved
      ? null
      : {
          accounting: result.accounting,
          emergencyConsumed: false,
          identities: records.length,
          maxIdentities: limits().maxIdentities,
          headroom: async () => null,
        },
    occupied: () => false,
    verifySource: async () => ({ readOnly: false }),
  });
  expect(error.code).toBe("unavailable");
  expect(error.message).toBe(result.refusal!.message);
  return error.checkpointRefusal;
}

test("a changing checkpoint needs measured emergency blocks even if truncation did not set the flag", async () => {
  const observed = observation([{ id: SECOND, rootId: "257", referenced: MIB }], 16 * MIB, MIB);
  const records = [intent(SECOND, "257", "writable", ID)];
  const truncated = referencePoolAccounting({
    observation: observed,
    intents: records,
    limits: limits(),
    rootsDirId: "257",
    emergencyAllocatedBytes: 0,
    emergencyIntact: false,
  });
  expect(truncated.refusal, "CHECKPOINT_EMERGENCY_ADMISSION_UNCHANGED").toBeNull();
  expect(truncated.accounting.chargedBytes).toBe(truncated.accounting.aggregateBytes);
  observed.stable = false;
  // A failed fsync after ftruncate leaves emergencyConsumed false. lstat
  // then reports zero blocks, just as a failed allocation read does.
  for (const [profile, factor] of [
    ["single", 1],
    ["dup", 2],
  ] as const) {
    observed.spaces.data.profiles = [profile];
    const full = pool().emergencyBytes * factor;
    for (const reserved of [false, true]) {
      expect(
        await changingRefusal(observed, records, full, reserved, false),
        "CHECKPOINT_EMERGENCY_UNVERIFIED_FILE",
      ).toBeUndefined();
    }
    for (const allocated of [0, full - 4096 * factor, full, 32 * MIB]) {
      for (const reserved of [false, true]) {
        expect(
          await changingRefusal(observed, records, allocated, reserved),
          `CHECKPOINT_EMERGENCY_${profile}_${allocated}_${reserved}`,
        ).toBe(allocated === full ? "changing" : undefined);
      }
    }
  }
});

test("a changing checkpoint needs quota evidence for every live root", async () => {
  const remove = (value: PoolObservation, id: string) => {
    delete value.qgroups[`0/${id}`];
    value.relations = value.relations.filter(([child]) => child !== id);
  };
  const records = [intent(ID, "256", "sealed"), intent(SECOND, "257", "writable", ID)];
  for (const fault of [
    "missing",
    "orphan-relation",
    "membership",
    "sibling",
    "limit",
    "sealed-limit",
    "sealed-flags",
    "combined",
    "unowned-relation",
    "dropping",
    "intact",
  ]) {
    const observed = observation(
      [
        { id: ID, rootId: "256", referenced: MIB },
        { id: SECOND, rootId: "257", referenced: MIB },
      ],
      16 * MIB,
      MIB,
    );
    if (fault === "missing") remove(observed, "257");
    if (fault === "orphan-relation") delete observed.qgroups["0/257"];
    if (fault === "membership") observed.relations.pop();
    if (fault === "sibling") remove(observed, "256");
    if (fault === "limit") observed.qgroups["0/257"]!.max_exclusive = 0;
    if (fault === "sealed-limit") observed.qgroups["0/256"]!.max_referenced = 0;
    if (fault === "sealed-flags") observed.qgroups["0/256"]!.limit_flags = 1;
    if (fault === "combined") observed.qgroups[REFERENCE_POOL_QGROUP]!.max_exclusive = 0;
    if (fault === "unowned-relation") observed.relations.push(["259", COMBINED]);
    if (fault === "dropping") {
      observed.subvolumes.pop();
      observed.dropping.push("257");
    }
    // Diagnosis must not change the existing stable admission decision.
    if (fault === "missing" || fault === "sibling")
      expect(
        account(observed, records).refusal,
        "CHECKPOINT_QUOTAS_ADMISSION_UNCHANGED",
      ).toBeNull();
    observed.stable = false;
    for (const reserved of [false, true]) {
      expect(
        await changingRefusal(observed, records, pool().emergencyBytes, reserved),
        `CHECKPOINT_QUOTAS_${fault}_${reserved}`,
      ).toBe(fault === "intact" ? "changing" : undefined);
    }
  }
});

test("a changing checkpoint needs quotas until a root has finished dropping", async () => {
  const observed = observation([{ id: SECOND, rootId: "257", referenced: MIB }], 16 * MIB, MIB);
  observed.stable = false;
  const records = [intent(ID, "256", "deleted"), intent(SECOND, "257", "writable", ID)];
  const refusal = () => changingRefusal(observed, records, pool().emergencyBytes, false);
  observed.dropping.push("256");
  expect(await refusal(), "CHECKPOINT_DROPPING_MISSING_GROUP").toBeUndefined();
  observed.qgroups["0/256"] = qgroup(0, 32 * MIB);
  observed.relations.push(["256", COMBINED]);
  expect(await refusal(), "CHECKPOINT_DROPPING_WITH_GROUP").toBe("changing");
  observed.dropping = [];
  records[0]!.state = "reclaimed";
  expect(await refusal(), "CHECKPOINT_EMPTY_LEFTOVER").toBe("changing");
  delete observed.qgroups["0/256"];
  observed.relations.pop();
  expect(await refusal(), "CHECKPOINT_RECLAIMED").toBe("changing");
});

test("a changing checkpoint needs every applicable admission check, without reserving", async () => {
  const needed = 2_228_224;
  for (const fault of [
    "short",
    "exact",
    "dedicated",
    "emergency",
    "identities",
    "occupied",
    "unreadable",
    "headroom",
    "ledger",
    "read-only",
    "identity",
    "cancelled",
    "reserved",
    "reserved-source",
  ]) {
    const observed = observation([], 8 * MIB, MIB);
    const reserved = fault.startsWith("reserved");
    observed.stable = false;
    const available = fault === "short" || reserved ? 2 * MIB : needed;
    observed.spaces.data.disk_used += account(observed, []).accounting.availableBytes - available;
    const result = account(observed, []);
    expect(result.accounting.availableBytes).toBe(available);
    expect(result.refusalCount).toBe(1);
    const actions: string[] = [];
    const signal = new AbortController();
    const error = await poolCheckpointError(result.refusal!, result, {
      reservation: reserved
        ? null
        : {
            accounting: result.accounting,
            emergencyConsumed: fault === "emergency",
            identities: fault === "identities" ? 2 : 1,
            maxIdentities: 2,
            headroom: async (mode) => {
              actions.push(mode);
              if (fault === "ledger") throw Error("Unreadable ledger");
              return fault === "dedicated" ? null : fault === "headroom" ? -1 : 0;
            },
          },
      occupied: () => {
        actions.push("destination");
        if (fault === "unreadable") throw Error("Cannot verify destination");
        return fault === "occupied";
      },
      verifySource: async () => {
        actions.push("source");
        if (fault === "identity") throw Error("Source changed");
        if (fault === "cancelled") signal.abort();
        return { readOnly: fault === "read-only" || fault === "reserved-source" };
      },
      signal: signal.signal,
    });
    expect(error.code).toBe("unavailable");
    expect(error.checkpointRefusal, `CHECKPOINT_ADMISSION_${fault}`).toBe(
      fault === "exact" || fault === "dedicated" || fault === "reserved" ? "changing" : undefined,
    );
    expect(actions, "CHECKPOINT_DIAGNOSTIC_NEVER_REGISTERS_HEADROOM").not.toContain("ledger");
    if (fault === "exact") expect(actions).toEqual(["destination", "ledger-inspect", "source"]);
    if (reserved) expect(actions).toEqual(["destination", "source"]);
  }
});

test("only an otherwise valid changing pool measurement can qualify a checkpoint", async () => {
  for (const fault of ["none", "inconsistent", "profile", "capacity", "ownership"]) {
    const observed = observation([], 8 * MIB, MIB);
    observed.stable = false;
    if (fault === "inconsistent") observed.inconsistent = "1";
    if (fault === "profile") observed.spaces.data.profiles = ["raid1"];
    if (fault === "capacity") observed.spaces.data.disk_used = 300 * MIB;
    if (fault === "ownership") observed.qgroups["1/77"] = qgroup(MIB);
    const result = account(observed, []);
    expect(result.refusal?.code, "POOL_STATUS_KEEPS_FIRST_REFUSAL").toBe("changing");
    const error = await poolCheckpointError(result.refusal!, result, {
      reservation: null,
      occupied: () => false,
      verifySource: async () => ({ readOnly: false }),
    });
    expect(error.code).toBe("unavailable");
    expect(error.checkpointRefusal, `POOL_CHECKPOINT_EXCLUSIVE_CAUSE_${fault}`).toBe(
      fault === "none" ? "changing" : undefined,
    );
  }
});

test("unexplained allocation evidence refuses admission while status still reports", () => {
  const base = () => observation([{ id: ID, rootId: "256", referenced: MIB }], MIB, MIB);
  const cases: Array<[string, (value: PoolObservation) => void, RegExp]> = [
    [
      "changing",
      (value) => {
        value.stable = false;
      },
      /changed between consistent reads/,
    ],
    [
      "full qgroups",
      (value) => {
        value.mode = "qgroup";
      },
      /simple quotas/,
    ],
    [
      "override",
      (value) => {
        value.override = "1";
      },
      /quota_override/,
    ],
    [
      "inconsistent",
      (value) => {
        value.inconsistent = "1";
      },
      /inconsistent/,
    ],
    [
      "mixed",
      (value) => {
        value.features.push("mixed_groups");
      },
      /mixed_groups/,
    ],
    [
      "profile",
      (value) => {
        value.spaces.data.profiles = ["raid1"];
      },
      /profile/,
    ],
    [
      "converting",
      (value) => {
        value.spaces.metadata.profiles = ["dup", "single"];
      },
      /profile/,
    ],
    [
      "foreign qgroup",
      (value) => {
        value.qgroups["1/77"] = qgroup(0);
      },
      /no recorded owner/,
    ],
    [
      "foreign relation",
      (value) => {
        value.relations.push(["256", String((1n << 48n) | 77n)]);
      },
      /unrecorded qgroup relation/,
    ],
    [
      "outside combined",
      (value) => {
        value.relations = [];
      },
      /outside the combined allowance/,
    ],
    [
      "unrecorded root",
      (value) => {
        value.subvolumes.push({ rootId: "300", parentId: "5", dirId: "257", name: SECOND });
      },
      /no recorded identity/,
    ],
    [
      "nested root",
      (value) => {
        value.subvolumes.push({ rootId: "301", parentId: "256", dirId: "256", name: "nested" });
      },
      /nested/,
    ],
    [
      "combined limit changed",
      (value) => {
        value.qgroups[REFERENCE_POOL_QGROUP]!.max_referenced = 0;
      },
      /combined kernel limit/,
    ],
    [
      "root limit lost",
      (value) => {
        value.qgroups["0/256"]!.limit_flags = 0;
      },
      /lost its kernel allowance/,
    ],
  ];
  for (const [name, change, message] of cases) {
    const observed = base();
    change(observed);
    const result = account(observed, [intent(ID, "256", "writable")]);
    expect(
      result.refusal?.message,
      `REFERENCE_POOL_REFUSES_${name.toUpperCase().replaceAll(" ", "_")}`,
    ).toMatch(message);
    expect(result.accounting.aggregateBytes, "REFERENCE_POOL_STATUS_STILL_REPORTS").toBeGreaterThan(
      0,
    );
  }
  const predates = base();
  expect(
    account(predates, [
      {
        ...intent(ID, "256", "writable"),
        root: { rootId: "256", uuid: "a".repeat(32), otransid: "5" },
      },
    ]).refusal?.message,
    "REFERENCE_POOL_REFUSES_UNCHARGED_PRE_QUOTA_ROOT",
  ).toMatch(/predates simple-quota/);
});

test("allocation beyond the combined allowance refuses admission and still reports", () => {
  const result = account(
    observation([{ id: ID, rootId: "256", referenced: MIB }], 300 * MIB, MIB),
    [intent(ID, "256", "writable")],
  );
  expect(result.accounting.availableBytes).toBeLessThan(0);
  expect(result.refusal, "REFERENCE_POOL_OVER_COMBINED_REFUSES").toMatchObject({
    code: "capacity",
  });
});

test("publication requests name one generated view and a plain entry, never a path or a root identity", () => {
  expect(
    nativeManagerRequest.parse({
      operation: "poolPublish",
      id: ID,
      view: VIEW,
      name: "github.com_odysseus_ithaca@main-1a2b3c4d",
    }).operation,
  ).toBe("poolPublish");
  for (const name of [
    "",
    ".ithaca",
    "..",
    "ithaca/main",
    "/srv/ithaca",
    "Ithaca",
    "ithaca\u0000",
    ID,
    "x".repeat(129),
  ])
    expect(
      nativeManagerRequest.safeParse({ operation: "poolPublish", id: ID, view: VIEW, name })
        .success,
      `REFERENCE_VIEW_NAME_REFUSED ${JSON.stringify(name)}`,
    ).toBe(false);
  expect(
    nativeManagerRequest.safeParse({
      operation: "poolPublish",
      id: ID,
      view: "/srv/views/x",
      name: "ithaca",
    }).success,
    "REFERENCE_VIEW_IS_GENERATED",
  ).toBe(false);
  expect(
    nativeManagerRequest.safeParse({
      operation: "poolUnpublish",
      view: VIEW,
      name: "ithaca",
      id: ID,
    }).success,
  ).toBe(false);
});

test("a published root is accounted only inside its recorded view directory", () => {
  const inView = observation([{ id: ID, rootId: "256", referenced: MIB }], MIB, MIB);
  inView.subvolumes[0]!.dirId = "900";
  expect(
    account(inView, [{ ...intent(ID, "256", "sealed"), view: VIEW }]).refusal,
    "REFERENCE_VIEW_ROOT_ACCOUNTED",
  ).toBeNull();
  expect(
    account(inView, [intent(ID, "256", "sealed")]).refusal?.message,
    "REFERENCE_VIEW_UNRECORDED_LOCATION_REFUSES",
  ).toMatch(/outside its recorded view/);
  const roots = observation([{ id: ID, rootId: "256", referenced: MIB }], MIB, MIB);
  expect(account(roots, [{ ...intent(ID, "256", "sealed"), view: VIEW }]).refusal?.message).toMatch(
    /outside its recorded view/,
  );
  const stray = observation([{ id: ID, rootId: "256", referenced: MIB }], MIB, MIB);
  stray.subvolumes[0]!.dirId = "901";
  expect(
    account(stray, [{ ...intent(ID, "256", "sealed"), view: VIEW }]).refusal?.message,
    "REFERENCE_VIEW_UNKNOWN_DIRECTORY_REFUSES",
  ).toMatch(/outside the managed roots directory/);
});

const ACCESS = "55555555-5555-4555-8555-555555552430";
test("worktree checkpoints, deltas and access generations take generated identities only, never a path", () => {
  for (const operation of [
    { operation: "poolCheckpoint", id: SECOND, from: ID },
    { operation: "poolDelta", from: ID, to: SECOND },
    {
      operation: "poolReadCheckpoint",
      id: SECOND,
      action: "file",
      path: "odyssey/book-1.md",
      maximum: 4096,
    },
    { operation: "poolAccessOpen", access: ACCESS },
    { operation: "poolAccess", id: ID, access: ACCESS },
    { operation: "poolPark", id: ID },
    { operation: "poolAccessClose", access: ACCESS },
  ])
    expect(
      nativeManagerRequest.parse(operation).operation as string,
      "REFERENCE_WORKTREE_OPERATION_ACCEPTED",
    ).toBe(operation.operation);
  for (const operation of [
    { operation: "poolCheckpoint", id: SECOND, from: "/srv/ithaca-reference/roots/x" },
    { operation: "poolCheckpoint", id: SECOND, from: ID, allowanceBytes: 4096 },
    { operation: "poolAccess", id: ID, access: "/tmp/brain-worktrees" },
    { operation: "poolAccess", id: ID, access: ACCESS, uid: 0 },
    { operation: "poolAccessOpen", access: ACCESS, path: "/srv/other" },
    { operation: "poolReadCheckpoint", id: SECOND, action: "file", path: "../roots", maximum: 1 },
    {
      operation: "poolReadCheckpoint",
      id: SECOND,
      action: "file",
      path: "/etc/passwd",
      maximum: 1,
    },
    { operation: "poolCreate", id: SECOND, purpose: "checkpoint", from: ID, allowanceBytes: MIB },
  ])
    expect(
      nativeManagerRequest.safeParse(operation).success,
      `REFERENCE_WORKTREE_NO_CALLER_AUTHORITY ${operation.operation}`,
    ).toBe(false);
});

test("a held worktree is accounted only inside its recorded access generation", () => {
  const accountAt = (dirId: string, recorded: string | null) => {
    const observed = observation([{ id: ID, rootId: "256", referenced: MIB }], MIB, MIB);
    observed.subvolumes[0]!.dirId = dirId;
    return referencePoolAccounting({
      observation: observed,
      intents: [{ ...intent(ID, "256", "writable", SECOND), access: recorded }],
      limits: limits(),
      rootsDirId: "257",
      emergencyAllocatedBytes: 4 * MIB,
      emergencyIntact: true,
      viewDirIds: new Map([["900", VIEW]]),
      accessDirIds: new Map([["910", ACCESS]]),
    }).refusal;
  };
  expect(accountAt("910", ACCESS), "REFERENCE_WORKTREE_ACCESS_ACCOUNTED").toBeNull();
  expect(accountAt("910", null), "REFERENCE_WORKTREE_UNRECORDED_ACCESS_REFUSES").toMatchObject({
    message: expect.stringMatching(/outside its recorded access generation/),
  });
  expect(
    accountAt("257", ACCESS),
    "REFERENCE_WORKTREE_PARKED_BUT_RECORDED_HELD_REFUSES",
  ).toMatchObject({ message: expect.stringMatching(/outside its recorded access generation/) });
  expect(accountAt("900", ACCESS), "REFERENCE_WORKTREE_NEVER_IN_A_VIEW").toMatchObject({
    message: expect.stringMatching(/outside its recorded view/),
  });
  expect(accountAt("911", ACCESS), "REFERENCE_WORKTREE_UNKNOWN_DIRECTORY_REFUSES").toMatchObject({
    message: expect.stringMatching(/outside the managed roots directory/),
  });
});

test("the pool mount may present access generations like other managed roots", () => {
  const top =
    "51 25 7:2429 / /srv/ithaca-reference rw,nosuid,nodev - btrfs /dev/ithaca-reference rw,discard=async,subvolid=5,subvol=/\n";
  expect(() =>
    referencePoolMount(
      top + "52 25 0:41 /access/x /run/worktrees rw - btrfs /dev/ithaca-reference rw\n",
      "/srv/ithaca-reference",
      "/dev/ithaca-reference",
    ),
  ).not.toThrow();
  expect(() =>
    referencePoolMount(
      top + "52 25 0:41 /accessory /run/worktrees rw - btrfs /dev/ithaca-reference rw\n",
      "/srv/ithaca-reference",
      "/dev/ithaca-reference",
    ),
  ).toThrow();
});

// Residual-growth status (#3515): measured owner charges against the ruled thresholds.
const COLD = "55555555-5555-4555-8555-555555553515",
  TREE = "66666666-6666-4666-8666-666666663515",
  REFRESH = "77777777-7777-4777-8777-777777773515";
const OTHER_VIEW = "88888888-8888-4888-8888-888888883515",
  THIRD_VIEW = "99999999-9999-4999-8999-999999993515";
const root = (
  id: string,
  purpose: PoolIntent["purpose"],
  state: PoolIntent["state"],
  from: string | null,
  extra: Partial<PoolIntent> = {},
): PoolIntent => ({
  ...intent(id, String(300 + Number.parseInt(id.slice(0, 2), 16)), state, from),
  purpose,
  ...extra,
});
/** A 40 MiB cold acquisition, one worktree and one refresh of it, published in two views. */
function growthPool(charges: { tree?: number; refresh?: number } = {}) {
  const intents = [
    root(COLD, "source", "sealed", null, { sealedBytes: 40 * MIB, view: VIEW }),
    root(TREE, "worktree", "writable", COLD),
    root(REFRESH, "source", "sealed", COLD, {
      sealedBytes: charges.refresh ?? 16 * MIB,
      view: OTHER_VIEW,
    }),
  ];
  const owner = new Map([
    [COLD, 40 * MIB],
    [TREE, charges.tree ?? 4 * MIB],
    [REFRESH, charges.refresh ?? 16 * MIB],
  ]);
  const publications = [
    { view: VIEW, name: "ithaca@main-0123456789", target: COLD },
    { view: OTHER_VIEW, name: "ithaca@main-0123456789", target: REFRESH },
  ];
  return { intents, owner, publications, refusal: null, generation: "40" };
}

test("a clean pool reports every measured comparison and no growth flag", () => {
  const growth = referencePoolGrowth(growthPool());
  expect(growth.state, "REFERENCE_POOL_GROWTH_AVAILABLE").toBe("available");
  expect(growth.thresholds, "REFERENCE_POOL_GROWTH_RULED_THRESHOLDS").toEqual({
    worktreeRatio: 0.25,
    refreshRatio: 0.75,
    retainedSources: 2,
  });
  expect(growth.worktrees, "REFERENCE_POOL_GROWTH_WORKTREE_BASIS").toEqual([
    {
      id: TREE,
      from: COLD,
      cold: COLD,
      ownerBytes: 4 * MIB,
      basisBytes: 40 * MIB,
      thresholdBytes: 10 * MIB,
      state: "available",
      flagged: false,
    },
  ]);
  expect(growth.refreshes[0], "REFERENCE_POOL_GROWTH_REFRESH_BASIS").toMatchObject({
    id: REFRESH,
    cold: COLD,
    ownerBytes: 16 * MIB,
    basisBytes: 40 * MIB,
    thresholdBytes: 30 * MIB,
    flagged: false,
  });
  expect(growth.sources, "REFERENCE_POOL_GROWTH_SOURCES_PER_NAME").toEqual([
    {
      name: "ithaca@main-0123456789",
      ownerBytes: 56 * MIB,
      flagged: false,
      roots: [
        { id: COLD, view: VIEW, ownerBytes: 40 * MIB },
        { id: REFRESH, view: OTHER_VIEW, ownerBytes: 16 * MIB },
      ],
    },
  ]);
  expect(growth.flags, "REFERENCE_POOL_GROWTH_CLEAN").toEqual([]);
  // Measured bytes only: nothing forecasts savings or freed capacity.
  expect(JSON.stringify(growth)).not.toMatch(/sav|free|reclaim/i);
});

test("each growth flag fires only strictly above its ruled threshold and carries observed bytes and threshold", () => {
  const at = referencePoolGrowth(growthPool({ tree: 10 * MIB, refresh: 30 * MIB }));
  expect(at.flags, "REFERENCE_POOL_GROWTH_AT_THRESHOLD_IS_CLEAN").toEqual([]);
  const worktree = referencePoolGrowth(growthPool({ tree: 10 * MIB + 4096 }));
  expect(worktree.flags, "REFERENCE_POOL_GROWTH_WORKTREE_FLAG").toEqual([
    {
      kind: "worktree",
      subject: TREE,
      observedBytes: 10 * MIB + 4096,
      thresholdBytes: 10 * MIB,
      threshold: REFERENCE_POOL_GROWTH_THRESHOLDS.worktreeRatio,
      observedCount: null,
    },
  ]);
  const refresh = referencePoolGrowth(growthPool({ refresh: 30 * MIB + 4096 }));
  expect(refresh.flags, "REFERENCE_POOL_GROWTH_REFRESH_FLAG").toEqual([
    {
      kind: "refresh",
      subject: REFRESH,
      observedBytes: 30 * MIB + 4096,
      thresholdBytes: 30 * MIB,
      threshold: REFERENCE_POOL_GROWTH_THRESHOLDS.refreshRatio,
      observedCount: null,
    },
  ]);
  const retained = growthPool(),
    THIRD = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3515";
  retained.intents.push(
    root(THIRD, "source", "sealed", null, { sealedBytes: 40 * MIB, view: THIRD_VIEW }),
  );
  retained.owner.set(THIRD, 40 * MIB);
  retained.publications.push({ view: THIRD_VIEW, name: "ithaca@main-0123456789", target: THIRD });
  expect(referencePoolGrowth(retained).flags, "REFERENCE_POOL_GROWTH_RETAINED_FLAG").toEqual([
    {
      kind: "retained-sources",
      subject: "ithaca@main-0123456789",
      observedBytes: 96 * MIB,
      thresholdBytes: null,
      threshold: REFERENCE_POOL_GROWTH_THRESHOLDS.retainedSources,
      observedCount: 3,
    },
  ]);
});

test("missing or unreadable accounting reads as unavailable, never as zero", () => {
  // A released cold acquisition sealed before the seal-time charge existed: its basis is unknown.
  const legacy = growthPool({ tree: 39 * MIB });
  legacy.intents[0] = { ...legacy.intents[0]!, state: "deleted", sealedBytes: null, view: null };
  legacy.publications.shift();
  const growth = referencePoolGrowth(legacy);
  expect(growth.worktrees[0], "REFERENCE_POOL_GROWTH_UNAVAILABLE_NOT_ZERO").toMatchObject({
    state: "unavailable",
    basisBytes: null,
    thresholdBytes: null,
    flagged: false,
  });
  expect(growth.flags, "REFERENCE_POOL_GROWTH_UNAVAILABLE_NEVER_FLAGS").toEqual([]);
  // A live sealed cold acquisition without the field still has an invariant charge.
  const sealed = growthPool({ tree: 11 * MIB });
  sealed.intents[0] = { ...sealed.intents[0]!, sealedBytes: null };
  expect(
    referencePoolGrowth(sealed).worktrees[0],
    "REFERENCE_POOL_GROWTH_LIVE_SEALED_BASIS",
  ).toMatchObject({ basisBytes: 40 * MIB, flagged: true });
  // A broken chain has no cold acquisition to compare with.
  const orphan = growthPool();
  orphan.intents.splice(0, 1);
  expect(
    referencePoolGrowth({ ...orphan, publications: [] }).refreshes[0],
    "REFERENCE_POOL_GROWTH_BROKEN_CHAIN",
  ).toMatchObject({ cold: null, state: "unavailable" });
  for (const [label, override] of [
    ["no owner accounting", { owner: null }],
    [
      "refused evidence",
      {
        refusal: {
          code: "unknown" as const,
          message: "Reference pool qgroup 0/999 has no recorded owner.",
        },
      },
    ],
    ["changing allocation", { refusal: { code: "changing" as const, message: "changing" } }],
  ] as const) {
    const refused = referencePoolGrowth({ ...growthPool({ tree: 39 * MIB }), ...override });
    expect(refused, `REFERENCE_POOL_GROWTH_REFUSED ${label}`).toMatchObject({
      state: "unavailable",
      worktrees: [],
      refreshes: [],
      sources: [],
      flags: [],
    });
    expect(refused.reason).toBeTruthy();
  }
  // A root the owner accounting has no charge for reads as unknown, never as zero bytes.
  const uncharged = growthPool();
  uncharged.owner.delete(TREE);
  uncharged.owner.delete(REFRESH);
  const missing = referencePoolGrowth(uncharged);
  expect(missing.worktrees[0], "REFERENCE_POOL_GROWTH_MISSING_CHARGE_NOT_ZERO").toMatchObject({
    ownerBytes: null,
    state: "unavailable",
    flagged: false,
  });
  expect(missing.sources[0], "REFERENCE_POOL_GROWTH_MISSING_SOURCE_CHARGE_NOT_ZERO").toMatchObject({
    ownerBytes: null,
    roots: [
      { id: COLD, ownerBytes: 40 * MIB },
      { id: REFRESH, ownerBytes: null },
    ],
  });
  // Admission refusal for capacity leaves the measured charges trustworthy.
  expect(
    referencePoolGrowth({ ...growthPool(), refusal: { code: "capacity", message: "full" } }).state,
    "REFERENCE_POOL_GROWTH_CAPACITY_STILL_MEASURES",
  ).toBe("available");
});

test("a published name must resolve to a recorded sealed source in its own view", () => {
  for (const [label, target, view] of [
    ["symlink escape", "../../../etc", VIEW],
    ["absolute target", "/srv/ithaca", VIEW],
    ["unrecorded identity", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb3515", VIEW],
    ["foreign view", COLD, OTHER_VIEW],
    ["worktree target", TREE, VIEW],
  ] as const) {
    const pool = growthPool();
    pool.publications.push({ view, name: "penelope@loom-0123456789", target });
    expect(referencePoolGrowth(pool), `REFERENCE_POOL_GROWTH_REFUSES ${label}`).toMatchObject({
      state: "unavailable",
      flags: [],
    });
  }
  const stale = growthPool();
  stale.intents[0] = { ...stale.intents[0]!, state: "deleted" };
  expect(referencePoolGrowth(stale), "REFERENCE_POOL_GROWTH_REFUSES stale identity").toMatchObject({
    state: "unavailable",
  });
});

test("a growth reply stays within one control response and keeps its flags", () => {
  const pool = growthPool({ tree: 11 * MIB });
  for (let index = 0; index < 600; index++) {
    const id = `cccccccc-cccc-4ccc-8ccc-${String(index).padStart(12, "0")}`;
    pool.intents.push(root(id, "worktree", "writable", COLD));
    pool.owner.set(id, MIB);
  }
  const growth = referencePoolGrowth(pool);
  expect(Buffer.byteLength(JSON.stringify(growth)), "REFERENCE_POOL_GROWTH_BOUNDED").toBeLessThan(
    NATIVE_CONTROL_BYTES,
  );
  expect(growth.omitted, "REFERENCE_POOL_GROWTH_OMISSION_COUNTED").toBeGreaterThan(0);
  expect(growth.worktrees.length + growth.omitted).toBe(601);
  expect(
    growth.worktrees.some((item) => item.id === TREE),
    "REFERENCE_POOL_GROWTH_FLAGGED_DETAIL_KEPT",
  ).toBe(true);
  expect(
    growth.flags.map((flag) => flag.subject),
    "REFERENCE_POOL_GROWTH_FLAGS_KEPT",
  ).toEqual([TREE]);
});

test("the growth request takes no identity, path or selector", () => {
  expect(
    nativeManagerRequest.safeParse({ operation: "poolGrowth" }).success,
    "REFERENCE_POOL_GROWTH_REQUEST",
  ).toBe(true);
  for (const extra of [{ path: "/srv/ithaca" }, { id: COLD }, { view: VIEW }])
    expect(
      nativeManagerRequest.safeParse({ operation: "poolGrowth", ...extra }).success,
      `REFERENCE_POOL_GROWTH_NO_SELECTOR ${Object.keys(extra)[0]}`,
    ).toBe(false);
});
