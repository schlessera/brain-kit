/**
 * The host log line of a refused or failed Google call (#6013): one per host Gmail tool call, display-route request
 * or owner's undo request (#6059) that does not return a result, written to the same `brain` logger the credential's
 * availability lines go to (`tell`, `./credential.ts`).
 *
 * The line is built from a fixed record and nothing else: the tool, the catalog operation, the refusal's code and
 * machine reason, Google's HTTP status when the transport saw one (#6059) or its reason names one, and a byte count
 * when one is known. Status and bytes are those of the request the refusal is that request's own refusal of (#6073):
 * a read's, a write's, the body route's or the undo route's, never another request's that failed beside it. A refusal
 * made from that request's own (a send's `outcome_unknown`, an undo's answer) names them too (#6112). A thread page
 * returned with a message Google answered over the size cap writes that message read's line (`gmail.message.get`).
 * A refusal's message, and anything else the call carried (an id, a subject, an address, a snippet, a body, a query,
 * a cursor, the account), has no field to travel in. Each field is checked again as it is written, so a value cast
 * past its type is dropped or written as `unlisted`, never copied.
 */
import type { Logger } from "@opentelemetry/api-logs";
import {
  GOOGLE_ERROR_CODES,
  GOOGLE_OPERATIONS,
  type GoogleError,
  type GoogleErrorCode,
  type GoogleOperation,
} from "@schlessera/brain-common/internal/google-operations";
import { GOOGLE_TOOL_NAMES, type GoogleToolName } from "@schlessera/brain-ui-sdk/tool-contracts";

/** Where the line goes: the host's `brain` logger. */
export type GoogleCallLogger = Pick<Logger, "emit">;

/**
 * The tool a line names: a Gmail tool, or one of the owner's routes, which are no model tool: the message body display
 * route, and the undo of a recorded inverse (`gmail_undo`, #6059), the tool its audit line names.
 */
type GoogleCallLogTool = GoogleToolName | "gmail_message_body" | "gmail_undo";

/** Everything a line may hold. */
interface GoogleCallLine {
  tool: GoogleCallLogTool;
  /** The catalog operation, or null when the call's input named none. */
  operation: GoogleOperation | null;
  code: GoogleErrorCode;
  /** The refusal's machine reason (`output_too_large`, `http_403`), never its message. */
  reason: string | null;
  /** Google's HTTP status; without it, the one the transport's reason names (`http_403`), if any. */
  httpStatus?: number;
  /** The byte count of a size refusal, when one is known. */
  bytes?: number;
}

/** Refusals that are the policy, the owner or the input deciding (INFO); any other code is a failure (WARN). */
const INFO_CODES: ReadonlySet<GoogleErrorCode> = new Set([
  "policy_denied",
  "approval_declined",
  "approval_denied",
  "not_found",
  "invalid_input",
]);
const TOOLS: ReadonlySet<string> = new Set([
  ...GOOGLE_TOOL_NAMES,
  "gmail_message_body",
  "gmail_undo",
]);
const OPERATIONS: ReadonlySet<string> = new Set(GOOGLE_OPERATIONS);
const CODES: ReadonlySet<string> = new Set(GOOGLE_ERROR_CODES);
/**
 * A host machine reason: lowercase words joined by underscores (`output_too_large`), no digits. Shape alone does not
 * prove where a value came from, so a reason is held to the form every host reason takes: an id (`Label_12`, a hex
 * message id with a digit), a cursor or a mixed-case word never matches (#6013 review F1).
 */
const MACHINE_REASON = /^[a-z]{1,32}(?:_[a-z]{1,32}){0,7}$/;
const HTTP_REASON = /^http_([1-5][0-9]{2})$/;
/**
 * The error classes a line may name, from a fixed list: never an error's own `name`, which whoever threw it can set to
 * any text (#6013 review F2). The platform's classes and the Google path's own.
 */
const FAILURE_CLASSES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "AbortError",
  "TimeoutError",
  "SQLiteError",
  "Failure",
  "BodyTooLarge",
  "GooglePreparationError",
  "GoogleConnectError",
  "GoogleTokenError",
  "AdmissionRefusal",
]);

const token = (value: unknown): string =>
  typeof value === "string" &&
  (MACHINE_REASON.test(value) || HTTP_REASON.test(value) || FAILURE_CLASSES.has(value))
    ? value
    : "unlisted";

/**
 * A thrown value's class for a log line: a name from the fixed list, `unlisted` for any other error, else its type. The
 * name is read once, so the value checked is the value written, whatever an accessor answers next (#6118).
 */
export function googleFailureClass(error: unknown): string {
  try {
    if (!(error instanceof Error)) return typeof error;
    const name: unknown = error.name;
    return typeof name === "string" && FAILURE_CLASSES.has(name) ? name : "unlisted";
  } catch {
    return "unlisted";
  }
}
const counted = (value: unknown, min: number, max: number): number | undefined =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max
    ? (value as number)
    : undefined;

/** The severity a code logs at: INFO for a refusal the policy, the owner or the input decided, WARN otherwise. */
export function googleCallSeverity(code: GoogleErrorCode): "INFO" | "WARN" {
  return INFO_CODES.has(code) ? "INFO" : "WARN";
}

/**
 * What the failed request a `GoogleError` is the refusal of showed (#6073): Google's HTTP status, or an oversized
 * answer's bytes; undefined when it is no such refusal. Looked up by the very object, never by its code and reason.
 */
export type GoogleFailureAnswered = (
  refusal: GoogleError,
) => Pick<GoogleCallLine, "httpStatus" | "bytes"> | undefined;

/**
 * The failure each refusal made from another stands for (#6112, #6118): a send's `outcome_unknown` made from its refused
 * request's own refusal (`createGmailWriteFactories`, `./gmail-writes.ts`), the write engine's `outcome_unknown` and
 * reworded refusals (`./write-engine.ts`), the host's bounded copy of a call's refusal (`refusal`, `./host.ts`), or an
 * undo's answer made from its own request's (`createGoogleUndo`, `./undo.ts`). What that request's HTTP answer showed is
 * kept under the failure's own object (`McpConnection.answered`), so a line finds it through this, never by the
 * answer's code or reason: a copy linked to no request names no status.
 */
const madeFrom = new WeakMap<GoogleError, GoogleError>();

/** `refusal`, recorded as made from `failure`, or from what `failure` itself was made from (#6112). Never throws. */
export function googleRefusalFrom<T extends GoogleError>(refusal: T, failure: GoogleError): T {
  try {
    if (refusal !== failure) madeFrom.set(refusal, madeFrom.get(failure) ?? failure);
  } catch {
    /* A value that is no object stands for itself; the answer is the same. */
  }
  return refusal;
}

/** The failure `refusal` was made from (`googleRefusalFrom`), else `refusal` itself (#6112). */
export function googleRefusalOrigin(refusal: GoogleError): GoogleError {
  try {
    return madeFrom.get(refusal) ?? refusal;
  } catch {
    return refusal;
  }
}

/**
 * The code and reason of a failure a Google write threw (#6013 D3): the code and reason of the `GoogleError` it
 * carries (`GooglePreparationError.error`, the transport's `Failure.detail`), with what `answered` says that refusal's
 * HTTP answer showed (#6073); otherwise `upstream_error`, with the error's class name as its reason. Its message is
 * never read. Never throws.
 */
export function googleFailureFields(
  cause: unknown,
  answered?: GoogleFailureAnswered,
): Pick<GoogleCallLine, "code" | "reason" | "httpStatus" | "bytes"> {
  try {
    for (const key of ["error", "detail"] as const) {
      const carried =
        cause !== null && typeof cause === "object"
          ? (cause as Record<string, unknown>)[key]
          : undefined;
      if (carried === null || typeof carried !== "object") continue;
      const { code, reason } = carried as Partial<GoogleError>;
      if (typeof code === "string" && CODES.has(code)) {
        let facts: ReturnType<GoogleFailureAnswered>;
        try {
          facts = answered?.(carried as GoogleError);
        } catch {
          /* Without its facts the line still names the code and reason. */
        }
        return {
          code,
          reason: typeof reason === "string" ? reason : null,
          ...(facts?.httpStatus !== undefined ? { httpStatus: facts.httpStatus } : {}),
          ...(facts?.bytes !== undefined ? { bytes: facts.bytes } : {}),
        };
      }
    }
    return {
      code: "upstream_error",
      reason: cause instanceof Error ? googleFailureClass(cause) : "unknown",
    };
  } catch {
    return { code: "upstream_error", reason: "unknown" };
  }
}

/**
 * Writes the call's one line: `failed` for a failure a write threw (`Google write failed`), otherwise `Google call
 * refused`. A logger that throws, or a record that cannot be read, changes nothing: the call's answer stands.
 */
export function logGoogleCall(
  log: GoogleCallLogger | undefined,
  line: GoogleCallLine,
  kind: "refused" | "failed" = "refused",
): void {
  if (!log) return;
  try {
    const tool = typeof line.tool === "string" && TOOLS.has(line.tool) ? line.tool : "unlisted";
    const operation =
      typeof line.operation === "string" && OPERATIONS.has(line.operation) ? line.operation : null;
    const code: GoogleErrorCode =
      typeof line.code === "string" && CODES.has(line.code) ? line.code : "upstream_error";
    const reason = line.reason === null ? null : token(line.reason);
    const httpStatus =
      counted(line.httpStatus, 100, 599) ??
      (reason ? counted(Number(HTTP_REASON.exec(reason)?.[1]), 100, 599) : undefined);
    const bytes = counted(line.bytes, 0, Number.MAX_SAFE_INTEGER);
    log.emit({
      severityText: googleCallSeverity(code),
      body: `${kind === "failed" ? "Google write failed" : "Google call refused"}: ${tool} ${code}${reason ? `/${reason}` : ""}`,
      attributes: {
        "google.tool": tool,
        ...(operation ? { "google.operation": operation } : {}),
        "google.code": code,
        ...(reason ? { "google.reason": reason } : {}),
        ...(httpStatus !== undefined ? { "google.http_status": httpStatus } : {}),
        ...(bytes !== undefined ? { "google.bytes": bytes } : {}),
      },
    });
  } catch {
    /* A failing log never changes the answer. */
  }
}
