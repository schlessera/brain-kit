import type { BrainUiRoot } from "../root.js";
import type { RenderRequest } from "@schlessera/brain-ui-sdk/protocol";

/**
 * True when the browser supports navigator.share at all. Note this doesn't
 * guarantee that a specific payload is shareable — call canShareFiles too.
 */
function isShareSupported(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.share === "function";
}

function canShareFiles(files: File[]): boolean {
  if (typeof navigator === "undefined" || typeof navigator.canShare !== "function") return false;
  try {
    return navigator.canShare({ files });
  } catch {
    return false;
  }
}

/** Check native file sharing without fetching the payload. */
export function supportsFileShare(filename: string, mime?: string): boolean {
  return (
    isShareSupported() && canShareFiles([new File([new Uint8Array(1)], filename, { type: mime })])
  );
}

/** Saves `file` through the browser, with nothing sent anywhere. */
export function triggerDownload(file: File): void {
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5_000);
}

function isNotAllowed(err: unknown): boolean {
  return err instanceof DOMException && err.name === "NotAllowedError";
}

/**
 * Share a File via the OS share sheet. Falls back to a browser download
 * when the platform can't share files (desktop Chrome / Firefox).
 *
 * Returns true if the share dialog (or fallback) was triggered, false if
 * the user dismissed it.
 */
export async function shareFile(
  file: File,
  opts: { title?: string; text?: string } = {},
): Promise<boolean> {
  if (isShareSupported() && canShareFiles([file])) {
    try {
      await navigator.share({ files: [file], title: opts.title, text: opts.text });
      return true;
    } catch (err) {
      // AbortError = user cancelled; anything else falls through to download
      if (err instanceof DOMException && err.name === "AbortError") return false;
      console.warn("[share] navigator.share failed, falling back to download:", err);
    }
  }
  triggerDownload(file);
  return true;
}

/** The browser's activation state, where it reports one. */
function userActivation(): UserActivation | undefined {
  return typeof navigator === "undefined"
    ? undefined
    : (navigator as { userActivation?: UserActivation }).userActivation;
}

/** What a share the browser refused, with the click's activation live, tells the user. */
const SHARE_REFUSED = "The browser refused to share this file";

/**
 * Share a File that took time to prepare (#5861). Browsers allow
 * `navigator.share` only within a short activation after a click, so a slow
 * preparation can outlast it. Returns "activation" when it has: the caller
 * keeps the file and asks for a fresh click, which shares at once. That is
 * the case when `navigator.userActivation` reports the activation inactive,
 * or, where the browser has no such API, when the attempt right after the
 * preparation (`afterPreparation`) is refused with `NotAllowedError`. Any
 * other `NotAllowedError` (a live activation, or the tap on a kept file) is
 * the browser refusing the file: it throws `SHARE_REFUSED`. Unlike
 * `shareFile`, a `NotAllowedError` here never downloads; Download is its own
 * control. A platform that cannot share files, and any other failure, still
 * get `shareFile`'s download fallback.
 */
export async function sharePreparedFile(
  file: File,
  opts: { title?: string; afterPreparation?: boolean } = {},
): Promise<"shared" | "cancelled" | "activation"> {
  if (isShareSupported() && canShareFiles([file])) {
    const activation = userActivation();
    if (activation && !activation.isActive) return "activation";
    try {
      await navigator.share({ files: [file], title: opts.title });
      return "shared";
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return "cancelled";
      if (isNotAllowed(err)) {
        if (!activation && opts.afterPreparation) return "activation";
        throw new Error(SHARE_REFUSED, { cause: err });
      }
      console.warn("[share] navigator.share failed, falling back to download:", err);
    }
  }
  triggerDownload(file);
  return "shared";
}

/**
 * Share plain text / a URL via the OS share sheet. Falls back to clipboard
 * copy when unavailable.
 */
export async function shareText(data: {
  text: string;
  title?: string;
  url?: string;
}): Promise<boolean> {
  if (isShareSupported()) {
    try {
      await navigator.share({ title: data.title, text: data.text, url: data.url });
      return true;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return false;
      console.warn("[share] navigator.share text failed, falling back to clipboard:", err);
    }
  }
  try {
    await navigator.clipboard.writeText(data.url ? `${data.text}\n${data.url}` : data.text);
    return true;
  } catch (err) {
    console.warn("[share] clipboard.writeText failed:", err);
    return false;
  }
}

/**
 * Copy rich text (HTML + plain) to the clipboard. Best-effort: on browsers
 * that don't support ClipboardItem, falls back to plain text only.
 */
export async function copyRichText(html: string, plain: string): Promise<boolean> {
  try {
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      const item = new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([plain], { type: "text/plain" }),
      });
      await navigator.clipboard.write([item]);
      return true;
    }
    await navigator.clipboard.writeText(plain);
    return true;
  } catch (err) {
    console.warn("[share] copyRichText failed:", err);
    return false;
  }
}

/** How far a preparation has got; `total` only where the size is known. */
export interface PrepareProgress {
  loaded: number;
  total?: number;
}

/** What a preparation receives: a signal for when its viewer goes away, and a progress sink. */
export interface PrepareControl {
  signal?: AbortSignal;
  onProgress?: (progress: PrepareProgress) => void;
}

/**
 * The body as a Blob, reporting each chunk as it arrives. A clone is counted
 * while the root's own `blob()` reads the body, so its account-change guard
 * still applies to the bytes.
 */
async function blobWithProgress(
  res: Response,
  onProgress: (progress: PrepareProgress) => void,
  size?: number,
): Promise<Blob> {
  const length = Number(res.headers.get("content-length"));
  const total = size ?? (length > 0 ? length : undefined);
  const counted = res.clone().body;
  const count = async () => {
    if (!counted) return;
    const reader = counted.getReader();
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      loaded += value.byteLength;
      onProgress({ loaded, total });
    }
  };
  const [blob] = await Promise.all([res.blob(), count()]);
  return blob;
}

/**
 * Fetch a URL into a File. Used to wrap the existing
 * /api/files/content?raw=1 endpoint for share-the-bytes flows. With
 * `onProgress`, the start and each chunk of the body are reported against
 * `size` (or the response's Content-Length).
 */
export async function fetchAsFile(
  root: BrainUiRoot,
  url: string,
  filename: string,
  mime?: string,
  opts: PrepareControl & { size?: number } = {},
): Promise<File> {
  opts.onProgress?.({ loaded: 0, total: opts.size });
  const res = await root.request(url, { signal: opts.signal });
  if (!res.ok) throw new Error(`fetch failed: ${res.status} ${res.statusText}`);
  const blob = opts.onProgress
    ? await blobWithProgress(res, opts.onProgress, opts.size)
    : await res.blob();
  return new File([blob], filename, { type: mime ?? blob.type ?? "application/octet-stream" });
}

/**
 * POST to /api/render and return the resulting File. Throws on non-2xx.
 */
export async function renderToFile(
  root: BrainUiRoot,
  req: RenderRequest,
  filename: string,
  opts: { signal?: AbortSignal } = {},
): Promise<File> {
  const res = await root.request(`${root.apiBase()}/render`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
    signal: opts.signal,
  });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const j = await res.json();
      detail =
        (j as { error?: string; detail?: string }).detail ??
        (j as { error?: string }).error ??
        detail;
    } catch {
      // ignore
    }
    throw new Error(`Render failed (${res.status}): ${detail}`);
  }
  const blob = await res.blob();
  const ext = req.format === "png" ? "png" : "pdf";
  const safeBase = filename.replace(/\.(png|pdf|md|html?|txt)$/i, "");
  return new File([blob], `${safeBase}.${ext}`, {
    type: req.format === "png" ? "image/png" : "application/pdf",
  });
}

/**
 * One-call helper: render content to PNG/PDF and dispatch the share sheet.
 */
export async function renderAndShare(
  root: BrainUiRoot,
  opts: {
    content: string;
    contentType: RenderRequest["contentType"];
    format: RenderRequest["format"];
    filename: string;
    title?: string;
    text?: string;
  },
): Promise<boolean> {
  const file = await renderToFile(
    root,
    {
      content: opts.content,
      contentType: opts.contentType,
      format: opts.format,
      title: opts.title,
    },
    opts.filename,
  );
  return shareFile(file, { title: opts.title, text: opts.text });
}
