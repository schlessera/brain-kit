import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useStore } from "zustand";
import { z } from "zod";
import { Button, Overlay, TextButton } from "@schlessera/brain-ui-kit";
import { useRestoreDisabledFocus } from "../../hooks/use-restore-disabled-focus.js";
import { ATTACHMENT_DIR, type FileContentResponse } from "@schlessera/brain-ui-sdk/protocol";
import { ApiRequestError, requestJson } from "../../lib/api-client.js";
import { watchSignIn } from "../../lib/auth-lock.js";
import { useBrainUiRoot } from "../../root-context.js";
import { ShareMenu, type ShareMenuOption } from "../share/share-menu.js";

const details = z.object({
  id: z.string().min(1),
  path: z.string(),
  createdAt: z.number(),
});
const link = details.extend({
  url: z.url({ protocol: /^https?$/ }),
  inactive: z.literal(false).optional(),
  unavailable: z.literal(false).optional(),
});
const listedLink = z.union([
  details.extend({ unavailable: z.literal(true), checksumFailedAt: z.number().optional() }),
  details.extend({ inactive: z.literal(true) }),
  link,
]);
const list = z.union([
  z.object({ enabled: z.literal(true), links: z.array(listedLink) }),
  z.object({
    enabled: z.literal(false),
    configurationError: z.literal("same_hostname"),
    links: z.array(details.extend({ revokeOnly: z.literal(true) })),
  }),
]);
type PublicLink = z.infer<typeof list>["links"][number];
const privateRequest = { credentials: "include", cache: "no-store" } as const;

const configurationMessages = {
  invalid_origin: "Public links disabled. Check the sharing origin on the host.",
  unsupported_auth: "Public links require password or Tailscale authentication.",
  ephemeral_database: "Public links require a persistent database on the host.",
  same_hostname: "Use a separate sharing hostname. Existing links may still be public.",
};
type Sharing = boolean | keyof typeof configurationMessages;
const Enabled = createContext<Sharing | undefined>(undefined);

/** One capability check per Files surface, including a viewer mounted on its own.
 * The check returns no URLs. Only an open dialog holds bearer links. */
export function PublicLinksScope({ children }: { children: ReactNode }) {
  return useContext(Enabled) === undefined ? <CheckSharing>{children}</CheckSharing> : children;
}

function CheckSharing({ children }: { children: ReactNode }) {
  const root = useBrainUiRoot();
  const account = useStore(root.stores.connection, (s) => s.accountKey);
  const epoch = useStore(root.authLock.state, (s) =>
    s.phase === "active" ? root.authLock.epoch() : null,
  );
  const session = useMemo(() => ({ root, account, epoch }), [root, account, epoch]);
  const [available, setAvailable] = useState<{ session: typeof session; value: Sharing }>();
  useEffect(() => {
    if (session.epoch === null) return;
    const controller = new AbortController();
    void requestJson<{ enabled: boolean; configurationError?: string }>(
      session.root.request,
      `${session.root.apiBase()}/files/links?capability=1`,
      { ...privateRequest, signal: controller.signal },
    )
      .then((reply) => {
        if (controller.signal.aborted) return;
        if (reply?.enabled === true) setAvailable({ session, value: true });
        else if (
          reply?.configurationError === "invalid_origin" ||
          reply?.configurationError === "unsupported_auth" ||
          reply?.configurationError === "same_hostname" ||
          reply?.configurationError === "ephemeral_database"
        )
          setAvailable({ session, value: reply.configurationError });
      })
      .catch(() => {
        // Disabled, not the owner, or an older host. Preserve all device sharing.
      });
    return () => controller.abort();
  }, [session]);
  return (
    <Enabled.Provider value={available?.session === session ? available.value : false}>
      {children}
    </Enabled.Provider>
  );
}

export function SharedLinksEntry() {
  const sharing = useContext(Enabled);
  if (typeof sharing === "string")
    return (
      <>
        <p role="status" className="px-4 py-2 text-xs text-muted-foreground">
          {configurationMessages[sharing]}
        </p>
        {sharing === "same_hostname" && <SharedLinksButton />}
      </>
    );
  return sharing ? <SharedLinksButton /> : null;
}

function SharedLinksButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <TextButton
        label="Shared links"
        icon="share"
        tone="inherit"
        haspopup="dialog"
        style={{
          width: "100%",
          justifyContent: "flex-start",
          paddingInline: 16,
          fontSize: 12,
          gap: 8,
        }}
        onClick={() => setOpen(true)}
      />
      {open && <LinksDialog onClose={() => setOpen(false)} />}
    </>
  );
}

/** Match the SDK's AttachmentFile layout, <directory>/<fileId>/<name>.
 * The host also checks the resolved target when publishing. */
function isOriginal(path: string) {
  const parts = path
    .toLowerCase()
    .split("/")
    .filter((part) => part && part !== ".");
  return parts.slice(0, -2).join("/") === ATTACHMENT_DIR;
}

/** The ordinary menu remains available while discovery is pending. */
export function FileShareMenu({
  file,
  options,
}: {
  file: FileContentResponse | null;
  options: ShareMenuOption[];
}) {
  const enabled = useContext(Enabled) === true;
  const anchor = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<FileContentResponse | null>(null);
  const eligible =
    enabled &&
    file?.kind === "html" &&
    typeof file.content === "string" &&
    typeof file.htmlSha256 === "string" &&
    /^[a-f0-9]{64}$/.test(file.htmlSha256) &&
    /\.html?$/i.test(file.path) &&
    !isOriginal(file.path);
  if (selected && (!eligible || selected !== file)) setSelected(null);
  if (eligible) {
    options = [
      {
        id: "html-link",
        label: "Create public link",
        run: async () => {
          setSelected(file);
          return false;
        },
      },
      ...options,
    ];
  }
  return (
    <div ref={anchor} className="contents">
      <ShareMenu options={options} title="Share" />
      {selected && selected === file && eligible && (
        <LinksDialog
          source={selected}
          onClose={() => setSelected(null)}
          returnFocus={() => anchor.current?.querySelector("button") ?? null}
        />
      )}
    </div>
  );
}

type Display =
  | { kind: "confirm" | "creating" | "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; links: PublicLink[] };

function LinksDialog({
  source,
  onClose,
  returnFocus,
}: {
  source?: FileContentResponse;
  onClose(): void;
  returnFocus?: () => HTMLElement | null;
}) {
  const root = useBrainUiRoot();
  const endpoint = `${root.apiBase()}/files/links`;
  const signedOut = useMemo(() => watchSignIn(root.authLock), [root]);
  const [display, setDisplay] = useState<Display>({ kind: source ? "confirm" : "loading" });
  const confirmation = useRef<AbortSignal | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    if (source) {
      confirmation.current = signal;
    } else {
      void requestJson(root.request, endpoint, { ...privateRequest, signal })
        .then((body) => {
          if (!signal.aborted) setDisplay({ kind: "ready", links: list.parse(body).links });
        })
        .catch(() => {
          if (!signal.aborted)
            setDisplay({
              kind: "error",
              message: "Couldn't load shared links. Reopen this list to try again.",
            });
        });
    }
    return () => controller.abort();
  }, [root, source, endpoint]);

  async function create() {
    const signal = confirmation.current;
    const file = root.stores.file.getState();
    if (
      !source?.htmlSha256 ||
      !signal ||
      signal.aborted ||
      display.kind !== "confirm" ||
      signedOut() ||
      file.currentContent !== source ||
      file.currentPath !== source.path
    )
      return;
    // Consume this confirmation before a second activation can race the render.
    confirmation.current = null;
    setDisplay({ kind: "creating" });
    try {
      const body = await requestJson(root.request, endpoint, {
        ...privateRequest,
        signal,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: source.path, sha256: source.htmlSha256 }),
      });
      if (!signal.aborted) setDisplay({ kind: "ready", links: [link.parse(body)] });
    } catch (error) {
      if (signal.aborted) return;
      const message =
        error instanceof ApiRequestError && error.status === 409
          ? "This file changed. Reopen it before sharing."
          : error instanceof ApiRequestError && error.status === 429
            ? "Sharing limit reached. Revoke a link in Shared links and try again."
            : "Couldn't confirm creation. Check Shared links before trying again.";
      setDisplay({ kind: "error", message });
    }
  }

  // Keep the dialog's own scroll area outside the Files drawer, whose
  // full-height panel styles would otherwise clip long lists and paths.
  return createPortal(
    <Overlay
      open
      variant="dialog"
      title={source ? "Create public link" : "Shared links"}
      onClose={onClose}
      returnFocus={returnFocus}
    >
      <div className="text-sm text-foreground [overflow-wrap:anywhere]">
        {source && display.kind === "confirm" && (
          <>
            <p className="font-medium">{source.path}</p>
            <p className="mt-3">
              Anyone with the link can open this copy until you revoke it in Files under Shared
              links. Editing or deleting the file won't change the copy.
            </p>
            <p className="mt-2 text-muted-foreground">
              Anyone with the link can see and copy the entire HTML source. Inline scripts can run.
              External resources are blocked.
            </p>
            <div className="mt-4 flex flex-wrap justify-end gap-3">
              <Button label="Cancel" tone="ghost" block={false} reach onClick={onClose} />
              <Button label="Create link" block={false} reach onClick={() => void create()} />
            </div>
          </>
        )}
        {source && display.kind === "creating" && (
          <>
            <p className="font-medium">{source.path}</p>
            <p className="mt-3" role="status">
              Creating link… The link may still be created if you close now. Check Shared links in
              Files before trying again.
            </p>
          </>
        )}
        {display.kind === "loading" && <p role="status">Loading shared links…</p>}
        {display.kind === "error" && <p role="alert">{display.message}</p>}
        {display.kind === "ready" && (
          <div className="flex flex-col gap-5">
            {display.links.length === 0 && <p>No active links.</p>}
            {display.links.map((item) => (
              <LinkRow key={item.id} item={item} created={!!source} />
            ))}
          </div>
        )}
      </div>
    </Overlay>,
    document.body,
  );
}

function LinkRow({ item, created }: { item: PublicLink; created: boolean }) {
  const root = useBrainUiRoot();
  const field = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<
    "idle" | "copying" | "copied" | "manual" | "revoking" | "revoked" | "unknown"
  >("idle");
  useLayoutEffect(() => {
    if (created) field.current?.focus();
  }, [created]);
  const busy = status === "revoking";
  const revokeFocus = useRestoreDisabledFocus(busy);
  const copyFocus = useRestoreDisabledFocus(busy || status === "copying");
  async function copy(url: string) {
    setStatus("copying");
    try {
      await navigator.clipboard.writeText(url);
      // Revoke stays available during a clipboard prompt. A late reply cannot restore a revoked URL.
      setStatus((current) => (current === "copying" ? "copied" : current));
    } catch {
      if (!field.current || field.current.disabled) return;
      field.current.focus();
      field.current.select();
      setStatus((current) => (current === "copying" ? "manual" : current));
    }
  }
  async function revoke() {
    setStatus("revoking");
    try {
      const response = await root.request(
        `${root.apiBase()}/files/links/${encodeURIComponent(item.id)}`,
        {
          ...privateRequest,
          method: "DELETE",
        },
      );
      setStatus(response.status === 204 ? "revoked" : "unknown");
    } catch {
      setStatus("unknown");
    }
  }
  if (status === "revoked") return <p role="status">Link revoked.</p>;
  return (
    <div role="group" aria-label={item.path} className="space-y-2">
      <p className="font-medium">{item.path}</p>
      <p className="text-xs text-muted-foreground">
        Shared {new Date(item.createdAt).toLocaleString()}
      </p>
      {"url" in item ? (
        <input
          ref={field}
          aria-label="Public URL"
          readOnly
          disabled={busy}
          value={item.url}
          onFocus={(event) => event.currentTarget.select()}
          className="w-full min-w-0 rounded border border-border bg-background px-3 py-2 font-mono text-xs"
        />
      ) : "revokeOnly" in item ? (
        <p>Only revocation is available on this hostname.</p>
      ) : "checksumFailedAt" in item ? (
        <p>This copy failed its integrity check. Revoke the link and share a new copy.</p>
      ) : "unavailable" in item ? (
        <p>This shared copy is unavailable. Revoke the link to free up space.</p>
      ) : (
        <p>Previous share hostname. This link is inactive.</p>
      )}
      <div role="status" className="text-xs">
        {status === "copied" && "Link copied."}
        {status === "manual" && "Copy the selected URL manually."}
        {status === "unknown" && "Couldn't confirm revocation. Check Shared links again."}
      </div>
      <div className="flex flex-wrap justify-end gap-3">
        <Button
          label={busy ? "Revoking…" : "Revoke link"}
          tone="danger"
          block={false}
          reach
          buttonRef={revokeFocus.ref}
          onClick={() => {
            revokeFocus.arm();
            void revoke();
          }}
          disabled={busy}
        />
        {"url" in item && (
          <Button
            label="Copy link"
            block={false}
            reach
            buttonRef={copyFocus.ref}
            onClick={() => {
              copyFocus.arm();
              void copy(item.url);
            }}
            disabled={busy || status === "copying"}
          />
        )}
      </div>
    </div>
  );
}
