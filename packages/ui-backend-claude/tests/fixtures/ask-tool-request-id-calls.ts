/**
 * The planned calls and the outcome shape `ask-tool-request-id-probe.ts`
 * reports, shared with `ask-tool-request-id.test.ts`, which must never import
 * the probe itself: importing it would start the CLI outside its isolation.
 */
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";

export interface PlannedCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export const CALLS: PlannedCall[] = [
  {
    id: "toolu_ithaca_ask",
    name: "mcp__brain-ui__ask_user",
    input: {
      questions: [
        {
          question: "Which harbour does the fleet make for first?",
          header: "Harbour",
          multiSelect: false,
          options: [
            { label: "Ithaca", description: "Home, past the straits" },
            { label: "Pylos", description: "Nestor’s court" },
          ],
        },
      ],
    },
  },
  {
    id: "toolu_ithaca_list",
    name: "mcp__brain-ui__ask_user_list",
    input: {
      prompt: "Which stores are aboard?",
      scale: [{ label: "Aboard" }, { label: "Missing" }],
      items: [
        { id: "oars", label: "Spare oars" },
        { id: "wine", label: "Wine from Maron" },
      ],
    },
  },
  {
    id: "toolu_ithaca_rank",
    name: "mcp__brain-ui__ask_user_rank",
    input: {
      prompt: "Rank the landings",
      items: [
        { id: "aeolia", label: "Aeolia" },
        { id: "scheria", label: "Scheria" },
      ],
    },
  },
  {
    id: "toolu_ithaca_form",
    name: "mcp__brain-ui__ask_user_form",
    input: {
      prompt: "Plan the crossing",
      nodes: [
        {
          id: "course",
          kind: "single",
          prompt: "Which course?",
          options: [{ label: "Coast" }, { label: "Open sea" }],
        },
      ],
    },
  },
];

export const AGENT_ID = "toolu_penelope_loom";
export const CHILD_ID = "toolu_penelope_mail";
export const GMAIL = "mcp__brain-ui__brain_google_gmail_search";

export interface AskToolOutcome {
  apiKeySources: string[];
  ask: {
    error?: string;
    resultSubtype?: string;
    toolUses: string[];
    seen: Array<{ tool: string; requestId: string }>;
  };
  gmail: {
    error?: string;
    resultSubtype?: string;
    pending: PlannedCall[];
    steps: ServerMessage[];
    seen: Array<{ call: unknown; sourceToolUseId: string | undefined }>;
  };
}

