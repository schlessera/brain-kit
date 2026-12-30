/** Adapters between native provider items and the shared executor. */
import type Anthropic from "@anthropic-ai/sdk";
import type {
  ResponseComputerToolCall,
  ResponseInputItem,
} from "openai/resources/responses/responses";
import {
  ActionError,
  type Action,
  type Executor,
  Interrupted,
  type Output,
  type Point,
  type Step,
} from "./executor.js";

/** One scroll-wheel click, matching the vendor's own sample drivers. */
const WHEEL_CLICK = 100;
export const HALTED = "Not executed: an earlier computer action in this turn failed.";
export const NOT_APPROVED = "Not executed: the user has not approved this action.";
export const TAKEN_OVER = "Stopped: the user took control. The effect of this action is unknown.";

const chord = (text: string | undefined) =>
  text ? text.split("+").map((part) => part.trim() || "+") : [];
const pair = (value: unknown): Point | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length !== 2 || !value.every(Number.isFinite))
    throw new ActionError("A coordinate must be [x, y]");
  return { x: value[0], y: value[1] };
};
const need = <T>(value: T | undefined, name: string): T => {
  if (value === undefined) throw new ActionError(`${name} is required`);
  return value;
};

export const CLAUDE_MEMBERS = [
  "screenshot",
  "zoom",
  "left_click",
  "right_click",
  "middle_click",
  "double_click",
  "triple_click",
  "left_click_drag",
  "mouse_move",
  "left_mouse_down",
  "left_mouse_up",
  "cursor_position",
  "scroll",
  "type",
  "key",
  "hold_key",
  "wait",
] as const;

export function fromClaude(name: string, raw: unknown): Action {
  const input = raw as {
    coordinate?: unknown;
    start_coordinate?: unknown;
    region?: number[];
    text?: string;
    repeat?: number;
    duration?: number;
    scroll_direction?: string;
    scroll_amount?: number;
  };
  const at = pair(input.coordinate);
  const click = (button: "left" | "right" | "middle", count: number): Action => ({
    kind: "click",
    at,
    button,
    count,
    hold: chord(input.text),
  });
  switch (name) {
    case "screenshot":
      return { kind: "screenshot" };
    case "zoom": {
      const [x0, y0, x1, y1] = need(input.region, "region");
      return { kind: "zoom", from: { x: x0!, y: y0! }, to: { x: x1!, y: y1! } };
    }
    case "left_click":
      return click("left", 1);
    case "right_click":
      return click("right", 1);
    case "middle_click":
      return click("middle", 1);
    case "double_click":
      return click("left", 2);
    case "triple_click":
      return click("left", 3);
    case "left_click_drag":
      return {
        kind: "drag",
        path: [need(pair(input.start_coordinate), "start_coordinate"), need(at, "coordinate")],
        hold: chord(input.text),
      };
    case "mouse_move":
      return { kind: "move", at: need(at, "coordinate"), hold: [] };
    case "left_mouse_down":
      return { kind: "press" };
    case "left_mouse_up":
      return { kind: "release" };
    case "cursor_position":
      return { kind: "position" };
    case "scroll": {
      const vector = (
        { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] } as Record<
          string,
          [number, number]
        >
      )[input.scroll_direction ?? ""];
      const [x, y] = need(vector, "scroll_direction");
      const amount = need(input.scroll_amount, "scroll_amount") * WHEEL_CLICK;
      return { kind: "scroll", at, dx: x * amount, dy: y * amount, hold: chord(input.text) };
    }
    case "type":
      return { kind: "type", text: need(input.text, "text") };
    case "key":
      return { kind: "key", keys: chord(need(input.text, "text")), repeat: input.repeat ?? 1 };
    case "hold_key":
      return {
        kind: "hold",
        keys: chord(need(input.text, "text")),
        seconds: need(input.duration, "duration"),
      };
    case "wait":
      return { kind: "wait", seconds: need(input.duration, "duration") };
    default:
      throw new ActionError(`Unsupported computer action ${JSON.stringify(name)}`);
  }
}

export type OpenAIAction = NonNullable<ResponseComputerToolCall["action"]>;
export function fromOpenAI(action: OpenAIAction): Action {
  const hold = "keys" in action && action.type !== "keypress" ? (action.keys ?? []) : [];
  switch (action.type) {
    case "screenshot":
      return { kind: "screenshot" };
    case "click": {
      const button = ({ left: "left", right: "right", wheel: "middle" } as const)[
        action.button as "left" | "right" | "wheel"
      ];
      if (!button) throw new ActionError(`Unsupported mouse button ${action.button}`);
      return { kind: "click", at: action, button, count: 1, hold };
    }
    case "double_click":
      return { kind: "click", at: action, button: "left", count: 2, hold };
    case "drag":
      return { kind: "drag", path: action.path, hold };
    case "move":
      return { kind: "move", at: action, hold };
    case "scroll":
      return { kind: "scroll", at: action, dx: action.scroll_x, dy: action.scroll_y, hold };
    case "keypress":
      return { kind: "key", keys: action.keys, repeat: 1 };
    case "type":
      return { kind: "type", text: action.text };
    // The item carries no duration; the vendor's sample drivers wait 2 s.
    case "wait":
      return { kind: "wait", seconds: 2 };
    default:
      throw new ActionError(
        `Unsupported computer action ${JSON.stringify((action as { type: string }).type)}`,
      );
  }
}

/** Decides, immediately before each action, whether a person must approve it. */
export type Approve = (action: Action) => Promise<boolean>;

/** Answers every block of a Claude batch, in order, stopping at a failure. */
export async function runClaudeTurn(
  blocks: Pick<Anthropic.ToolUseBlock, "id" | "name" | "input">[],
  executor: Executor,
  step: Step,
  approve: Approve = async () => true,
): Promise<Anthropic.ToolResultBlockParam[]> {
  const results: Anthropic.ToolResultBlockParam[] = [];
  let halted = false;
  for (const block of blocks) {
    const base = {
      type: "tool_result" as const,
      tool_use_id: block.id,
      toolset_name: "computer" as const,
    };
    if (halted) {
      results.push({ ...base, is_error: true, content: HALTED });
      continue;
    }
    try {
      const action = fromClaude(block.name, block.input);
      if (!(await approve(action))) throw new ActionError(NOT_APPROVED);
      const output = await executor.run(action, step);
      results.push({
        ...base,
        content: output.image
          ? [
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: output.image },
              },
            ]
          : (output.text ?? "OK"),
      });
    } catch (error) {
      halted = true;
      results.push({ ...base, is_error: true, content: message(error) });
    }
  }
  return results;
}

export type OpenAITurn =
  | { status: "answered"; items: ResponseInputItem[] }
  /** Provider checks a person must review before anything runs. */
  | { status: "safety-checks"; checks: ResponseComputerToolCall.PendingSafetyCheck[] };

export async function runOpenAICall(
  call: ResponseComputerToolCall,
  executor: Executor,
  step: Step,
  approve: Approve = async () => true,
  acknowledged: ResponseComputerToolCall.PendingSafetyCheck[] = [],
): Promise<OpenAITurn> {
  const open = call.pending_safety_checks.filter(
    (check) => !acknowledged.some((known) => known.id === check.id),
  );
  if (open.length) return { status: "safety-checks", checks: open };
  let failure: string | undefined;
  for (const [index, item] of (call.actions ?? (call.action ? [call.action] : [])).entries()) {
    try {
      const action = fromOpenAI(item);
      if (!(await approve(action))) throw new ActionError(NOT_APPROVED);
      // The closing capture below answers a requested screenshot.
      if (action.kind !== "screenshot") await executor.run(action, step);
    } catch (error) {
      failure = `Action ${index + 1} (${item.type}): ${message(error)} Later actions in this call were not executed.`;
      if (error instanceof Interrupted) throw error;
      break;
    }
  }
  const { image } = (await executor.run({ kind: "screenshot" }, step)) as Output;
  const output = {
    type: "computer_call_output" as const,
    call_id: call.call_id,
    output: {
      type: "computer_screenshot" as const,
      image_url: `data:image/png;base64,${image}`,
      detail: "original" as const,
    },
    ...(acknowledged.length ? { acknowledged_safety_checks: acknowledged } : {}),
  };
  // The output item has no error field, so a failure needs its own message.
  return {
    status: "answered",
    items: [
      output,
      ...(failure ? [{ role: "user" as const, content: `Browser result: ${failure}` }] : []),
    ],
  };
}

const message = (error: unknown) =>
  error instanceof Interrupted
    ? TAKEN_OVER
    : error instanceof Error
      ? error.message
      : String(error);
