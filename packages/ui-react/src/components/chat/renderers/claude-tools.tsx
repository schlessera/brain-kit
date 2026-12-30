// Claude backend tool-renderer pack: one registered entry per tool, each
// composed from the shared views, which read only the public `ToolCallView`.

import type { ReactNode } from "react";
import type {
  RendererPack,
  ToolCallView,
  ToolRenderer,
  ToolSemantics,
} from "@schlessera/brain-ui-sdk/client";
import {
  Bot,
  Braces,
  Eye,
  FileEdit,
  FilePlus,
  FileSearch,
  FolderSearch,
  Globe,
  NotebookPen,
  Search,
  Terminal,
  Wand2,
} from "../../icons.js";
import { SearchResultsOutput } from "../tool-cards/search-results.js";
import {
  BashCommandView,
  ClampedPre,
  countLines,
  EditDiffView,
  FileRowsView,
  getOutputMeta,
  KeyValueView,
  PreparingInput,
  ProseOutput,
  ReadInputView,
  ReadOutputStub,
  WebSearchResultsView,
  WriteFileView,
} from "../tool-views.js";

const text = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
const number = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The last segment of a path field, or null without one. */
function fileName(v: unknown): string | null {
  return text(v)?.replace(/^.*\//, "") ?? null;
}

type View = (props: { tool: ToolCallView }) => ReactNode;

/**
 * An input view for a settled input. While the JSON still streams in, a
 * partial dump is noise; an input `shape` does not recognize is drawn field by
 * field.
 */
function inputView(shape?: (input: Record<string, unknown>) => boolean, View?: View): View {
  return function ClaudeToolInput({ tool }) {
    if (tool.status === "streaming") return <PreparingInput />;
    if (View && shape?.(tool.input ?? {})) return <View tool={tool} />;
    return <KeyValueView tool={tool} />;
  };
}

/** An output view for a successful result; an error is always its own text. */
function outputView(View: (props: { tool: ToolCallView; output: string }) => ReactNode): View {
  return function ClaudeToolOutput({ tool }) {
    if (!tool.output) return null;
    if (tool.isError) return <ClampedPre text={tool.output} isError />;
    return <View tool={tool} output={tool.output} />;
  };
}

const plain = {
  meta: (tool: ToolCallView) => getOutputMeta(tool),
  Input: inputView(),
  Output: outputView(({ output }) => <ClampedPre text={output} />),
};
const prose = outputView(({ output }) => <ProseOutput output={output} />);

/** Claude's file-writing tools all name their target in the input. */
function writesTo(field: "file_path" | "notebook_path"): Partial<ToolRenderer> {
  const path = (tool: ToolCallView) => text(tool.input?.[field]);
  return {
    summary: (tool) => fileName(tool.input?.[field]),
    touchedFile: path,
    semantics: { writePath: path },
  };
}

/** Backend-neutral meaning of Claude's shell tool, for risk advisories. */
const bashSemantics: ToolSemantics = {
  command: (tool) => text(tool.input?.command),
  unsandboxed: (tool) => Boolean(tool.input?.dangerouslyDisableSandbox),
};

function readSummary({ input }: ToolCallView): string | null {
  const name = fileName(input?.file_path);
  const offset = number(input?.offset);
  const limit = number(input?.limit);
  return name !== null && offset !== null && limit !== null
    ? `${name} · ${offset}–${offset + limit}`
    : name;
}

function urlSummary({ input }: ToolCallView): string | null {
  const url = text(input?.url);
  if (!url) return null;
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return url;
  }
}

const CLAUDE_RENDERERS: (ToolRenderer & { match: string })[] = [
  {
    ...plain,
    match: "Bash",
    icon: Terminal,
    // The human-phrased description reads better than a truncated command
    summary: (tool) =>
      text(tool.input?.description) ?? text(tool.input?.command)?.slice(0, 80) ?? null,
    semantics: bashSemantics,
    Input: inputView((i) => text(i.command) !== null, BashCommandView),
  },
  {
    ...plain,
    ...writesTo("file_path"),
    match: "Edit",
    icon: FileEdit,
    Input: inputView(
      (i) => text(i.old_string) !== null && text(i.new_string) !== null,
      EditDiffView,
    ),
  },
  {
    ...plain,
    ...writesTo("file_path"),
    match: "Write",
    icon: FilePlus,
    Input: inputView((i) => text(i.content) !== null, WriteFileView),
  },
  { ...plain, ...writesTo("notebook_path"), match: "NotebookEdit", icon: NotebookPen },
  {
    ...plain,
    match: "Read",
    icon: Eye,
    summary: readSummary,
    meta: (tool) => getOutputMeta(tool, (output) => `${countLines(output.trimEnd())} lines`),
    Input: inputView((i) => text(i.file_path) !== null, ReadInputView),
    Output: outputView(({ output }) => <ReadOutputStub output={output} />),
  },
  {
    ...plain,
    match: "Grep",
    icon: FileSearch,
    summary: (tool) => text(tool.input?.pattern),
    meta: (tool) =>
      getOutputMeta(tool, (output) =>
        /no matches/i.test(output) ? "no matches" : `${countLines(output.trimEnd())} matches`,
      ),
    Output: outputView(({ tool, output }) => (
      <FileRowsView output={output} pattern={text(tool.input?.pattern)} />
    )),
  },
  {
    ...plain,
    match: "Glob",
    icon: FolderSearch,
    summary: (tool) => text(tool.input?.pattern),
    meta: (tool) =>
      getOutputMeta(tool, (output) => {
        if (/no files/i.test(output)) return "no files";
        const files = countLines(output.trimEnd());
        return `${files} file${files === 1 ? "" : "s"}`;
      }),
    Output: outputView(({ output }) => <FileRowsView output={output} />),
  },
  {
    ...plain,
    match: "WebSearch",
    icon: Search,
    summary: (tool) => text(tool.input?.query),
    Output: outputView(({ output }) => <WebSearchResultsView output={output} />),
  },
  { ...plain, match: "WebFetch", icon: Globe, summary: urlSummary, Output: prose },
  {
    ...plain,
    match: "Agent",
    icon: Bot,
    summary: (tool) => text(tool.input?.description),
    subagentRows: true,
    Output: prose,
  },
  {
    ...plain,
    match: "Skill",
    icon: Wand2,
    summary: (tool) =>
      [text(tool.input?.skill), text(tool.input?.args)].filter(Boolean).join(" ") || null,
  },
  {
    ...plain,
    match: "LSP",
    icon: Braces,
    summary: ({ input }) =>
      [
        text(input?.operation) ?? text(input?.method) ?? text(input?.action),
        fileName(input?.file_path),
      ]
        .filter(Boolean)
        .join(" · ") || null,
  },
  // `mcp__brain-ui__get_current_location` is deliberately NOT here: it is one
  // of the chat UI's own contract-bound tools (`brain-ui-tools.tsx`), and a
  // backend-scoped entry would beat that global renderer.
];

/** The summary this pack gives a call, for a card that has no backend to resolve it under. */
export function claudeToolSummary(tool: ToolCallView): string | null {
  return CLAUDE_RENDERERS.find(({ match }) => match === tool.name)?.summary?.(tool) ?? null;
}

export const claudeToolPack: RendererPack = {
  backend: "claude",
  renderers: [
    ...CLAUDE_RENDERERS,
    {
      match: "mcp__brain__brain_search",
      icon: FileSearch,
      summary: (tool) => text(tool.input?.query),
      Input: inputView(),
      Output: SearchResultsOutput,
    },
  ],
};
