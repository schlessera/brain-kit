import React from "react";
import { CodeBlock } from "@schlessera/brain-ui-kit";
import { CopyButton } from "./copy-button.js";
import { ContentRendererView } from "../content-renderer.js";
import { useHighlightedCode } from "./use-markdown-highlight.js";

const LANG_RE = /(?:^|\s)language-([^\s]+)/;

/** Concatenate all text descendants of a React node tree. */
function extractText(node: React.ReactNode): string {
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) {
    let out = "";
    for (let i = 0; i < node.length; i++) out += extractText(node[i]);
    return out;
  }
  if (React.isValidElement(node)) {
    return extractText((node.props as { children?: React.ReactNode }).children);
  }
  return "";
}

function inspectCodeChild(children: React.ReactNode): {
  language?: string;
  source: string;
  alreadyHighlighted: boolean;
  codeElement: React.ReactElement<{ className?: string; children?: React.ReactNode }> | null;
} {
  if (React.isValidElement(children)) {
    const code = children.props as { className?: string; children?: React.ReactNode };
    const language = code.className?.match(LANG_RE)?.[1];
    const alreadyHighlighted = Boolean(code.className?.includes("hljs"));
    return {
      language,
      source: extractText(code.children).replace(/\n$/, ""),
      alreadyHighlighted,
      codeElement: children as React.ReactElement<{
        className?: string;
        children?: React.ReactNode;
      }>,
    };
  }
  let language: string | undefined;
  let alreadyHighlighted = false;
  let codeChildren: React.ReactNode = children;
  for (const child of React.Children.toArray(children)) {
    if (!React.isValidElement(child)) continue;
    const code = child.props as { className?: string; children?: React.ReactNode };
    const match = code.className?.match(LANG_RE);
    if (match) {
      language = match[1];
      alreadyHighlighted = Boolean(code.className?.includes("hljs"));
      codeChildren = code.children;
      break;
    }
  }
  return {
    language,
    source: extractText(codeChildren).replace(/\n$/, ""),
    alreadyHighlighted,
    codeElement: null,
  };
}

function renderMarkdownPre(children: React.ReactNode, highlight: boolean) {
  const { language, source, alreadyHighlighted, codeElement } = inspectCodeChild(children);
  const fallback = (
    <CodePre
      source={source}
      language={language}
      alreadyHighlighted={alreadyHighlighted}
      highlight={highlight}
      codeElement={codeElement}
    >
      {children}
    </CodePre>
  );
  if (language) {
    return <ContentRendererView language={language} source={source} fallback={fallback} />;
  }
  return fallback;
}

export function MarkdownPre({ children }: React.ComponentPropsWithoutRef<"pre">) {
  return renderMarkdownPre(children, true);
}

/** `MarkdownPre` without syntax highlighting so entity-tag text passes stay intact. */
export function MarkdownPrePlain({ children }: React.ComponentPropsWithoutRef<"pre">) {
  return renderMarkdownPre(children, false);
}

function CodePre({
  children,
  source,
  language,
  alreadyHighlighted,
  highlight,
  codeElement,
}: {
  children?: React.ReactNode;
  source: string;
  language?: string;
  alreadyHighlighted: boolean;
  highlight: boolean;
  codeElement: React.ReactElement<{ className?: string; children?: React.ReactNode }> | null;
}) {
  const highlighted = useHighlightedCode(
    language,
    source,
    highlight && !alreadyHighlighted && codeElement !== null,
  );
  const renderedChildren =
    highlighted && codeElement
      ? React.cloneElement(codeElement, { className: highlighted.className }, highlighted.nodes)
      : children;
  return (
    <div data-chat-code className="my-3">
      <CodeBlock
        code={source}
        lang={language}
        fontSize={13}
        action={
          <span className="print:hidden -mr-1 flex shrink-0">
            <CopyButton getText={() => source} size="md" tone="mute" />
          </span>
        }
      >
        {renderedChildren}
      </CodeBlock>
    </div>
  );
}

export function MarkdownTable({ children, ...props }: React.ComponentPropsWithoutRef<"table">) {
  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <table {...props}>{children}</table>
    </div>
  );
}
