import { createContext } from "react";

/** File and standalone renderers have no streaming message around them. */
export const MarkdownStreaming = createContext(false);
