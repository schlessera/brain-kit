import {
  defaultContentRendererRegistry,
  type ContentRenderer,
} from "@schlessera/brain-ui-sdk/client";
import { registerBuiltinContentRenderers } from "../content-renderers/index.js";

/** The part of a server renderer declaration a file lookup reads. */
export type FileRendererDeclarations = readonly { extensions?: readonly string[] }[];

/**
 * The bundled renderer that claims a file, with the claimed suffix as the file
 * name spells it. Longest exact suffix wins, so .diagram.yaml precedes .yaml.
 */
export function fileRendererFor(
  path: string,
): { renderer: ContentRenderer; extension: string } | null {
  registerBuiltinContentRenderers();
  const name = path.split("/").pop() ?? path;
  for (let index = name.indexOf("."); index >= 0; index = name.indexOf(".", index + 1)) {
    const suffix = name.slice(index);
    const renderer =
      defaultContentRendererRegistry.forExtension(suffix) ??
      defaultContentRendererRegistry.forExtension(suffix.toLowerCase());
    if (renderer) return { renderer, extension: suffix };
  }
  return null;
}

/** Longest exact suffix wins, so .diagram.yaml precedes .yaml. */
export function rendererForPath(path: string): ContentRenderer | null {
  return fileRendererFor(path)?.renderer ?? null;
}

/**
 * Whether a file's extension belongs to a content renderer: one bundled in the
 * registry (built-in Mermaid or a module pack), or one the server declares.
 * The file store's default view and the viewer's preview tab both ask this.
 */
export function fileHasRenderer(path: string, declarations: FileRendererDeclarations): boolean {
  if (rendererForPath(path)) return true;
  const lower = path.toLowerCase();
  return declarations.some((entry) =>
    entry.extensions?.some((extension) => lower.endsWith(extension.toLowerCase())),
  );
}
