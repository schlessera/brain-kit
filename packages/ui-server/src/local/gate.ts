/**
 * Which requests a local server answers (#3136). It is decided from the
 * request alone, before its route reads a body or has an effect. An untrusted
 * repository gets the listed routes and nothing else, so a route added later
 * is refused until someone decides it needs none of the repository's code.
 */
import type {
  CapabilityId,
  CapabilityReason,
  ClientMessage,
} from "@schlessera/brain-ui-sdk/protocol";

import { CapabilityUnavailableError } from "../capabilities/resolver.js";
import type { LocalMode } from "./mode.js";

type Rule = readonly [methods: string, path: RegExp];
const matches = (rules: readonly Rule[], method: string, path: string) =>
  rules.some(([methods, pattern]) => methods.split(" ").includes(method) && pattern.test(path));

/** What local mode never does, trusted or not. */
const NEVER: readonly (readonly [CapabilityId, CapabilityReason, readonly Rule[]])[] = [
  [
    "unattended",
    "disabled_in_local_mode",
    [
      ["POST", /^\/api\/(?:queue|share)$/u],
      ["POST", /^\/api\/schedules(?:\/|$)/u],
      ["POST", /^\/api\/internal\//u],
    ],
  ],
  [
    "undo",
    "snapshot_unavailable",
    [
      ["POST", /^\/api\/sessions\/[^/]+\/turns\/[^/]+\/(?:revert|journal\/code\/revert)$/u],
      ["POST", /^\/api\/storage\/removals(?:\/|$)/u],
      ["POST", /^\/api\/files\/keep$/u],
      // Every policy edit is published inside a journaled window.
      ["POST", /^\/api\/trust-settings\//u],
      ["POST", /^\/api\/(?:apify|google|brain\/sync)\/policy(?:\/|$)/u],
      ["POST", /^\/api\/sessions\/[^/]+\/safety\/reviews\/future\//u],
    ],
  ],
];

/** What needs no code of the repository's: accounts, settings, recorded work and files as data. */
const DATA_ONLY: readonly Rule[] = [
  ["GET POST PUT DELETE", /^\/api\/auth\//u],
  ["GET", /^\/api\/(?:health|vpn-check|bootstrap|providers|tool-permissions)$/u],
  ["GET POST", /^\/api\/status(?:\/|$)/u],
  ["GET", /^\/api\/sessions(?:\/|$)/u],
  ["DELETE", /^\/api\/sessions\/[^/]+\/network-grants\/[^/]+$/u],
  ["GET POST", /^\/api\/chat-deletions(?:\/|$)/u],
  ["GET POST", /^\/api\/activity\//u],
  ["GET", /^\/api\/(?:governance|journal|storage|policy-proposals|trust-settings)(?:\/|$)/u],
  ["DELETE", /^\/api\/storage\/(?:scans|maintenance|removals)\/[^/]+$/u],
  ["GET", /^\/api\/agent-policy$/u],
  ["GET", /^\/api\/drafts(?:\/|$)/u],
  ["PUT DELETE", /^\/api\/drafts\/[^/]+$/u],
  ["POST", /^\/api\/drafts\/[^/]+\/(?:attachments|bind)$/u],
  ["GET", /^\/api\/attachments\//u],
  ["GET", /^\/api\/files\//u],
  ["PUT DELETE", /^\/api\/files\/untrusted$/u],
  ["GET", /^\/api\/models(?:\/pricing)?$/u],
  ["PUT", /^\/api\/models\/[^/]+$/u],
  ["GET POST DELETE", /^\/api\/pi-auth\//u],
  ["GET PUT", /^\/api\/web-search$/u],
  ["GET POST", /^\/api\/push\//u],
  ["DELETE", /^\/api\/tool-permissions\/[^/]+$/u],
  ["GET PUT", /^\/api\/settings\/voice$/u],
  ["GET", /^\/api\/voice\/(?:personas|personas\/[^/]+|providers|capabilities)$/u],
  ["GET PUT", /^\/api\/voice\/dictation\/settings$/u],
  ["GET PUT DELETE", /^\/api\/secrets(?:\/|$)/u],
  // The account's own state and what the owner takes back. What the policy directs waits for trust.
  ["GET", /^\/api\/google\//u],
  ["POST", /^\/api\/google\/(?:disconnect|approvals\/revoke|training-confirmations\/withdraw)$/u],
  ["GET", /^\/api\/apify$/u],
  ["POST", /^\/api\/apify\/actors\/revoke$/u],
];

/** Reads under a listed path that ask an outside account for what the repository's policy allows. */
const POLICY_DIRECTED: readonly Rule[] = [
  ["GET", /^\/api\/sessions\/[^/]+\/google\/gmail\/messages\/[^/]+\/body$/u],
];

// Hono answers HEAD from the GET route.
const verbOf = (method: string) => (method === "HEAD" ? "GET" : method);

/**
 * Whether an API request can run the repository's code, or act in an outside
 * account as its policy directs, so its route asks for `repository_code`.
 */
export const needsCode = (method: string, path: string): boolean =>
  path.startsWith("/api/") &&
  (matches(POLICY_DIRECTED, verbOf(method), path) || !matches(DATA_ONLY, verbOf(method), path));

/** The refusal of an API request, or undefined when its route may answer. */
export function refuseRequest(
  local: LocalMode,
  method: string,
  path: string,
): CapabilityUnavailableError | undefined {
  if (!path.startsWith("/api/")) return undefined;
  const verb = verbOf(method);
  for (const [capability, reason, rules] of NEVER)
    if (matches(rules, verb, path)) return new CapabilityUnavailableError(capability, reason);
  return needsCode(method, path) ? local.codeRefusal() : undefined;
}

/** Frames that read or settle what is already recorded. */
const DATA_FRAMES: ReadonlySet<ClientMessage["type"]> = new Set([
  "client_hello",
  "ping",
  "client_turn_receipt",
  "session_resume",
  "activity_subscribe",
  "activity_unsubscribe",
  "inbox_subscribe",
  "inbox_unsubscribe",
  "safety_read",
  "safety_subscribe",
  "safety_unsubscribe",
  "dialogue_read",
  "approval_resend",
  "ask_answer_status",
  "handoff_status",
  "handoff_prepare_cancel",
  "retry_status",
  "cancel",
  "conversation_stop",
]);
const VOICE = /^conversation_/u;

/** The refusal of a client frame, or undefined when its handler may run. */
export function refuseFrame(
  local: LocalMode,
  type: ClientMessage["type"],
): CapabilityUnavailableError | undefined {
  if (DATA_FRAMES.has(type)) return undefined;
  const capability = VOICE.test(type) ? "voice_tasks" : "agent_turns";
  return (
    local.codeRefusal(capability) ??
    // The summary is written by an autonomous run, which only a restricted worker may do.
    (type === "handoff_prepare"
      ? new CapabilityUnavailableError(capability, "mode_unsupported")
      : undefined)
  );
}
