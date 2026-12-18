import type { AskUserRankSpec } from "../../protocol.js";
import {
  ASK_USER_RANK_INPUT_SCHEMA,
  type AskUserRankInput,
  type AskUserRankPayload,
} from "../../tool-contracts/index.js";
import {
  ASK_DEFERRED_PAYLOAD,
  type AskDeferredPayload,
} from "../../tool-contracts/ask-deferral.js";
import type { AskOptions, AskUserRankResult, BackendBridge } from "../backend.js";

/** Checks that JSON Schema cannot express without expanding the prompt. */
function askUserRankSpec(input: AskUserRankInput): AskUserRankSpec {
  const spec = ASK_USER_RANK_INPUT_SCHEMA.parse(input);
  if (new Set(spec.items.map((item) => item.id)).size !== spec.items.length) {
    throw new Error("ask_user_rank: item ids must be unique.");
  }
  if (spec.cutoff !== undefined && spec.cutoff > spec.items.length) {
    throw new Error("ask_user_rank: cutoff cannot exceed the item count.");
  }
  return spec;
}

/** Never forward a client-invented id or trust its claim of agreement. */
export function askUserRankPayload(
  spec: AskUserRankSpec,
  result: AskUserRankResult,
): AskUserRankPayload {
  const ids = spec.items.map((item) => item.id);
  const allowed = new Set(ids);
  if (
    result.order.length !== ids.length ||
    new Set(result.order).size !== ids.length ||
    result.order.some((id) => !allowed.has(id))
  ) {
    throw new Error(
      "ask_user_rank: order must be a complete permutation of the requested item ids.",
    );
  }
  return {
    order: [...result.order],
    unchanged: ids.every((id, index) => id === result.order[index]),
  };
}

/**
 * Run `ask_user_rank` through the host bridge and check the returned order.
 *
 * @experimental Backend toolkit (#1399); may change before 1.0.
 */
/** Without a deferrable ask the host never defers it (#5691): the answer's payload. */
export async function handleAskUserRank(
  input: AskUserRankInput,
  bridge: BackendBridge,
  requestId?: string,
): Promise<AskUserRankPayload>;
export async function handleAskUserRank(
  input: AskUserRankInput,
  bridge: BackendBridge,
  requestId: string | undefined,
  options: AskOptions | undefined,
): Promise<AskUserRankPayload | AskDeferredPayload>;
export async function handleAskUserRank(
  input: AskUserRankInput,
  bridge: BackendBridge,
  requestId: string = crypto.randomUUID(),
  options?: AskOptions,
): Promise<AskUserRankPayload | AskDeferredPayload> {
  if (!bridge.askUserRank)
    throw new Error("The host does not support ask_user_rank in this session.");
  const spec = askUserRankSpec(input);
  const response = await bridge.askUserRank(requestId, spec, options);
  if ("deferred" in response) return ASK_DEFERRED_PAYLOAD;
  return askUserRankPayload(spec, response);
}
