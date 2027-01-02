/**
 * Pairs the tool results of a recorded chat with its calls, in recorded order.
 *
 * A call ID can come back in a later turn, or in a later step of one turn. A
 * result then belongs to the latest step that made the call, never to an
 * earlier one that has no result (#6960).
 *
 * Shared by the backends' history readers through
 * `@schlessera/brain-common/internal/tool-result-pairing`, with no
 * compatibility promise.
 */
export interface ToolResult {
  output: string;
  isError: boolean;
}

export interface ToolResultPairing<Call extends Partial<ToolResult>> {
  /** A prompt starts the next turn. */
  prompt(): void;
  /** `step` is the same value for all calls of one model response. */
  call(id: unknown, call: Call, step: unknown): void;
  /**
   * Writes `result` to the call it belongs to. One that belongs to none is left
   * out. `undefined` is a recorded result that cannot be read: it takes the
   * place of the next open call's result, and no call is written.
   */
  result(id: unknown, result: ToolResult | undefined): void;
}

export function pairToolResults<Call extends Partial<ToolResult>>(): ToolResultPairing<Call> {
  let turn = 0;
  /** The calls of each ID in the latest step that made one. The first `answered` had theirs recorded. */
  const latest = new Map<
    unknown,
    { turn: number; step: unknown; calls: Call[]; answered: number }
  >();
  return {
    prompt: () => void turn++,
    call(id, call, step) {
      const made = latest.get(id);
      if (made?.turn === turn && made.step === step) made.calls.push(call);
      else latest.set(id, { turn, step, calls: [call], answered: 0 });
    },
    result(id, result) {
      const made = latest.get(id);
      if (!made) return;
      // A prompt can be recorded while a call still runs, so an open call
      // takes its result below one. An answered call changes in its turn only.
      const open = made.calls[made.answered];
      if (open) made.answered++;
      if (!result) return;
      const call = open ?? (made.turn === turn ? made.calls.at(-1) : undefined);
      if (call) Object.assign(call, { output: result.output, isError: result.isError });
    },
  };
}
