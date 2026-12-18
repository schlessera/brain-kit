import { z } from "zod";
import type { CalendarConfirmationFailure } from "../calendar.js";
import type { GoogleError } from "../catalog.js";
import { canonicalJson, sha256, outputs, type McpSearchPage } from "./codecs.js";
import { accountCall, Limit } from "./concurrency.js";
import {
  AdmissionRefusal,
  createRequester,
  denied,
  Failure,
  incompatible,
  cancelled,
  untilAbort,
  isTargetIndependentFailure,
  type McpConnection,
} from "./request.js";
import {
  catalogMissing,
  inputFor,
  isMcpWriteTool,
  mcpAllowedTools,
  object,
  operations,
  readCatalog,
  type Catalog,
  type McpInput,
  type McpReadOperation,
  type McpReadTool,
  type McpValue,
  type McpWriteInput,
  type McpWriteTool,
  type McpWriteValue,
} from "./tools.js";

/**
 * One of Google's approval requests: the locally described call, the server's machine
 * choices in form order, and the dialog Google asks the host to render. A search's own
 * thread reads carry `operation: "gmail.thread.get"` with `owner: "gmail.search"` (#6039),
 * because Google applies an answer to thread reads and they belong to that search. The
 * dialog text can quote mail, so it is untrusted: a host shows it to the owner inert and
 * never to a model.
 */
export interface McpApproval {
  /**
   * The operation this request is for: what Google applies an answer to, and what a card
   * names, its Always choices included.
   */
  operation: McpReadOperation;
  /**
   * The call this request belongs to, when that is another operation (#6012 review F1): a
   * thread page's message reads belong to their thread read, a search's hit reads, on its
   * first page (#6039) or a later one, to their search. What answers that call (a session
   * grant, its search) answers this request too; what the card says, and what Google
   * applies the answer to, stay `operation`'s.
   */
  owner?: McpReadOperation;
  tool: McpReadTool;
  arguments: Readonly<Record<string, unknown>>;
  choices: readonly string[];
  /** Google's Markdown message, when it sent one. */
  message?: string;
  /** Google's question, the choice's title, when it sent one. */
  question?: string;
  /** Google's label for each choice, parallel to `choices`, when it sent them. */
  labels?: readonly string[];
}
export interface GoogleMcpOptions extends McpConnection {
  account: string;
  /**
   * Return an offered value to send it, or null to end the call locally as Google's denial would
   * (`approval_denied/approval`). A `GoogleError` is the caller's own refusal (#6074), such as a
   * transient hold on its turn: the read ends with exactly that error, sends no answer, and is
   * never taken for a denial of its target, so a search's hit read refused so fails its search
   * rather than leaving the hit out.
   */
  approve?: (
    request: McpApproval,
    signal: AbortSignal,
  ) => string | null | GoogleError | Promise<string | null | GoogleError>;
}
type McpOmission = Pick<GoogleError, "code" | "reason">;
/**
 * A call's answer. What a refused HTTP answer showed (#6059) is no part of it: the connection's `answered` tells a
 * host, under the refusal object the call fails with (#6073), and the host's log line reads it from there (#6112).
 */
export type McpResult<T> =
  | {
      ok: true;
      value: T;
      /** Owner-only search diagnostics, bounded by the page size; never part of a model-facing value. */
      omitted?: McpOmission[];
    }
  | { ok: false; error: GoogleError };
/**
 * Google's confirmation of one write (#4211 scope 6): the tool, the
 * arguments of the request Google asks about as this client sent them (#4217:
 * a caller may allow exactly its own request), and the machine choices Google
 * offered. Calendar dialog text goes separately to
 * the host's receipt, never to this decision or the model.
 */
export interface McpWriteConfirmation {
  tool: McpWriteTool;
  arguments: Readonly<Record<string, unknown>>;
  choices: readonly string[];
}
/**
 * A confirmation the client declined itself, never asking the caller:
 * unreadable (no `approval_choice` form, or a tool error), or asked again
 * after Allow once went. Metadata only: an unreadable request's choices are
 * not trusted, so none are kept.
 */
export interface McpUnansweredConfirmation extends Pick<McpWriteConfirmation, "tool" | "choices"> {
  reason: "confirmation_unreadable" | "confirmation_repeated";
  validation?: CalendarConfirmationFailure;
}
/** The caller's decision on one read (#5563), as a write's {@link McpWriteHooks.admit}. */
export interface McpReadHooks {
  /**
   * The read's admission: called synchronously immediately before each
   * request that may complete it (the read, its retry, and an approval answer
   * other than `DENY_ONCE`), after every transport wait: catalog discovery,
   * the account's semaphore and the token. An error ends the read, and that
   * request is not sent. A denial goes unchecked: it carries nothing and
   * stops Google.
   */
  admit(): GoogleError | null;
}
/** The caller's two decisions on one write. */
export interface McpWriteHooks {
  /**
   * The write's final admission: called synchronously immediately before the
   * request that may execute it, after every transport wait, with the
   * credential that request's token was issued under (null when the
   * connection named none, #5563). An error ends the call, and nothing is sent.
   */
  admit(credential: string | null): GoogleError | null;
  /**
   * Google asked to confirm the write. Null answers `ALLOW_ONCE`; an error
   * declines, and Google is sent nothing more, so the write did not run.
   */
  confirm(request: McpWriteConfirmation): GoogleError | null;
  /** Stage display data only after the original request passed confirmation.
   * The answer's synchronous admission still runs after this wait. */
  prepareCalendarAnswer?(dialog: {
    tool: McpWriteTool;
    choices: string[];
    message?: string;
    question?: string;
    labels?: string[];
  }): Promise<boolean>;
  /**
   * The allowed answer's last check: called synchronously immediately before
   * it is sent, after every wait. An error withholds it, and the write did not run.
   */
  answer(): GoogleError | null;
  /** A confirmation this client declined without asking. Recording it never changes the call's answer. */
  unanswered(request: McpUnansweredConfirmation): void;
  /**
   * The allowed answer never left: its request failed before it was sent
   * (the call was cancelled, or the credential failed while it waited for
   * its token), before `answer` ran, or `answer` refused it and it is not
   * made again (`held`, #6074). Google executes nothing until it is
   * answered, so the write did not run. Recording it never changes the
   * call's answer.
   */
  unsent(failure: GoogleError): void;
  /**
   * The allowed answer's last check (`answer`) refused it with `failure`, so it never left (#6074). For a
   * transient hold, the caller waits it out and answers null once it clears: the same answer, with the same
   * `requestState`, is then checked again and made again, so nothing is sent while held and the write's
   * request is never sent twice. Otherwise, or once the wait ends, it answers the refusal the write answers
   * with. Without it, a refusal at the answer stands, as it does once it was asked {@link GOOGLE_HELD_ANSWER_WAITS}
   * times for one write (#6121). A refusal that stands is reported `unsent`.
   */
  held?(failure: GoogleError): Promise<GoogleError | null>;
}
interface WriteState {
  dispatched: boolean;
  /** Host-only evidence of a possible change. Never a successful result. */
  unverifiedEvent?: { id: string; fingerprint: string };
}
/** A write's answer. `dispatched` is false only when Google cannot have executed it. */
type McpWriteResult<T> = { ok: true; value: T } | ({ ok: false; error: GoogleError } & WriteState);
export interface GoogleMcpClient {
  /**
   * Discover the catalog now. The first execute also discovers it if needed.
   * Answers the allow-listed tools the catalog lacks (`catalogMissing`, #5599
   * item 33): absent from `tools/list`, or listed in a shape this client drops.
   */
  start(signal?: AbortSignal): Promise<McpResult<{ missing: string[] }>>;
  /**
   * Search omits target-dependent read failures while labels are hidden; this local policy is never sent to Google.
   * `hooks.admit` refusing answers its own error, and that request was never sent. `owner` names the call this read
   * belongs to when that is another operation (#6012): a thread page's message reads belong to its thread read, and
   * a search's hit reads, on its first page (#6039) or a later one, to its search. Google's approval request carries
   * it as `owner` beside the operation actually called (review F1), so what answers that call can answer the
   * request, while the card and Google's Always choices name what Google is asked to do.
   */
  execute<O extends McpReadOperation>(
    operation: O,
    input: McpInput<O>,
    signal?: AbortSignal,
    hiddenLabels?: readonly string[],
    hooks?: McpReadHooks,
    owner?: McpReadOperation,
  ): Promise<McpResult<McpValue<O>>>;
  /** One write tool call, never retried, under the account's write limit. */
  write<T extends McpWriteTool>(
    tool: T,
    input: McpWriteInput<T>,
    signal: AbortSignal,
    hooks: McpWriteHooks,
  ): Promise<McpWriteResult<McpWriteValue<T>>>;
}

const approvalForm = z.object({
  requestState: z.string().min(1),
  inputRequests: z.strictObject({
    approval_choice: z.object({
      method: z.literal("elicitation/create"),
      params: z.object({
        mode: z.literal("form"),
        message: z.string().optional(),
        requestedSchema: z.object({
          type: z.literal("object"),
          required: z.tuple([z.literal("approval_choice")]),
          properties: z.strictObject({
            approval_choice: z
              .object({
                type: z.literal("string"),
                enum: z.array(z.string().min(1)).min(1),
                title: z.string().optional(),
                enumNames: z.array(z.string()).optional(),
              })
              .refine(
                (choice) =>
                  choice.enumNames === undefined || choice.enumNames.length === choice.enum.length,
              ),
          }),
        }),
      }),
    }),
  }),
});
// A Calendar answer may only continue the original request. Refuse any
// additional instructions or alternative arguments, including nested fields
// that the general approval form would otherwise discard.
const calendarPromptEnvelope = z.object({
  resultType: z.literal("input_required"),
  content: z.array(z.never()).optional(),
  structuredContent: z.never().optional(),
  isError: z.literal(false).optional(),
});
const calendarReadForm = approvalForm.extend(calendarPromptEnvelope.shape);

// Google's elicitation guide allows presentation hints on InputRequiredResult.
// None select a tool, supply a label for the receipt or travel in the answer.
// Keep this separate from calendarPromptEnvelope: metadata alone cannot tell
// us that a prompt was mixed with a completed write.
const calendarIcons = z.array(
  z.strictObject({
    src: z.string(),
    mimeType: z.string().optional(),
    sizes: z.array(z.string()).optional(),
    theme: z.enum(["light", "dark"]).optional(),
  }),
);
const calendarResultMetadata = z.strictObject({
  title: z.string().optional(),
  icons: calendarIcons.optional(),
  isConfirmation: z.literal(true).optional(),
  "io.modelcontextprotocol/serverInfo": z
    .strictObject({
      name: z.string(),
      version: z.string(),
      title: z.string().optional(),
      icons: calendarIcons.optional(),
      description: z.string().optional(),
      websiteUrl: z.string().optional(),
    })
    .optional(),
});

// Only fixed categories leave this parser. In particular, Zod paths, extra
// keys, the opaque continuation and display strings are not diagnostics.
function invalidCalendarForm(error: z.ZodError): CalendarConfirmationFailure {
  const issue = error.issues[0]!;
  if (issue.code === "unrecognized_keys") return "extra_fields";
  const path = issue.path;
  if (path[0] !== "inputRequests") return "envelope";
  if (path.includes("enumNames")) return "choice_labels";
  if (path.includes("enum")) return "choices";
  if (path.includes("title") || path.includes("message")) return "display";
  if (issue.code === "custom" && path.at(-1) === "approval_choice") return "choice_labels";
  return "decision_field";
}

function calendarConfirmationFailure(
  form: z.infer<typeof approvalForm>,
  tool: McpWriteTool,
): CalendarConfirmationFailure | undefined {
  // Google binds the opaque requestState to the original arguments. The
  // localized preview and labels never supply arguments or an answer.
  const params = form.inputRequests.approval_choice.params;
  const choice = params.requestedSchema.properties.approval_choice;
  const bare =
    params.message === undefined && choice.title === undefined && choice.enumNames === undefined;
  if (!bare) {
    if (!params.message?.trim()) return "display";
    const named = choice.title?.match(
      /\b(?:create_event|update_event|delete_event|respond_to_event)\b/g,
    );
    if (!named) return "missing_tool";
    if (named.length !== 1 || named[0] !== tool) return "tool_identity";
    if (!choice.enumNames?.every((label) => label.trim().length > 0)) return "choice_labels";
  }
  if (
    new Set(choice.enum).size !== choice.enum.length ||
    !choice.enum.every((value) =>
      [
        "ALLOW_ONCE",
        "DENY_ONCE",
        "ALLOW_TOOL_ALWAYS",
        "ALLOW_AUDIENCE_ALWAYS",
        "ALLOW_RESOURCE_ALWAYS",
        "ALLOW_OWNER_ALWAYS",
      ].includes(value),
    )
  )
    return "choices";
}
const complete = z.object({
  resultType: z.literal("complete").optional(),
  isError: z.literal(false).optional(),
  // Validate in place. Rebuilding the record drops keys such as
  // __proto__ before Calendar can fingerprint the complete event.
  structuredContent: z.custom<Record<string, unknown>>(object),
  inputRequests: z.never().optional(),
});
const listPage = z.object({
  tools: z.array(z.unknown()),
  nextCursor: z.string().min(1).optional(),
});

/** `work`'s answer. */
async function result<T>(work: () => Promise<T>): Promise<McpResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    // The caller's own admission refusal answers as itself: the request it stopped never left.
    return {
      ok: false,
      error: (error instanceof Failure || error instanceof AdmissionRefusal
        ? error
        : incompatible("unexpected_shape")
      ).detail,
    };
  }
}

/**
 * Whether a failed read of one search hit's thread leaves that hit out rather than failing the page (#4553): a denied
 * approval or a tool error always; with hidden labels, any failure that may be the hit's own. Account, endpoint and
 * local-call failures fail the page.
 */
export function gmailSearchHitOmitted(
  failure: GoogleError,
  hiddenLabels: readonly string[],
): boolean {
  return (
    failure.code === "approval_denied" ||
    (failure.code === "upstream_error" && failure.reason === "tool_error") ||
    (hiddenLabels.length > 0 && !isTargetIndependentFailure(failure))
  );
}

/**
 * Whether a search hit lists exactly its whole thread, each message once and with its label
 * ids, so that the hit alone establishes the thread's labels and its aggregates. A hit without
 * a count, or one listing more or fewer messages than it reports, is read instead.
 */
function listsWholeThread(hit: McpSearchPage["threads"][number]): boolean {
  const messages = hit.messages ?? [];
  const total = hit.messageCount;
  return (
    total !== undefined &&
    total >= 1 &&
    messages.length === total &&
    new Set(messages.map((message) => message.id)).size === total &&
    messages.every((message) => message.labelIds !== undefined)
  );
}

/** Plan §8: the catalog stays in memory and is refreshed well within its 30-day bound. */
const CATALOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * How many times one write's allowed answer is handed to `held` (#6121): each wait the caller ends with null makes the
 * answer again, and a refusal at its check after the last of them stands. A caller's waits are bounded in time by its
 * own hold bound; this bounds the loop itself, so a `held` that answers null while `answer` keeps refusing ends in that
 * refusal rather than making the answer again without end.
 */
export const GOOGLE_HELD_ANSWER_WAITS = 8;

/** The server's live tool list, every page of it: at most 32 cursors, a repeated one refused. */
async function listTools(
  request: ReturnType<typeof createRequester>,
  signal: AbortSignal,
): Promise<unknown[]> {
  const entries: unknown[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const response = await request(
      { method: "tools/list", params: cursor ? { cursor } : {} },
      "read",
      signal,
    );
    const page = listPage.safeParse(response);
    if (!page.success) throw incompatible("catalog_shape");
    for (const entry of page.data.tools) entries.push(entry);
    cursor = page.data.nextCursor;
    if (cursor && (cursors.has(cursor) || cursors.size >= 32))
      throw incompatible("catalog_pagination");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return entries;
}

/**
 * One server's live tool list compared with the host's allow-list (#5604): tool names only, never Google's
 * descriptions or schemas. Sorted, each name once.
 */
export interface GoogleMcpCatalogCheck {
  /** Allowed tools the live list does not name: each operation that needs one answers `catalog_mismatch`. */
  missing: string[];
  /**
   * Allowed tools the live list names that `readCatalog` does not accept (a schema that no longer takes the host's
   * input, or a tool listed twice): the same answer.
   */
  incompatible: string[];
  /** Live tools the allow-list does not name. The host never calls them. */
  unlisted: string[];
}

/**
 * Reads `connection`'s live tool list as a call's discovery reads it (the same requests, pages and `readCatalog`) and
 * compares it with the allow-list (`mcpAllowedTools`), outside any call: `brain google status --catalog` (#5604). It
 * calls no tool, so it never reads mail or asks for an approval, and it keeps nothing. Given an `account`, the listing
 * takes one of that account's read slots, as a client's discovery does, so a host's check never runs beside its full
 * share of reads (#5604 item 39).
 */
export async function checkGoogleMcpCatalog(
  connection: McpConnection & { account?: string },
  signal: AbortSignal = new AbortController().signal,
): Promise<McpResult<GoogleMcpCatalogCheck>> {
  const request = createRequester(connection);
  return result(async () => {
    const list = () => listTools(request, signal);
    const entries = connection.account
      ? await accountCall(connection.account, "read", signal, list)
      : await list();
    const usable = readCatalog(connection.server, entries);
    const live = new Set<string>();
    for (const entry of entries)
      if (object(entry) && typeof entry.name === "string") live.add(entry.name);
    const allowed: readonly string[] = mcpAllowedTools(connection.server);
    const sorted = (names: Iterable<string>) => [...new Set(names)].sort();
    return {
      missing: sorted(allowed.filter((name) => !live.has(name))),
      incompatible: sorted(
        allowed.filter(
          (name) => live.has(name) && !(usable as ReadonlyMap<string, unknown>).has(name),
        ),
      ),
      unlisted: sorted([...live].filter((name) => !allowed.includes(name))),
    };
  });
}

/** One stateless client and one memory-only catalog for this credential and server. */
export function createGoogleMcpClient(options: GoogleMcpOptions): GoogleMcpClient {
  const request = createRequester(options);
  const initializing = new Limit(1);
  let catalog: Catalog | undefined;
  let discoveredAt = 0;
  const current = () =>
    catalog && Date.now() - discoveredAt < CATALOG_MAX_AGE_MS ? catalog : undefined;
  async function discover(signal: AbortSignal) {
    const known = current();
    if (known) return known;
    return initializing.run(signal, async () => {
      const known = current();
      if (known) return known;
      catalog = readCatalog(options.server, await listTools(request, signal));
      discoveredAt = Date.now();
      return catalog;
    });
  }

  // Check before handing a read to the host. A session grant or an
  // earlier answer can otherwise approve a different target under lock.
  function approval(
    reply: Record<string, unknown>,
    kind: "read" | McpWriteTool,
  ): { form?: z.infer<typeof approvalForm>; validation?: CalendarConfirmationFailure } {
    if (options.server !== "calendar") {
      const parsed = approvalForm.safeParse(reply);
      return reply.isError !== true && parsed.success ? { form: parsed.data } : {};
    }
    const parsed = calendarReadForm.safeParse(reply);
    if (!parsed.success) return { validation: invalidCalendarForm(parsed.error) };
    const form = parsed.data;
    const { _meta, ...envelope } = reply;
    if (_meta !== undefined) {
      const metadata = calendarResultMetadata.safeParse(_meta);
      if (
        kind === "read" ||
        !metadata.success ||
        canonicalJson(metadata.data) !== canonicalJson(_meta)
      )
        return { validation: "result_metadata" };
    }
    if (canonicalJson(form) !== canonicalJson(envelope)) {
      const requests = reply.inputRequests;
      if (object(requests) && object(requests.approval_choice)) {
        const params = requests.approval_choice.params;
        if (object(params) && Object.hasOwn(params, "_meta"))
          return { validation: "prompt_metadata" };
      }
      return { validation: "extra_fields" };
    }
    if (kind !== "read") {
      const validation = calendarConfirmationFailure(form, kind);
      if (validation) return { validation };
    }
    return { form };
  }

  async function call<T extends McpReadTool>(
    operation: McpReadOperation,
    tool: T,
    args: Record<string, unknown>,
    signal: AbortSignal,
    hooks?: McpReadHooks,
    owner?: McpReadOperation,
  ): Promise<z.output<(typeof outputs)[T]>> {
    const headers = (await discover(signal)).get(tool);
    if (!headers) throw incompatible("catalog_mismatch");
    const params = { name: tool, arguments: args };
    // Checked again immediately before each request that may complete the read, after discovery, the semaphore and its token (#5563).
    const admit = hooks ? { admit: () => hooks.admit() } : {};
    let reply = await request({ method: "tools/call", params, headers, ...admit }, "read", signal);
    const prompted = reply.resultType === "input_required";
    if (prompted) {
      const { form } = approval(reply, "read");
      if (!form || !options.approve) throw denied();
      const { message, requestedSchema } = form.inputRequests.approval_choice.params;
      const { enum: choices, title, enumNames } = requestedSchema.properties.approval_choice;
      let answer: string | null | GoogleError;
      try {
        answer = await untilAbort(
          Promise.resolve(
            options.approve(
              {
                operation,
                ...(owner === undefined ? {} : { owner }),
                tool,
                arguments: { ...args },
                choices: [...choices],
                ...(message === undefined ? {} : { message }),
                ...(title === undefined ? {} : { question: title }),
                ...(enumNames === undefined ? {} : { labels: [...enumNames] }),
              },
              signal,
            ),
          ),
          signal,
        );
      } catch {
        if (signal.aborted) throw cancelled();
        throw denied();
      }
      // The caller's own refusal (#6074) ends the read with it: nothing is answered, and nothing reads as a denial.
      if (answer !== null && typeof answer === "object") throw new AdmissionRefusal(answer);
      if (!answer || !choices.includes(answer)) throw denied();
      reply = await request(
        {
          method: "tools/call",
          headers,
          ...(answer === "DENY_ONCE" ? {} : admit),
          params: {
            ...params,
            requestState: form.requestState,
            inputResponses: {
              approval_choice: { action: "accept", content: { approval_choice: answer } },
            },
          },
        },
        "read",
        signal,
        true,
      );
      if (answer === "DENY_ONCE") throw denied();
    }
    const envelope = complete.safeParse(reply);
    const data = envelope.success && outputs[tool].safeParse(envelope.data.structuredContent);
    if (!data || !data.success) {
      if (prompted) throw denied();
      if (reply.isError === true) throw new Failure("upstream_error", "tool_error");
      throw incompatible("unexpected_shape");
    }
    const idField = {
      get_thread: "threadId",
      get_event: "eventId",
      get_message: "messageId",
      get_draft: "draftId",
    } as const;
    if ("id" in data.data && data.data.id !== args[idField[tool as keyof typeof idField]]) {
      throw prompted ? denied() : incompatible("result_id");
    }
    return data.data as z.output<(typeof outputs)[T]>;
  }

  /**
   * One write. Its final admission runs immediately before the request; a
   * confirmation Google asks for is answered `ALLOW_ONCE` only when the caller
   * allows it, once more immediately before that answer goes, and a hold that
   * check meets is the caller's to wait out (`held`, #6074). Anything a sent
   * write answers that this does not read may have happened: `outcome_unknown`.
   */
  async function writeCall<T extends McpWriteTool>(
    tool: T,
    args: Record<string, unknown>,
    signal: AbortSignal,
    hooks: McpWriteHooks,
    state: WriteState,
  ) {
    const headers = (await discover(signal)).get(tool);
    if (!headers) throw incompatible("catalog_mismatch");
    const params = { name: tool, arguments: args };
    let reply = await request(
      {
        method: "tools/call",
        params,
        headers,
        admit: (credential) => {
          const refusal = hooks.admit(credential);
          state.dispatched = refusal === null;
          return refusal;
        },
      },
      "write",
      signal,
    );
    /** The caller's record of a confirmation this client declines itself; it never changes the answer. */
    const unanswered = (request: McpUnansweredConfirmation) => {
      try {
        hooks.unanswered(request);
      } catch {
        /* Metadata only. */
      }
    };
    /** The caller's record of an allowed answer that never left; it never changes the answer. */
    const unsent = (failure: GoogleError) => {
      try {
        hooks.unsent(failure);
      } catch {
        /* Metadata only. */
      }
    };
    const offered = (form: z.infer<typeof approvalForm>) => [
      ...form.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice.enum,
    ];
    // The requester has checked the RPC identity and JSON spelling. Even an
    // invalid tool envelope can identify a possible change. Keep that target
    // for the journal only, including after an answer to a confirmation.
    const retainEvent = async () => {
      const raw = reply.structuredContent;
      if (
        options.server === "calendar" &&
        object(raw) &&
        typeof raw.id === "string" &&
        raw.id.length > 0 &&
        raw.id.length <= 2048
      ) {
        state.unverifiedEvent = { id: raw.id, fingerprint: await sha256(canonicalJson(raw)) };
      }
    };
    if (reply.resultType === "input_required") {
      const { form, validation } = approval(reply, tool);
      if (!form)
        unanswered({
          tool,
          choices: [],
          reason: "confirmation_unreadable",
          ...(validation ? { validation } : {}),
        });
      // A prompt mixed with a result cannot establish that Google waited.
      if (options.server === "calendar" && !calendarPromptEnvelope.safeParse(reply).success) {
        await retainEvent();
        throw new Failure("outcome_unknown", "confirmation_unreadable");
      }
      state.dispatched = false;
      const unreadable = new Failure("approval_denied", "confirmation_unreadable").detail;
      if (!form) throw new AdmissionRefusal(unreadable);
      const choices = offered(form);
      // A copy: the answer resends these arguments, which nothing the caller does may change.
      const refusal = hooks.confirm({ tool, arguments: structuredClone(args), choices });
      if (refusal || !choices.includes("ALLOW_ONCE"))
        throw new AdmissionRefusal(refusal ?? unreadable);
      if (options.server === "calendar" && hooks.prepareCalendarAnswer) {
        const { message, requestedSchema } = form.inputRequests.approval_choice.params;
        const { title, enumNames } = requestedSchema.properties.approval_choice;
        const prepared = await hooks
          .prepareCalendarAnswer({
            tool,
            choices: offered(form),
            ...(message === undefined ? {} : { message }),
            ...(title === undefined ? {} : { question: title }),
            ...(enumNames === undefined ? {} : { labels: [...enumNames] }),
          })
          .catch(() => false);
        if (!prepared) {
          const failure = new Failure("unavailable", "answer_recording_unavailable").detail;
          unsent(failure);
          throw new AdmissionRefusal(failure);
        }
      }
      let reached = false;
      let waits = 0;
      for (;;) {
        try {
          reply = await request(
            {
              method: "tools/call",
              headers,
              admit: () => {
                reached = true;
                const late = hooks.answer();
                state.dispatched = late === null;
                return late;
              },
              params: {
                ...params,
                requestState: form.requestState,
                inputResponses: {
                  approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
                },
              },
            },
            "write",
            signal,
            true,
          );
          break;
        } catch (error) {
          // Failed before its last check, so before it was sent (cancelled, or the credential failed): the write did not run.
          if (!reached) {
            unsent(
              error instanceof Failure ? error.detail : incompatible("unexpected_shape").detail,
            );
            throw error;
          }
          if (!(error instanceof AdmissionRefusal)) throw error;
          // Its last check refused it, so it never left (#6074): the caller waits out a transient hold, and the same
          // answer, with the same request state, is checked again and made again once it clears. Nothing else is resent.
          // Past `GOOGLE_HELD_ANSWER_WAITS` waits the refusal stands (#6121).
          let failure: GoogleError | null = error.detail;
          if (hooks.held && waits < GOOGLE_HELD_ANSWER_WAITS) {
            waits++;
            try {
              failure = await hooks.held(error.detail);
            } catch {
              failure = error.detail;
            }
          }
          if (failure) {
            unsent(failure);
            throw new AdmissionRefusal(failure);
          }
          reached = false;
        }
      }
      // A second request after an allowed answer: the write may have run. It is never answered.
      if (reply.resultType === "input_required") {
        const { form: again } = approval(reply, tool);
        unanswered({
          tool,
          choices: again ? offered(again) : [],
          reason: "confirmation_repeated",
        });
        await retainEvent();
        throw new Failure("outcome_unknown", "confirmation_repeated");
      }
    }
    const envelope = complete.safeParse(reply);
    const data = envelope.success && outputs[tool].safeParse(envelope.data.structuredContent);
    if (!data || !data.success) {
      await retainEvent();
      if (reply.isError === true && !state.unverifiedEvent)
        throw new Failure("upstream_error", "tool_error");
      throw new Failure("outcome_unknown", "unexpected_shape");
    }
    return data.data as McpWriteValue<T>;
  }

  async function search(
    args: Record<string, unknown>,
    signal: AbortSignal,
    hiddenLabels: readonly string[],
    omitted: McpOmission[],
    hooks?: McpReadHooks,
  ): Promise<McpSearchPage> {
    // The search view lists at most five messages per thread, so a hit establishes its
    // thread's labels only when it lists the whole thread. Every other hit is read before it
    // is exposed, retaining only the fields from that read. The read belongs to this search
    // (#4553): its approval request is for the thread read Google applies an answer to, and
    // names the search as its owner (#6039), as a later page's hit reads do (#6012).
    if (!(await discover(signal)).has("get_thread")) throw incompatible("catalog_mismatch");
    const page = await call("gmail.search", "search_threads", args, signal, hooks);
    if (page.threads.length > Number(args.pageSize)) throw incompatible("search_page_size");
    const threads: McpSearchPage["threads"] = [];
    for (const hit of page.threads) {
      if (listsWholeThread(hit)) {
        threads.push(hit);
        continue;
      }
      try {
        const parsed = inputFor("get_thread").safeParse({
          threadId: hit.id,
          messageFormat: "MINIMAL",
        });
        if (!parsed.success) throw incompatible("thread_id");
        threads.push(
          await call("gmail.thread.get", "get_thread", parsed.data, signal, hooks, "gmail.search"),
        );
      } catch (error) {
        // Cancellation ends the search even when its last hit could not be read.
        if (hiddenLabels.length > 0 && signal.aborted) throw cancelled();
        // With hidden labels, a target-dependent failure leaves only this hit's visibility
        // unknown. Omit it; account, endpoint and local-call failures still fail the page.
        // With nothing hidden, keep the existing omission of denied/tool-error hits only.
        if (!(error instanceof Failure) || !gmailSearchHitOmitted(error.detail, hiddenLabels))
          throw error;
        if (hiddenLabels.length > 0)
          omitted.push({ code: error.detail.code, reason: error.detail.reason });
      }
    }
    if (threads.length === page.threads.length) return { ...page, threads };
    // A denied hit cannot contribute its count or other search metadata.
    return { threads, ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}) };
  }

  return {
    start(signal = new AbortController().signal) {
      return result(() =>
        accountCall(options.account, "read", signal, async () => ({
          missing: catalogMissing(options.server, await discover(signal)),
        })),
      );
    },
    async execute<O extends McpReadOperation>(
      operation: O,
      input: McpInput<O>,
      signal = new AbortController().signal,
      hiddenLabels: readonly string[] = [],
      hooks?: McpReadHooks,
      owner?: McpReadOperation,
    ) {
      const omitted: McpOmission[] = [];
      const outcome = await result(() =>
        accountCall(options.account, "read", signal, async () => {
          if (
            typeof operation !== "string" ||
            !Object.hasOwn(operations, operation) ||
            !mcpAllowedTools(options.server).includes(operations[operation]) ||
            (owner !== undefined &&
              (typeof owner !== "string" ||
                !Object.hasOwn(operations, owner) ||
                !mcpAllowedTools(options.server).includes(operations[owner])))
          )
            throw new Failure("invalid_input", "unlisted_operation");
          const tool = operations[operation];
          const args = inputFor(tool).safeParse(input);
          if (!args.success) throw new Failure("invalid_input", "arguments");
          const value =
            tool === "search_threads"
              ? await search(args.data, signal, hiddenLabels, omitted, hooks)
              : await call(operation, tool, args.data, signal, hooks, owner);
          return value as McpValue<O>;
        }),
      );
      return outcome.ok && omitted.length > 0 ? { ...outcome, omitted } : outcome;
    },
    async write<T extends McpWriteTool>(
      tool: T,
      input: McpWriteInput<T>,
      signal: AbortSignal,
      hooks: McpWriteHooks,
    ): Promise<McpWriteResult<McpWriteValue<T>>> {
      const state: WriteState = { dispatched: false };
      try {
        const value = await accountCall(options.account, "write", signal, async () => {
          if (!isMcpWriteTool(tool) || !mcpAllowedTools(options.server).includes(tool))
            throw new Failure("invalid_input", "unlisted_operation");
          const args = inputFor(tool).safeParse(input);
          if (!args.success) throw new Failure("invalid_input", "arguments");
          return writeCall(tool, args.data as Record<string, unknown>, signal, hooks, state);
        });
        return { ok: true, value };
      } catch (error) {
        const detail =
          error instanceof Failure || error instanceof AdmissionRefusal
            ? error.detail
            : state.dispatched
              ? new Failure("outcome_unknown", "unexpected_shape").detail
              : incompatible("unexpected_shape").detail;
        return { ok: false, error: detail, ...state };
      }
    },
  };
}
