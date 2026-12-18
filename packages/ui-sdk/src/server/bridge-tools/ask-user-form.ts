import {
  askUserFormSpec,
  askUserFormPayload,
  type AskUserFormInput,
  type AskUserFormPayload,
} from "../../tool-contracts/form.js";
import {
  ASK_DEFERRED_PAYLOAD,
  type AskDeferredPayload,
} from "../../tool-contracts/ask-deferral.js";
import type { AskOptions, BackendBridge } from "../backend.js";

/**
 * Run `ask_user_form` through the host bridge within the host's form limits.
 *
 * @experimental Backend toolkit (#1399); may change before 1.0.
 */
/** Without a deferrable ask the host never defers it (#5691): the answer's payload. */
export async function handleAskUserForm(
  input: AskUserFormInput,
  bridge: BackendBridge,
  requestId?: string,
): Promise<AskUserFormPayload>;
export async function handleAskUserForm(
  input: AskUserFormInput,
  bridge: BackendBridge,
  requestId: string | undefined,
  options: AskOptions | undefined,
): Promise<AskUserFormPayload | AskDeferredPayload>;
export async function handleAskUserForm(
  input: AskUserFormInput,
  bridge: BackendBridge,
  requestId: string = crypto.randomUUID(),
  options?: AskOptions,
): Promise<AskUserFormPayload | AskDeferredPayload> {
  if (!bridge.askUserForm)
    throw new Error("The host does not support ask_user_form in this session.");
  const spec = askUserFormSpec(input, bridge.askUserFormLimits);
  const response = await bridge.askUserForm(requestId, spec, options);
  if ("deferred" in response) return ASK_DEFERRED_PAYLOAD;
  return askUserFormPayload(spec, response);
}
