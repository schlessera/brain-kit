import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";

export type Kind = "ask_user" | "ask_user_list" | "ask_user_rank" | "ask_user_form";
export const KINDS: Kind[] = ["ask_user", "ask_user_list", "ask_user_rank", "ask_user_form"];

export const TOOL: Record<Kind, string> = {
  ask_user: "mcp__brain-ui__ask_user",
  ask_user_list: "mcp__brain-ui__ask_user_list",
  ask_user_rank: "mcp__brain-ui__ask_user_rank",
  ask_user_form: "mcp__brain-ui__ask_user_form",
};

export const INPUT: Record<Kind, Record<string, unknown>> = {
  ask_user: {
    questions: [
      {
        question: "Which harbour first?",
        header: "Harbour",
        multiSelect: false,
        options: [
          { label: "Ithaca Ἰθάκη", description: "Home" },
          { label: "Pylos", description: "Nestor" },
        ],
      },
    ],
  },
  ask_user_list: {
    prompt: "Which stores are aboard?",
    scale: [{ label: "Aboard" }, { label: "Missing" }],
    items: [
      { id: "oars", label: "Spare oars" },
      { id: "wine", label: "Wine from Maron \u{1F377}" },
    ],
    allowSkip: true,
    notes: false,
  },
  ask_user_rank: {
    prompt: "Rank the landings",
    items: [
      { id: "aeolia", label: "Aeolia" },
      { id: "scheria", label: "Scheria — Σχερίη" },
    ],
  },
  ask_user_form: {
    prompt: "Plan the crossing",
    nodes: [
      {
        id: "course",
        kind: "single",
        prompt: "Which course? →",
        options: [{ label: "Coast" }, { label: "Open sea" }],
      },
    ],
  },
};

export function requestFrame(
  kind: Kind,
  requestId: string,
  turnId: string,
  sessionId = "s1",
): ServerMessage {
  const scope = { requestId, turnId, sessionId };
  switch (kind) {
    case "ask_user":
      return {
        type: "ask_user_request",
        ...scope,
        questions: INPUT.ask_user.questions,
      } as ServerMessage;
    case "ask_user_list":
      return { type: "ask_user_list_request", ...scope, ...INPUT.ask_user_list } as ServerMessage;
    case "ask_user_rank":
      return { type: "ask_user_rank_request", ...scope, ...INPUT.ask_user_rank } as ServerMessage;
    case "ask_user_form":
      return { type: "ask_user_form_request", ...scope, ...INPUT.ask_user_form } as ServerMessage;
  }
}
