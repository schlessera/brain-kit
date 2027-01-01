/**
 * Pairs the tool results of a recorded chat with its calls, in recorded order.
 *
 * A call ID can come back in a later turn. A result then belongs to the latest
 * turn that made the call, never to the saved reply of an earlier one (#6960).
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
  call(id: unknown, call: Call): void;
  /** Writes `result` to the call it belongs to. One that belongs to none is left out. */
  result(id: unknown, result: ToolResult): void;
}

export function pairToolResults<Call extends Partial<ToolResult>>(): ToolResultPairing<Call> {
  let turn = 0;
  /** The calls of each ID in the latest turn that made one. The first `answered` have a result. */
  const latest = new Map<unknown, { turn: number; calls: Call[]; answered: number }>();
  return {
    prompt: () => void turn++,
    call(id, call) {
      const made = latest.get(id);
      if (made?.turn === turn) made.calls.push(call);
      else latest.set(id, { turn, calls: [call], answered: 0 });
    },
    result(id, { output, isError }) {
      const made = latest.get(id);
      if (!made) return;
      // A prompt can be recorded while a call still runs, so an open call
      // takes its result below one. An answered call changes in its turn only.
      const open = made.calls[made.answered];
      if (open) made.answered++;
      const call = open ?? (made.turn === turn ? made.calls.at(-1) : undefined);
      if (call) Object.assign(call, { output, isError });
    },
  };
}
