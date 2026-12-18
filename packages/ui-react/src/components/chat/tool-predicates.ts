import { z } from "zod";
import {
  defineToolComponentContract,
  parseToolPayload,
  visibleToolName,
  type ToolCallView,
} from "@schlessera/brain-ui-sdk/client";
import {
  APIFY_TOOL_NAMES,
  GMAIL_TOOL_NAMES,
  GOOGLE_NOTE_BODY_SCHEMA,
  GOOGLE_READ_APPROVAL_SCHEMA,
  GOOGLE_TRAINING_WARNING_SCHEMA,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { ToolCall } from "../../stores/chat-store.js";
import { googleReadInput } from "../../lib/tool-approval.js";

const APIFY_NAMES = new Set<string>(Object.values(APIFY_TOOL_NAMES));

/** The bare Apify operation tool name, whichever backend spelling carried it. */
export function apifyToolName(name: string): string | null {
  const bare = name.startsWith("mcp__") ? name.split("__").at(-1)! : name;
  return APIFY_NAMES.has(bare) ? bare : null;
}

let sendRecipientRefusalContract: ReturnType<typeof buildSendRecipientRefusalContract> | null =
  null;
const GOOGLE_SEND_RECIPIENT_REFUSAL = "Not sent: one recipient isn't on your send list.";

function buildSendRecipientRefusalContract() {
  return defineToolComponentContract({
    name: GMAIL_TOOL_NAMES.send,
    description: "",
    brief: () => "",
    input: z.object({}),
    payload: z.strictObject({
      ok: z.literal(false),
      tool: z.literal(GMAIL_TOOL_NAMES.send),
      error: z.strictObject({
        code: z.literal("policy_denied"),
        reason: z.literal("recipient_not_allowed"),
        message: z.string().max(500),
        count: z.number().int().min(0).optional(),
        limit: z.number().int().min(0).optional(),
      }),
    }),
  });
}

/** Display-only copy from an existing refusal code; never changes stored output. */
export function googleSendRefusal(tool: ToolCallView): string | null {
  if (
    ![
      visibleToolName(GMAIL_TOOL_NAMES.send, "pi"),
      visibleToolName(GMAIL_TOOL_NAMES.send, "claude"),
    ].includes(tool.name)
  )
    return null;
  sendRecipientRefusalContract ??= buildSendRecipientRefusalContract();
  const result = parseToolPayload(sendRecipientRefusalContract, tool.output);
  return result ? GOOGLE_SEND_RECIPIENT_REFUSAL : null;
}

/**
 * Whether a `google` request is drawn as a read card, by its own shape (#5353):
 * one that parses, or one that names itself a read (`request: "read"`) but
 * that this client cannot read, which gets the read card's refuse-only
 * fallback (#5366). A mail card's strict schema never carries `request`.
 * Brain's own cards, the training warning (#5127) and the note card (#5126),
 * are drawn here too, each as its own card.
 */
export function isGoogleReadRequest(tool: ToolCall): boolean {
  const input = googleReadInput(tool);
  return (
    GOOGLE_READ_APPROVAL_SCHEMA.safeParse(input).success ||
    GOOGLE_TRAINING_WARNING_SCHEMA.safeParse(input).success ||
    GOOGLE_NOTE_BODY_SCHEMA.safeParse(input).success ||
    (typeof input === "object" &&
      input !== null &&
      (input as { request?: unknown }).request === "read")
  );
}
