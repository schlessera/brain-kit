import type { BrainUiRoot } from "../../root.js";
import type { FileState } from "../../stores/file-state.js";
import { useLayoutEffect, useRef, useState } from "react";
import { focusFileEntryHeading } from "../../lib/file-entry-focus.js";
import { htmlPreviewUrl, useFileStore } from "../../stores/file-store.js";
import {
  useContentRendererDeclarations,
  ContentRendererSurface,
  ContentRendererView,
} from "../content-renderer.js";
import { fileHasRenderer, fileRendererFor } from "../../lib/file-renderers.js";
import { FileViewerMarkdown } from "./file-viewer-markdown.js";
import { FileViewerHtml } from "./file-viewer-html.js";
import { SvgSource } from "./svg-source.js";
import { FileViewerRaw } from "./file-viewer-raw.js";
import { FileDownload, FileViewerBinary } from "./file-viewer-binary.js";
import type { ShareMenuOption } from "../share/share-menu.js";
import { FileShareMenu, PublicLinksScope } from "./public-links.js";
import { useBrainUiRoot } from "../../root-context.js";
import {
  fetchAsFile,
  renderToFile,
  shareFile,
  supportsFileShare,
  type PrepareControl,
} from "../../lib/share.js";
import { splitFrontmatter } from "../../lib/frontmatter.js";
import { stripMarkdown } from "../../lib/strip-markdown.js";
import { preRenderBrowserFences } from "../../lib/content-renderer-share.js";
import { buildRendererFileShareOptions } from "./renderer-file-share.js";
import { buildImageShareOptions } from "../images/image-share.js";
import {
  FILE_PREVIEW_LIMIT_BYTES,
  type FileContentResponse,
  type RenderRequest,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  ViewerEmpty,
  ViewerFailure,
  ViewerExpired,
  ViewerLoading,
  ViewerToolbar,
} from "./file-viewer-frame.js";
import { UntrustedMarksScope, useUntrustedToolbar } from "./untrusted-marks.js";
import { KEEP_IN_BRAIN_SHARE_OPTION, ScratchFileNotice } from "@schlessera/brain-ui-kit";
import { KeepInBrainDialog } from "./keep-in-brain.js";
import { scratchPath } from "../../stores/file-state.js";

/**
 * The container (S7): reads the file store, builds the share options (they
 * need the root) and picks the body renderer; the frame around it is
 * `file-viewer-frame.tsx`, rendered from props.
 */
export function FileViewer() {
  return (
    <PublicLinksScope>
      <UntrustedMarksScope>
        <FileViewerContent />
      </UntrustedMarksScope>
    </PublicLinksScope>
  );
}

function FileViewerContent() {
  const root = useBrainUiRoot();
  const declarations = useContentRendererDeclarations();
  const viewer = useRef<HTMLDivElement>(null);
  const currentPath = useFileStore((s) => s.currentPath);
  const content = useFileStore((s) => s.currentContent);
  const loading = useFileStore((s) => s.contentLoading);
  const error = useFileStore((s) => s.contentError);
  const failure = useFileStore((s) => s.contentFailure);
  const retry = useFileStore((s) => s.retryFile);
  const expired = useFileStore((s) => s.contentExpired);
  const viewMode = useFileStore((s) => s.viewMode);
  const setViewMode = useFileStore((s) => s.setViewMode);
  const setTreeExpanded = useFileStore((s) => s.setTreeExpanded);
  useLayoutEffect(() => {
    focusFileEntryHeading(
      root,
      viewer.current?.querySelector<HTMLElement>("[data-file-title]") ?? null,
    );
  });

  if (!currentPath) return <ViewerEmpty />;

  const fileName = currentPath.split("/").pop() ?? currentPath;
  const tooLarge =
    content !== null &&
    content.size > FILE_PREVIEW_LIMIT_BYTES &&
    !content.mime?.startsWith("audio/") &&
    !content.mime?.startsWith("video/");
  const previewAvailable =
    !tooLarge &&
    (content?.kind === "markdown" ||
      content?.kind === "html" ||
      (content?.kind === "binary" && content.mime === "image/svg+xml") ||
      (content?.kind === "text" && fileHasRenderer(content.path, declarations)));

  return (
    <div ref={viewer} className="flex h-full min-w-0 flex-col">
      <Toolbar
        fileName={fileName}
        fullPath={currentPath}
        size={content?.size}
        viewMode={viewMode}
        setViewMode={setViewMode}
        previewAvailable={previewAvailable}
        tooLarge={tooLarge}
        content={content ?? null}
        // The mark applies to a file this view loaded: none on a failure, a forbidden or a missing file.
        markLoaded={!loading && !error && !expired && content?.path === currentPath}
        focusTitle={() =>
          viewer.current
            ?.querySelector<HTMLElement>("[data-file-title]")
            ?.focus({ preventScroll: true })
        }
        onRevealInTree={() => setTreeExpanded(true)}
      />

      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        File status:{" "}
        {loading
          ? "Loading file"
          : expired
            ? "This file has expired"
            : (error ?? (content ? "File loaded" : ""))}
      </span>
      <div className="min-h-0 flex-1 overflow-auto">
        {loading && <ViewerLoading />}
        {error && (
          <ViewerFailure
            failure={failure ?? { kind: "unknown" }}
            onRetry={() => {
              viewer.current
                ?.querySelector<HTMLElement>("[data-file-title]")
                ?.focus({ preventScroll: true });
              void retry();
            }}
          />
        )}
        {expired && <ViewerExpired />}
        {!loading &&
          !error &&
          !expired &&
          content &&
          (tooLarge ? (
            <FileDownload
              content={content}
              rawUrl={rawFileUrl(root, content.path)}
              filename={fileName}
              tooLarge
            />
          ) : (
            <ViewerBody content={content} viewMode={viewMode} />
          ))}
      </div>
    </div>
  );
}

function ViewerBody({
  content,
  viewMode,
}: {
  content: NonNullable<FileState["currentContent"]>;
  viewMode: "preview" | "raw";
}) {
  const root = useBrainUiRoot();
  const declarations = useContentRendererDeclarations();
  if (content.kind === "binary") {
    if (viewMode === "raw" && content.mime === "image/svg+xml")
      return <SvgSource key={`${content.path}@${content.mtime}`} content={content} />;
    return (
      <FileViewerBinary
        content={content}
        onCheckFailure={() => root.stores.file.getState().checkPreview(content)}
      />
    );
  }
  if (viewMode === "preview" && fileHasRenderer(content.path, declarations)) {
    return (
      <ContentRendererSurface.Provider value={{ mode: "file", path: content.path }}>
        <ContentRendererView
          path={content.path}
          source={content.content ?? ""}
          fallback={<FileViewerRaw content={content.content ?? ""} fileName={content.path} />}
        />
      </ContentRendererSurface.Provider>
    );
  }
  if (viewMode === "raw" || (content.kind !== "markdown" && content.kind !== "html")) {
    return <FileViewerRaw content={content.content ?? ""} fileName={content.path} />;
  }
  if (content.kind === "markdown") {
    return (
      <ContentRendererSurface.Provider value={{ mode: "file", path: content.path }}>
        <FileViewerMarkdown content={content.content ?? ""} />
      </ContentRendererSurface.Provider>
    );
  }
  return (
    <FileViewerHtml
      key={fileVersion(content)}
      src={htmlPreviewUrl(root.apiBase(), content)}
      onCheck={() => {
        void root.stores.file.getState().checkPreview(content, true);
      }}
    />
  );
}

function fileVersion(content: FileContentResponse): string {
  return `${content.path}@${content.mtime}:${content.htmlSha256 ?? ""}`;
}

function Toolbar({
  fileName,
  fullPath,
  size,
  viewMode,
  setViewMode,
  previewAvailable,
  tooLarge,
  content,
  markLoaded,
  focusTitle,
  onRevealInTree,
}: {
  fileName: string;
  fullPath: string;
  size?: number;
  viewMode: "preview" | "raw";
  setViewMode: (m: "preview" | "raw") => void;
  previewAvailable: boolean;
  tooLarge: boolean;
  content: FileContentResponse | null;
  markLoaded: boolean;
  focusTitle: () => void;
  onRevealInTree: () => void;
}) {
  const root = useBrainUiRoot();
  const [copied, setCopied] = useState(false);
  // The scratch file the keep dialog was opened on: another file closes it.
  const [keepingFor, setKeepingFor] = useState<string | null>(null);
  const untrusted = useUntrustedToolbar(fullPath, markLoaded, fileName, focusTitle);
  // Keep in brain (#5704): only a scratch file this view loaded, from the header and the Share menu.
  const keepSource = markLoaded ? scratchPath(fullPath) : null;
  const shareOptions: ShareMenuOption[] = [
    ...(content ? buildFileShareOptions(root, content, fileName, tooLarge) : []),
    ...(keepSource
      ? [
          {
            id: "keep-in-brain",
            ...KEEP_IN_BRAIN_SHARE_OPTION,
            run: async () => {
              setKeepingFor(keepSource);
              return false;
            },
          },
        ]
      : []),
  ];
  return (
    <ViewerToolbar
      fileName={fileName}
      fullPath={fullPath}
      size={size}
      mode={viewMode}
      previewAvailable={previewAvailable}
      copied={copied}
      share={
        content && shareOptions.length > 0 ? (
          // Keyed by the file: a prepared share is dropped when the viewer shows another one.
          <FileShareMenu
            key={fileVersion(content)}
            file={markLoaded && !tooLarge ? content : null}
            options={shareOptions}
          />
        ) : null
      }
      openInTab={
        markLoaded && !tooLarge && content?.kind === "html"
          ? htmlPreviewUrl(root.apiBase(), content)
          : undefined
      }
      untrusted={untrusted.control}
      untrustedCue={untrusted.cue}
      scratchNotice={
        keepSource ? (
          <>
            <ScratchFileNotice onKeep={() => setKeepingFor(keepSource)} />
            {keepingFor === keepSource && (
              <KeepInBrainDialog
                key={keepSource}
                source={keepSource}
                onClose={() => setKeepingFor(null)}
              />
            )}
          </>
        ) : null
      }
      onMode={setViewMode}
      onCopyPath={() => {
        navigator.clipboard.writeText(fullPath);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      onReveal={onRevealInTree}
    />
  );
}

function rawFileUrl(root: BrainUiRoot, path: string): string {
  return `${root.apiBase()}/files/content?path=${encodeURIComponent(path)}&raw=1`;
}

export function buildFileShareOptions(
  root: BrainUiRoot,
  content: FileContentResponse,
  fileName: string,
  tooLarge: boolean,
): ShareMenuOption[] {
  const rawUrl = rawFileUrl(root, content.path);
  // The bytes are fetched, or rendered on the server, before the share sheet
  // can open, so these options prepare first and share after (#5861).
  const fetched = async (control: PrepareControl) => ({
    file: await fetchAsFile(root, rawUrl, fileName, content.mime, {
      ...control,
      size: content.size,
    }),
    title: fileName,
  });
  const rendered = async (
    request: Pick<RenderRequest, "contentType" | "format">,
    source: () => Promise<string> | string,
    { signal }: PrepareControl,
  ) => ({
    file: await renderToFile(
      root,
      { ...request, content: await source(), title: fileName },
      baseName(fileName),
      { signal },
    ),
    title: fileName,
  });

  if (tooLarge) {
    if (!supportsFileShare(fileName, content.mime)) return [];
    return [{ id: "file", label: "Share file", prepare: fetched }];
  }

  if (content.kind === "binary") {
    // An image gets both: the original bytes, and a lighter re-encode for
    // messaging. The original is first, and nothing is downgraded unasked.
    if (content.mime?.startsWith("image/")) {
      return buildImageShareOptions(root, rawUrl, fileName, {
        mime: content.mime,
        bytes: content.size,
      });
    }
    // A PDF ships as-is: there is no client-side recompression for one.
    if (content.mime === "application/pdf") {
      return [{ id: "file", label: "Share file", prepare: fetched }];
    }
    // Non-previewable binary: no share menu (user can still use Download link).
    return [];
  }

  if (content.kind === "markdown") {
    const md = content.content ?? "";
    const { body } = splitFrontmatter(md);
    return [
      {
        id: "md-file",
        label: "Share as .md file",
        hint: "Original markdown source",
        run: async () => {
          const file = new File([md], fileName.endsWith(".md") ? fileName : `${fileName}.md`, {
            type: "text/markdown",
          });
          return shareFile(file, { title: fileName });
        },
      },
      {
        id: "md-text",
        label: "Share body as plain text",
        hint: "Frontmatter dropped, markdown stripped",
        run: async () => {
          const file = new File([stripMarkdown(body)], `${baseName(fileName)}.txt`, {
            type: "text/plain",
          });
          return shareFile(file, { title: fileName });
        },
      },
      {
        id: "md-png",
        label: "Share as image",
        hint: "Rendered PNG snapshot",
        // The render page runs without JavaScript — mermaid fences are
        // pre-rendered to inline SVG on the client.
        prepare: (control) =>
          rendered(
            { contentType: "markdown", format: "png" },
            () => preRenderBrowserFences(body),
            control,
          ),
      },
      {
        id: "md-pdf",
        label: "Share as PDF",
        hint: "Vector PDF, A4",
        prepare: (control) =>
          rendered(
            { contentType: "markdown", format: "pdf" },
            () => preRenderBrowserFences(body),
            control,
          ),
      },
    ];
  }

  if (content.kind === "html") {
    const html = content.content ?? "";
    return [
      {
        id: "html-file",
        label: "Share as .html file",
        run: async () => {
          const file = new File(
            [html],
            fileName.endsWith(".html") ? fileName : `${fileName}.html`,
            {
              type: "text/html",
            },
          );
          return shareFile(file, { title: fileName });
        },
      },
      {
        id: "html-png",
        label: "Share as image",
        prepare: (control) => rendered({ contentType: "html", format: "png" }, () => html, control),
      },
      {
        id: "html-pdf",
        label: "Share as PDF",
        prepare: (control) => rendered({ contentType: "html", format: "pdf" }, () => html, control),
      },
    ];
  }

  // A file a content renderer draws (built-in Mermaid or a module pack) shares
  // its pack's print-theme static output, plus its source (#6191).
  const drawn = content.kind === "text" ? fileRendererFor(content.path) : null;
  if (drawn) {
    return buildRendererFileShareOptions(root, drawn.renderer, {
      path: content.path,
      source: content.content ?? "",
      fileName,
      extension: drawn.extension,
    });
  }

  // Raw text / unknown: no share for V1 (user limited to previewable types).
  return [];
}

function baseName(name: string): string {
  return name.replace(/\.[a-z0-9]{1,8}$/i, "");
}
