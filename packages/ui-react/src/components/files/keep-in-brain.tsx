import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  KeepInBrainForm,
  Overlay,
  keepInBrainPath,
  type KeepInBrainState,
} from "@schlessera/brain-ui-kit";
import type { BrainUiRoot } from "../../root.js";
import { useBrainUiRoot } from "../../root-context.js";

/**
 * Keep in brain (#5704): the dialog the file viewer opens on a scratch file,
 * from its header or its Share menu. It asks the host to copy the file to the
 * folder and name the owner chose (`POST /api/files/keep`), confirms before
 * replacing an existing file, and shows the host's refusal in its own words.
 * The look is ui-kit's `KeepInBrainForm`; this owns the request.
 */

/** The last folder kept into, per browser: a convenience, never state that must survive. */
const LAST_FOLDER_KEY = "brain-ui:keep-in-brain:folder";

function lastFolder(): string {
  try {
    return globalThis.localStorage?.getItem(LAST_FOLDER_KEY) ?? "";
  } catch {
    return "";
  }
}

function rememberFolder(folder: string): void {
  try {
    globalThis.localStorage?.setItem(LAST_FOLDER_KEY, folder);
  } catch {
    /* storage unavailable: the next dialog starts empty */
  }
}

interface Kept {
  path: string;
  journal: "recorded" | "incomplete";
  indexed: boolean | null;
}

type Reply =
  | { ok: true; kept: Kept }
  | { ok: false; exists: true }
  | { ok: false; exists?: false; message: string };

const isKept = (body: unknown): body is Kept =>
  !!body &&
  typeof body === "object" &&
  typeof (body as Kept).path === "string" &&
  ((body as Kept).journal === "recorded" || (body as Kept).journal === "incomplete");

/** Send one keep; every outcome becomes a reply, never a throw. */
async function requestKeep(
  root: BrainUiRoot,
  request: { source: string; destination: string; replace: boolean },
): Promise<Reply> {
  let response: Response;
  try {
    response = await root.request(`${root.apiBase()}/files/keep`, {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        request.replace ? request : { source: request.source, destination: request.destination },
      ),
    });
  } catch {
    // The reply was lost, not necessarily the request: the file may be there already.
    return {
      ok: false,
      message: "Can't reach your brain right now. Check the folder before trying again.",
    };
  }
  const body = (await response.json().catch(() => null)) as {
    error?: unknown;
    message?: unknown;
  } | null;
  if (response.status === 201 && isKept(body)) return { ok: true, kept: body };
  if (response.status === 409 && body?.error === "destination_exists")
    return { ok: false, exists: true };
  if (response.status === 403)
    return { ok: false, message: "Only the brain's owner can keep files in it." };
  if (response.status === 401) return { ok: false, message: "Sign in to keep this file." };
  return {
    ok: false,
    message:
      typeof body?.message === "string" && body.message
        ? body.message
        : "The file could not be kept. Nothing was changed.",
  };
}

/** What a kept file still waits for, said once beside the kept path. */
function keptNote(kept: Kept): string | undefined {
  const notes = [
    kept.indexed === false ? "Search will find it after the next index." : "",
    kept.journal === "incomplete" ? "Its change history could not be recorded in full." : "",
  ].filter(Boolean);
  return notes.length ? notes.join(" ") : undefined;
}

/** Drop the cached listings the kept file changed, and reload the ones the tree shows. */
function refreshTree(root: BrainUiRoot, path: string): void {
  const file = root.stores.file;
  const parts = path.split("/").slice(0, -1);
  const folders = ["", ...parts.map((_, i) => parts.slice(0, i + 1).join("/"))];
  file.setState((s) => {
    const dirCache = { ...s.dirCache };
    for (const folder of folders) delete dirCache[folder];
    return { dirCache };
  });
  const { expandedDirs, loadDir } = file.getState();
  for (const folder of folders) if (expandedDirs.has(folder)) void loadDir(folder);
}

export function KeepInBrainDialog({
  source,
  onClose,
  returnFocus,
}: {
  /** The scratch path to keep. */
  source: string;
  onClose: () => void;
  returnFocus?: () => HTMLElement | null;
}) {
  const root = useBrainUiRoot();
  const [folder, setFolder] = useState(lastFolder);
  const [name, setName] = useState(() => source.split("/").pop() ?? "");
  const [state, setState] = useState<KeepInBrainState>({ kind: "editing" });
  const heading = useRef<HTMLHeadingElement>(null);
  const inFlight = useRef(false);

  const edit = (apply: () => void) => {
    apply();
    // A changed path is a new question: an earlier refusal or existing file no longer applies.
    if (state.kind === "exists" || state.kind === "refused") setState({ kind: "editing" });
  };

  const keep = async (replace: boolean) => {
    const destination = keepInBrainPath(folder, name);
    if (!name.trim() || inFlight.current) return;
    inFlight.current = true;
    setState({ kind: "saving" });
    try {
      const reply = await requestKeep(root, { source, destination, replace });
      if (reply.ok) {
        rememberFolder(folder.trim().replace(/^\/+|\/+$/g, ""));
        refreshTree(root, reply.kept.path);
        const note = keptNote(reply.kept);
        setState({ kind: "kept", path: reply.kept.path, ...(note ? { note } : {}) });
      } else if (reply.exists) setState({ kind: "exists" });
      else setState({ kind: "refused", message: reply.message });
    } finally {
      inFlight.current = false;
    }
  };

  return createPortal(
    <Overlay
      open
      variant="dialog"
      size="md"
      title="Keep in brain"
      data-keep-in-brain=""
      initialFocus={heading}
      onClose={() => {
        if (state.kind !== "saving") onClose();
      }}
      returnFocus={returnFocus}
    >
      <h2 ref={heading} tabIndex={-1} className="bk-sr-only">
        Keep in brain
      </h2>
      <div className="pb-2">
        <KeepInBrainForm
          source={source}
          folder={folder}
          name={name}
          state={state}
          onFolderChange={(value) => edit(() => setFolder(value))}
          onNameChange={(value) => edit(() => setName(value))}
          onKeep={() => void keep(false)}
          onReplace={() => void keep(true)}
          onCancel={onClose}
          onOpen={
            state.kind === "kept"
              ? () => {
                  const path = state.path;
                  onClose();
                  void root.stores.file.getState().openFile(path);
                }
              : undefined
          }
        />
      </div>
    </Overlay>,
    document.body,
  );
}
