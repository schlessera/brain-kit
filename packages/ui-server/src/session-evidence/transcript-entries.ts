import type { SettingsPlaces } from "./settings-places.js";
import { CallLookup } from "../db/evidence-workspace.js";
import { PathVerdict, TOOL_NAME, type CallVerdict } from "./config-paths.js";
import { JsonCopier } from "./json-copier.js";
import { JsonView, type Span } from "./json-view.js";
import type { PiBranchIndex } from "./pi-index.js";
import { TranscriptRecordWriter, type EntryIdentity, type RecordWriter } from "./records.js";

/** The longest type or role this reads; a longer one is unknown. */
const NAME = 256;

interface EntryContext {
  readonly records: RecordWriter;
  readonly lookup: CallLookup;
  readonly settings: SettingsPlaces;
  readonly index?: PiBranchIndex;
}

/**
 * Maps stored transcript lines to export records, one line at a time: no
 * folding, joining or UI shaping (#2776). A tool call and its result stay
 * separate records tied by the call's own id. The one thing carried between
 * lines is the call lookup, on disk.
 */
abstract class EntryMapper {
  protected readonly view: JsonView;
  protected readonly out: TranscriptRecordWriter;

  constructor(
    protected readonly context: EntryContext,
    protected readonly bytes: Uint8Array,
  ) {
    this.view = new JsonView(bytes);
    this.out = new TranscriptRecordWriter(context.records, bytes, this.view);
  }

  /** The line starts at byte 0 of the record buffer and is already known to be one JSON value. */
  abstract entry(): void;

  protected start(): number {
    let start = 0;
    while (this.bytes[start]! <= 0x20) start++;
    return start;
  }

  protected digest(value: Span): Uint8Array {
    return digestId(this.bytes.subarray(value.start, value.end));
  }

  protected toolCall(entry: EntryIdentity, id: Span, name: Span, input: Span): void {
    const { out, view, context } = this;
    if (view.isString(id)) context.lookup.record(this.digest(id), this.verdict(name, input));
    out.begin(entry, "tool_call");
    out.stored("callId", id);
    out.stored("name", name);
    out.stored("input", input);
    out.end();
  }

  private verdict(name: Span, input: Span): CallVerdict {
    const tool = this.view.string(name, TOOL_NAME);
    if (tool === undefined) return "unverifiable-call";
    const paths = new PathVerdict(tool, this.context.settings);
    if (input.start >= 0)
      new JsonCopier(null, { onString: paths.onString }).push(this.bytes, input.start, input.end);
    return paths.result(input.start >= 0);
  }

  /**
   * A result is exported only when its call was seen and may be. One without
   * a recorded call cannot be checked against the config-path rule, so its
   * content is withheld as `unverifiable-call`, and the record stays.
   */
  protected toolResult(entry: EntryIdentity, id: Span, isError: Span, content: Span): void {
    const { out, view, context } = this;
    const verdict =
      (view.isString(id) ? context.lookup.find(this.digest(id)) : undefined) ?? "unverifiable-call";
    out.begin(entry, "tool_result");
    out.stored("callId", id);
    if (view.isValue(isError)) out.stored("isError", isError);
    if (verdict !== "safe") {
      out.member("content", `{"excluded":"${verdict}","bytes":${view.size(content)}}`);
      context.records.coverage.omit(verdict, view.size(content));
    } else if (view.isArray(content)) {
      out.text(`,"content":[`);
      let first = true;
      for (const item of view.items(content.start)) {
        if (!first) out.text(",");
        first = false;
        this.resultPart(item);
      }
      out.text("]");
    } else out.stored("content", content);
    out.end();
  }

  private resultPart(item: Span): void {
    const { type, text } = this.view.fields(item.start, ["type", "text"]);
    if (this.view.string(type, NAME) === "text" && this.view.isString(text)) {
      this.out.text(`{"type":"text","text":`);
      this.out.copy(text);
      this.out.text("}");
      return;
    }
    const reason = isAttachment(this.view.string(type, NAME)) ? "attachment" : "unsupported",
      bytes = this.view.size(item);
    this.out.text(`{"omitted":"${reason}","bytes":${bytes}}`);
    this.context.records.coverage.omit(reason, bytes);
  }

  protected textRecord(entry: EntryIdentity, type: string, text: Span): void {
    this.out.begin(entry, type);
    this.out.stored("text", text);
    this.out.end();
  }

  protected reasoning(entry: EntryIdentity, text: Span): void {
    const bytes = this.view.isString(text) ? this.view.size(text) : undefined;
    this.out.begin(entry, "reasoning_omitted");
    if (bytes !== undefined) this.out.member("bytes", String(bytes));
    this.out.end();
    this.context.records.coverage.omit("reasoning", bytes);
  }

  protected attachment(entry: EntryIdentity, block: Span, type: string): void {
    this.out.omitted(entry, "attachment", { blockType: type, bytes: this.view.size(block) });
  }
}

const isAttachment = (type: string | undefined) =>
  type === "image" || type === "document" || type === "file";

/** The first 128 bits of the id's SHA-256, over its stored bytes. */
function digestId(bytes: Uint8Array): Uint8Array {
  return new Bun.CryptoHasher("sha256").update(bytes).digest().subarray(0, 16);
}

/** The Claude Agent SDK's native JSONL. */
export class ClaudeEntries extends EntryMapper {
  entry(): void {
    const { view, out } = this;
    const line = view.fields(this.start(), [
      "type",
      "subtype",
      "uuid",
      "parentUuid",
      "timestamp",
      "message",
      "isSidechain",
      "isMeta",
      "isCompactSummary",
      "isApiErrorMessage",
      "error",
    ]);
    const type = view.string(line.type, NAME);
    const flags = [
      ...(view.isTrue(line.isSidechain) ? ['"sidechain":true'] : []),
      ...(view.isTrue(line.isMeta) ? ['"meta":true'] : []),
    ].join(",");
    const entry = { id: line.uuid, parent: line.parentUuid, at: line.timestamp, flags };
    if ((type !== "user" && type !== "assistant") || !view.isObject(line.message)) {
      if (type === "system" && view.string(line.subtype, NAME) === "compact_boundary") {
        out.begin(entry, "compaction");
        out.end();
      } else
        out.omitted(
          entry,
          type === "attachment"
            ? "attachment"
            : type !== undefined && CLAUDE_CONFIG.has(type)
              ? "runtime-config"
              : "unsupported",
          { entryType: type },
        );
      return;
    }
    const message = view.fields(line.message.start, [
      "id",
      "content",
      "model",
      "stop_reason",
      "usage",
    ]);
    const text = view.isTrue(line.isCompactSummary)
      ? "summary"
      : type === "user"
        ? "user_message"
        : view.isTrue(line.isApiErrorMessage)
          ? "failure"
          : "assistant_text";
    let written = false;
    for (const block of view.items(message.content.start)) {
      this.block(entry, text, line.error, block);
      written = true;
    }
    // A user entry with no content still holds its place, so its id and parent link survive.
    if (!written && (type === "user" || view.isString(message.content)))
      this.message(entry, text, line.error, message.content);
    if (type === "assistant") {
      out.begin(entry, "response");
      out.stored("responseId", message.id);
      out.stored("model", message.model);
      out.stored("stopReason", message.stop_reason);
      out.stored("usage", message.usage);
      out.end();
    }
  }

  private message(entry: EntryIdentity, type: string, error: Span, text: Span): void {
    const { out } = this;
    out.begin(entry, type);
    if (type === "summary") out.member("writtenBy", '"model"');
    if (type === "failure") out.stored("error", error);
    if (this.view.isString(text)) out.stored("text", text);
    out.end();
  }

  private block(entry: EntryIdentity, textType: string, error: Span, block: Span): void {
    const { view, out } = this;
    const part = view.fields(block.start, [
      "type",
      "text",
      "thinking",
      "id",
      "name",
      "input",
      "tool_use_id",
      "is_error",
      "content",
    ]);
    const type = view.string(part.type, NAME);
    if (type === "text") this.message(entry, textType, error, part.text);
    else if (type === "tool_use") this.toolCall(entry, part.id, part.name, part.input);
    else if (type === "tool_result")
      this.toolResult(entry, part.tool_use_id, part.is_error, part.content);
    else if (type === "thinking" || type === "redacted_thinking")
      this.reasoning(entry, part.thinking);
    else if (isAttachment(type)) this.attachment(entry, block, type!);
    else out.omitted(entry, "unsupported", { blockType: type, bytes: view.size(block) });
  }
}
/** Entry types that record how the runtime was configured. */
const CLAUDE_CONFIG: ReadonlySet<string> = new Set([
  "system",
  "mode",
  "permission-mode",
  "agent-setting",
  "settings",
]);

/** pi's session tree, every branch, in stored order. */
export class PiEntries extends EntryMapper {
  private header = false;

  entry(): void {
    const { view, out, context } = this;
    const line = view.fields(this.start(), [
      "type",
      "id",
      "parentId",
      "timestamp",
      "version",
      "message",
      "provider",
      "modelId",
      "thinkingLevel",
      "summary",
      "targetId",
      "replacement",
      "usage",
    ]);
    const type = view.string(line.type, NAME);
    const entry = { id: line.id, parent: line.parentId, at: line.timestamp };
    if (type === "session" && !this.header) {
      // The working directory is where the server keeps things, not what happened.
      this.header = true;
      out.begin(entry, "session");
      out.stored("version", line.version);
      out.end();
      return;
    }
    context.index?.add(
      view.isString(line.id) ? this.digest(line.id) : null,
      view.isString(line.parentId) ? this.digest(line.parentId) : null,
      context.records.seq + 1,
    );
    switch (type) {
      case "message":
        if (view.isObject(line.message)) this.message(entry, line.message);
        else out.omitted(entry, "unsupported", { entryType: type });
        return;
      case "model_change":
      case "thinking_level_change":
      case "usage":
        out.begin(entry, "runtime");
        out.member("change", `"${type}"`);
        out.stored("provider", line.provider);
        out.stored("model", line.modelId);
        out.stored("thinkingLevel", line.thinkingLevel);
        out.stored("usage", line.usage);
        out.end();
        return;
      case "compaction":
      case "branch_summary":
        this.summary(entry, type, line.summary);
        return;
      case "context_edit":
        out.begin(entry, "context_edit");
        out.stored("targetId", line.targetId);
        out.member("replaced", String(view.isValue(line.replacement)));
        out.end();
        return;
      default:
        out.omitted(
          entry,
          type === "label" || type === "session_info" ? "runtime-config" : "unsupported",
          { entryType: type },
        );
    }
  }

  private summary(entry: EntryIdentity, kind: string, text: Span): void {
    this.out.begin(entry, "summary");
    this.out.member("kind", `"${kind}"`);
    this.out.member("writtenBy", '"model"');
    this.out.stored("text", text);
    this.out.end();
  }

  private message(entry: EntryIdentity, value: Span): void {
    const { view, out } = this;
    const message = view.fields(value.start, [
      "role",
      "content",
      "toolCallId",
      "isError",
      "command",
      "output",
      "exitCode",
      "cancelled",
      "truncated",
      "summary",
      "api",
      "provider",
      "model",
      "stopReason",
      "errorMessage",
      "usage",
    ]);
    const role = view.string(message.role, NAME);
    if (role === "user") {
      let written = false;
      for (const part of view.items(message.content.start)) {
        written = true;
        this.part(entry, "user_message", part);
      }
      if (!written) this.textRecord(entry, "user_message", this.textOnly(message.content));
    } else if (role === "assistant") {
      if (view.isString(message.content)) this.textRecord(entry, "assistant_text", message.content);
      else
        for (const part of view.items(message.content.start))
          this.part(entry, "assistant_text", part);
      if (view.string(message.stopReason, NAME) === "error") {
        out.begin(entry, "failure");
        out.stored("text", this.textOnly(message.errorMessage));
        out.end();
      }
      out.begin(entry, "response");
      out.stored("api", message.api);
      out.stored("provider", message.provider);
      out.stored("model", message.model);
      out.stored("stopReason", message.stopReason);
      out.stored("usage", message.usage);
      out.end();
    } else if (role === "toolResult")
      this.toolResult(entry, message.toolCallId, message.isError, message.content);
    else if (role === "bashExecution") {
      out.begin(entry, "shell");
      for (const name of ["command", "output", "exitCode", "cancelled", "truncated"] as const)
        out.stored(name, message[name]);
      out.end();
    } else if (role === "branchSummary" || role === "compactionSummary")
      this.summary(
        entry,
        role === "branchSummary" ? "branch_summary" : "compaction",
        message.summary,
      );
    else out.omitted(entry, "unsupported", { entryType: role });
  }

  private textOnly(value: Span): Span {
    return this.view.isString(value) ? value : { start: -1, end: -1 };
  }

  private part(entry: EntryIdentity, textType: string, block: Span): void {
    const { view, out } = this;
    const part = view.fields(block.start, ["type", "text", "thinking", "id", "name", "arguments"]);
    const type = view.string(part.type, NAME);
    if (type === "text") this.textRecord(entry, textType, this.textOnly(part.text));
    else if (type === "thinking") this.reasoning(entry, part.thinking);
    else if (type === "toolCall") this.toolCall(entry, part.id, part.name, part.arguments);
    else if (isAttachment(type)) this.attachment(entry, block, type!);
    else out.omitted(entry, "unsupported", { blockType: type, bytes: view.size(block) });
  }
}
