/** The repository-trust suites' chat: real Settings, owner resolution, read
 * service and safety collector over the owner fixture (#3615). */
import { join } from "node:path";
import { createGovernanceWrites } from "../../src/governance/event-writes";
import {
  createSafetyCollector,
  referenceInputRecorder,
} from "../../src/governance/safety-collector";
import {
  safetyCatalogCreated,
  safetyProjection,
  safetyRecords,
} from "../../src/governance/safety-store";
import { holdSafetyRecovery } from "./hold-safety-recovery";
import { ownerFixture, type Cleanup } from "./reference-owner-fixture";

export const TOOL = "mcp__brain-ui__reference_read";

export type Occurrence = {
  detector: string;
  provenance: {
    kind: string;
    repository?: { owner: string; repository: string };
  } | null;
  admission?: {
    trusted: boolean;
    ruleId?: string;
    policyHash?: string | null;
    trustRevision: string;
  };
};

/** The owner fixture plus one bound chat's safety collector with the host
 * read-input recorder enabled, as a relayed reference turn runs it. */
export async function collectedTrustFixture(
  cleanup: Cleanup,
  options: Parameters<typeof ownerFixture>[2] = {},
  chat: { reader?: "owner" } = {},
) {
  const f = await ownerFixture(cleanup, true, options);
  // The chat's reader: another login by default; the owner, who may review it, on request.
  const reader = chat.reader === "owner" ? f.owner : f.other;
  const writes = createGovernanceWrites(f.db, f.writer),
    bindingId = crypto.randomUUID();
  holdSafetyRecovery(f.db);
  await writes.safetyBegin({
    turnId: "reading-turn",
    bindingId,
    principalId: reader.id,
    sessionId: null,
    backendId: "claude",
    at: 0,
  });
  f.db
    .query(
      "INSERT INTO sessions(id,created_at,last_active_at,backend_id) VALUES('voyage',0,0,'claude')",
    )
    .run();
  f.db
    .query(
      "INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('voyage',?,0)",
    )
    .run(reader.id);
  safetyCatalogCreated(f.db, "voyage", reader.id, "reading-turn");
  await writes.bind("reading-turn", "voyage");
  const collector = createSafetyCollector(f.db, writes, {
    turnId: "reading-turn",
    bindingId,
    backendId: "claude",
    sessionId: () => "voyage",
    brainPath: f.root,
    shellProxied: () => true,
    signal: new AbortController().signal,
    referenceReads: f.reads,
  });
  const recorder = referenceInputRecorder(collector)!;
  recorder.enable();
  await collector.ready("claude", 1);
  let call = 0;
  /** One model call of the immutable read tool, through begin, the host read and its result. */
  const readTool = async (options: { path?: string; output?: (text: string) => string } = {}) => {
    const toolCallId = `trust-read-${++call}`;
    const input = {
      repository: "odysseus/ithaca",
      revision: "main",
      path: options.path ?? "README.md",
    };
    await collector.begin(toolCallId, TOOL, input);
    let text: string;
    try {
      const r = await f.read(reader.id, {
        toolCallId,
        path: options.path,
        recordInput: recorder.record,
      });
      text = JSON.stringify(r.result);
    } catch (error) {
      text = JSON.stringify({ ok: false, message: String(error) });
    }
    const delivered = options.output ? options.output(text) : text;
    await collector.result(toolCallId, TOOL, delivered, true, [delivered]);
    return occurrencesOf(toolCallId);
  };
  /** One ordinary file-tool read of a brain path. */
  const readFile = async (path: string) => {
    const toolCallId = `file-read-${++call}`;
    await collector.begin(toolCallId, "Read", {
      file_path: join(f.root, path),
    });
    await collector.result(toolCallId, "Read", "Ithaca harbor notes", true);
    return occurrencesOf(toolCallId);
  };
  const occurrencesOf = (toolCallId: string) =>
    safetyRecords(f.db, "voyage")
      .filter(
        (r) =>
          r.kind === "occurrence" &&
          (r.payload as { occurrence?: { entry?: { toolUseId: string } } }).occurrence?.entry
            ?.toolUseId === toolCallId,
      )
      .map((r) => (r.payload as { occurrence: Occurrence }).occurrence);
  const projection = () => safetyProjection(f.db, "reading-turn", "voyage");
  return { ...f, reader, writes, collector, recorder, readTool, readFile, projection };
}
