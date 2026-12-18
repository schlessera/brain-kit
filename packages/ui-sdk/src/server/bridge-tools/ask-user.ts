import type { AskUserQuestion } from "../../protocol.js";
import type { AskUserInput, AskUserPayload } from "../../tool-contracts/index.js";
import {
  ASK_DEFERRED_PAYLOAD,
  type AskDeferredPayload,
} from "../../tool-contracts/ask-deferral.js";
import type { AskOptions, BackendBridge } from "../backend.js";

/**
 * Run `ask_user` through the host bridge and shape its payload: the answers,
 * or the fixed deferred result once a deferrable ask's grace window passed
 * (#5691).
 *
 * @experimental Backend toolkit (#1399); may change before 1.0.
 */
/** Without a deferrable ask the host never defers it (#5691): the answer's payload. */
export async function handleAskUser(
  input: AskUserInput,
  bridge: BackendBridge,
  requestId?: string,
): Promise<AskUserPayload>;
export async function handleAskUser(
  input: AskUserInput,
  bridge: BackendBridge,
  requestId: string | undefined,
  options: AskOptions | undefined,
): Promise<AskUserPayload | AskDeferredPayload>;
export async function handleAskUser(
  input: AskUserInput,
  bridge: BackendBridge,
  requestId: string = crypto.randomUUID(),
  options?: AskOptions,
): Promise<AskUserPayload | AskDeferredPayload> {
  if (!bridge.askUser) {
    throw new Error("The host does not support ask_user in this session.");
  }
  const questions = input.questions as AskUserQuestion[];
  const response = await bridge.askUser(requestId, questions, options);
  if ("deferred" in response) return ASK_DEFERRED_PAYLOAD;
  return {
    questions,
    answers: response.answers,
    ...(response.annotations ? { annotations: response.annotations } : {}),
  };
}
