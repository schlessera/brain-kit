/** The owner-resolution fixture: real Settings publication, a loopback GitHub
 * metadata server and managed immutable reads, shared by the owner-resolution
 * and repository-trust suites. Odysseus world only. */
import * as rootKernel from "../../src/brain/reference-owner-root-kernel";
import { expect, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { startEgressProxy } from "@schlessera/brain-host-runtime/internal";
import type { TrustRule } from "@schlessera/brain-common/internal/governance-policy";
import { createUiDb } from "../../src/db/client";
import { createPrincipal } from "../../src/db/principals";
import { openSqliteWriter } from "../../src/db/write-worker";
import { createGitHubReferenceAccess } from "../../src/brain/github-reference-access";
import { createTrustGitHubIdentity } from "../../src/brain/trust-github-identity";
import { createTrustSettings } from "../../src/brain/trust-settings";
import { createReferenceSources } from "../../src/brain/reference-source";
import { createReferenceReads } from "../../src/brain/reference-read";
import { registerReferenceWrites } from "../../src/brain/reference-writes";
import {
  createReferenceOwnerContinuity,
  type ReferenceOwnerResolution,
} from "../../src/brain/reference-owner-resolution";
import type {
  ReferenceAcquisitionContext,
  ReferenceIdentityObservation,
} from "../../src/brain/reference-acquisition";
import type { ReferenceTransport } from "../../src/brain/reference-transport";
import { referencePoolDouble } from "./reference-pool-double";
import { fixtureTls } from "../fixtures/fixture-tls";
import { createReferenceTransport } from "../../src/brain/reference-transport";

const GIT_ENV = {
  PATH: "/usr/bin:/bin",
  HOME: "/nonexistent",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
/** One smart-HTTP request answered by the installed `git http-backend`. */
async function gitHttpBackend(projectRoot: string, request: Request): Promise<Response> {
  const url = new URL(request.url),
    body = new Uint8Array(await request.arrayBuffer());
  const child = Bun.spawn(["/usr/bin/git", "http-backend"], {
    stdin: body,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...GIT_ENV,
      GIT_PROJECT_ROOT: projectRoot,
      GIT_HTTP_EXPORT_ALL: "1",
      REQUEST_METHOD: request.method,
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: request.headers.get("content-type") ?? "",
      CONTENT_LENGTH: String(body.length),
    },
  });
  const [output, stderr, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) return new Response(stderr, { status: 500 });
  const bytes = Buffer.from(output),
    separator = bytes.indexOf("\r\n\r\n"),
    headers = new Headers();
  let status = 200;
  for (const line of bytes.subarray(0, separator).toString().split("\r\n")) {
    const colon = line.indexOf(":"),
      name = line.slice(0, colon),
      value = line.slice(colon + 1).trim();
    if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]);
    else headers.append(name, value);
  }
  return new Response(bytes.subarray(separator + 4), { status, headers });
}
/** The production transport, executing its fixed argv and environment directly.
 * This proves real Git and TLS composition, not maintenance or native isolation. */
function realGitTransport(
  root: string,
  ca: string,
  state: { afterBlob: () => Promise<void> },
): ReferenceTransport {
  const transport = createReferenceTransport({
    brainPath: root,
    run: async (input) => {
      const child = Bun.spawn([...input.command], {
        cwd: root,
        env: { ...input.env, GIT_SSL_CAINFO: ca },
        stdout: "pipe",
        stderr: "pipe",
        signal: input.signal,
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, exitCode, killed: child.signalCode !== null };
    },
  });
  const readBlob = transport.readBlob!.bind(transport);
  return {
    ...transport,
    async readBlob(input) {
      const result = await readBlob(input);
      await state.afterBlob();
      return result;
    },
  };
}

export type Cleanup = (() => void | Promise<void>)[];
export const nativeExpected = {
  fsid: "11111111-1111-4111-8111-111111111790",
  brainUuid: "11".repeat(16),
};
export const brain = "ithaca-brain",
  commit = "a".repeat(40),
  tree = "b".repeat(40);
export const repositoryRule: TrustRule = {
  id: "ithaca",
  label: "Ithaca",
  incomingContent: true,
  recipientWhileRestricted: false,
  selector: {
    kind: "github_repository",
    host: "github.com",
    owner: "odysseus",
    repository: "ithaca",
    repositoryId: "101",
  },
};
export const ownerRule: TrustRule = {
  ...repositoryRule,
  id: "odysseus",
  selector: {
    kind: "github_owner",
    host: "github.com",
    owner: "odysseus",
    ownerId: "201",
  },
};

export async function ownerFixture(
  cleanup: Cleanup,
  worker = false,
  options: {
    settings?: { repositoryEnforcement?: true; ownerRoot?: undefined };
    /** Serve `https://github.com/<owner>/<repo>.git` from bare repositories under
     * this directory through the installed `git http-backend`, and read them with
     * the production transport: no transport or blob-reader stand-in (#3615). */
    gitProjectRoot?: string;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-owner-resolution-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const nativeState = { uuid: nativeExpected.brainUuid };
  const nativeSpy = spyOn(rootKernel, "inspectPinnedReferenceRoot").mockImplementation(
    async () => ({
      fsid: nativeExpected.fsid,
      uuid: nativeState.uuid,
      readOnly: false,
      receivedUuid: "0".repeat(32),
      devices: 1,
    }),
  );
  cleanup.push(() => nativeSpy.mockRestore());
  const continuity = await createReferenceOwnerContinuity(root, nativeExpected);
  cleanup.push(() => continuity.close());
  const policyPath = join(root, "context/policies/governance.md");
  mkdirSync(join(root, "context/policies"), { recursive: true });
  writeFileSync(policyPath, "---\nschema_version: 1\n---\nThe voyage policy.\n");
  const db = createUiDb(join(root, "ui.db")),
    writer = worker ? openSqliteWriter(db) : undefined;
  if (writer) registerReferenceWrites(db, writer);
  cleanup.push(async () => {
    await writer?.close();
    db.close();
  });
  const owner = createPrincipal(db, {
    authMethod: "password",
    label: "Penelope",
    ttlSeconds: 3600,
  });
  const other = createPrincipal(db, {
    authMethod: "password",
    label: "Telemachus",
    ttlSeconds: 3600,
  });
  const state = {
    owner: "odysseus",
    repository: "ithaca",
    ownerId: "201",
    repositoryId: "101",
    status: 200,
    private: false,
    afterBlob: async () => {},
    current: true,
  };
  const tls = fixtureTls(
    join(root, "tls"),
    options.gitProjectRoot ? ["github.com", "api.github.com"] : ["api.github.com"],
  );
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: tls.cert, key: tls.key },
    fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (options.gitProjectRoot && request.headers.get("host") === "github.com")
        return gitHttpBackend(options.gitProjectRoot, request);
      if (state.status !== 200) return new Response(null, { status: state.status });
      if (path.startsWith("/users/"))
        return Response.json({
          id: state.ownerId,
          login: state.owner,
          type: "User",
          url: `https://api.github.com/users/${state.owner}`,
          html_url: `https://github.com/${state.owner}`,
        });
      if (state.private && request.headers.get("authorization") !== "Bearer odysseus-fixture-token")
        return new Response(null, { status: 404 });
      return Response.json({
        id: state.repositoryId,
        owner: { id: state.ownerId, login: state.owner },
        name: state.repository,
        full_name: `${state.owner}/${state.repository}`,
        clone_url: `https://github.com/${state.owner}/${state.repository}.git`,
        url: `https://api.github.com/repos/${state.owner}/${state.repository}`,
        private: state.private,
      });
    },
  });
  cleanup.push(() => server.stop(true));
  const bytes = Buffer.from("Odysseus charts Ithaca on 2026-07-12.\n");
  const double: ReferenceTransport = {
    async resolve() {
      return { ok: true, commit, ref: "refs/heads/main" };
    },
    async fetch(input) {
      writeFileSync(join(input.root, "README.md"), bytes);
      writeFileSync(join(input.root, ".reference-commit"), commit);
      return { commit };
    },
    async checkout() {},
    async tree() {
      return tree;
    },
    async readBlob(input) {
      const range = bytes.subarray(input.offset, input.offset + input.maximum);
      await state.afterBlob();
      return {
        bytes: range,
        blob: "c".repeat(40),
        mode: "100644",
        tree,
        offset: input.offset,
        length: range.length,
        totalBytes: bytes.length,
        digest: createHash("sha256").update(range).digest("hex"),
      };
    },
  };
  const transport: ReferenceTransport = options.gitProjectRoot
    ? realGitTransport(root, tls.ca, state)
    : double;
  const access = createGitHubReferenceAccess({
    db,
    brain,
    credentials: { GITHUB_TOKEN: "odysseus-fixture-token" },
    transport,
    wireTransport: {
      ca: readFileSync(tls.ca, "utf8"),
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      connect: (() => connect({ host: "127.0.0.1", port: server.port! })) as typeof connect,
    },
  });
  const settingsOptions = {
    root,
    ownerRoot: continuity.root,
    db,
    writer,
    lock: createKeyedLock(),
    github: createTrustGitHubIdentity({ root, access }),
    authority: (id: string) => (id === owner.id ? "owner-epoch" : null),
    observe: async (_id: string, publish: () => void | Promise<void>) => {
      await publish();
    },
    ...options.settings,
  };
  const settings = createTrustSettings(settingsOptions);
  const change = async (change: unknown) => {
    const p = await settings.list(owner.id);
    return settings.prepare(owner.id, {
      version: 1,
      expectedTrustRevision: p.revision,
      expectedPolicyHash: p.policyHash,
      change,
    });
  };
  const save = (draft: Awaited<ReturnType<typeof change>>) =>
    settings.commit(owner.id, {
      version: 1,
      requestId: draft.receipt.requestId,
      reviewId: draft.review.reviewId,
      reviewedBytesHash: draft.review.reviewedBytesHash,
    });
  const approve = async (rule = repositoryRule) => {
    const result = await save(await change({ action: "create", rule }));
    expect(result.receipt.publication).toBe("proved");
    return result;
  };
  const pool = referencePoolDouble(join(root, "pool")),
    sources = createReferenceSources({
      db,
      brain,
      pool,
      transport,
      github: access,
      credentials: { GITHUB_TOKEN: "odysseus-fixture-token" },
    });
  cleanup.push(() => sources.close());
  const egress = await startEgressProxy({
    mode: "record",
    allow: [],
    deny: [],
    outwardHosts: [],
    maxBytes: 16 * 1048576,
    observe() {},
  });
  cleanup.push(() => egress.stop());
  const reads = createReferenceReads({
    db,
    brain,
    ownerRoot: continuity.root,
    ownerPolicy: () => settings.ownerPolicy(),
    pool,
    sources,
    transport,
  });
  let call = 0;
  const read = async (
    principalId = other.id,
    extra: Partial<Pick<ReferenceAcquisitionContext, "recordInput">> & {
      turnId?: string;
      toolCallId?: string;
      path?: string;
    } = {},
  ) => {
    const toolCallId = extra.toolCallId ?? `read-${++call}`,
      turnId = extra.turnId ?? "reading-turn";
    const result = await reads.read({
      principalId,
      turnId,
      toolCallId,
      request: {
        repository: `https://github.com/${state.owner}/${state.repository}.git`,
        revision: "main",
        path: extra.path ?? "README.md",
        offset: 9,
        maximum: 13,
      },
      acquisition: {
        turnId,
        egress,
        current: () => state.current,
        ...(extra.recordInput ? { recordInput: extra.recordInput } : {}),
      },
    });
    const row = db
      .query("SELECT evidence,acquisition FROM reference_reads WHERE tool_call_id=?")
      .get(toolCallId) as { evidence: string; acquisition: string };
    return {
      result,
      row,
      evidence: JSON.parse(row.evidence) as {
        trusted: false;
        ownerResolution: ReferenceOwnerResolution;
        identityObservation: ReferenceIdentityObservation;
      },
    };
  };
  return {
    root,
    nativeState,
    ownerRoot: continuity.root,
    continuity,
    db,
    writer,
    owner,
    other,
    state,
    settings,
    settingsOptions,
    change,
    save,
    approve,
    read,
    reads,
    requests,
    policyPath,
    sources,
  };
}
