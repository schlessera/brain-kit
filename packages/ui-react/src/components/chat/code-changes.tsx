import { useLayoutEffect, useRef, useState } from "react";
import type { CodeChangeReceipt } from "@schlessera/brain-ui-sdk/protocol";
import { Button, DiffBlock } from "@schlessera/brain-ui-kit";
import {
  ApiRequestError,
  type CodeRevertPaths,
  type CodeRevertResult,
} from "../../lib/api-client.js";
import type { BrainUiRoot } from "../../root.js";
import { useBrainUiRoot } from "../../root-context.js";

/** Reverts whose outcome was not seen yet: closing the history must not lose their identity. */
const unsettled = new WeakMap<BrainUiRoot, Map<string, string>>();
const UNSEEN = "The result of the last revert was not seen. Check the original operation first.";

function RevertPaths({ of }: { of: CodeRevertPaths }) {
  return (
    <>
      <ul>
        {of.paths.map((path) => (
          <li key={path.path}>
            {path.path} · {path.kind}
          </li>
        ))}
      </ul>
      {of.paths_truncated && (
        <p>
          Showing {of.paths.length} of {of.paths_total} paths.
        </p>
      )}
    </>
  );
}

/** One checkout entry inside the existing turn history. */
export function CodeChanges({
  receipt,
  sessionId,
  turnId,
  canRevert,
  live,
}: {
  receipt: CodeChangeReceipt;
  sessionId: string;
  turnId: string;
  canRevert: boolean;
  /** The turn still runs: its evidence can be read once it ends. */
  live: boolean;
}) {
  const root = useBrainUiRoot(),
    key = [sessionId, turnId, receipt.checkout].join("\0"),
    endpoint = `${receipt.state}\0${receipt.tree_after}`,
    shown = useRef(endpoint),
    recording = live || receipt.state === "recording";
  const [preview, setPreview] = useState<{
    inline: boolean;
    diff?: string;
    reason?: string;
  } | null>(null);
  const [confirming, setConfirming] = useState(false),
    [pending, setPending] = useState(false);
  const [operation, showOperation] = useState(() => unsettled.get(root)?.get(key) ?? null),
    [message, setMessage] = useState(operation ? UNSEEN : "");
  const [conflict, setConflict] = useState<CodeRevertResult | null>(null),
    [residual, setResidual] = useState<CodeRevertPaths | null>(null);
  const [prevEndpoint, setPrevEndpoint] = useState(endpoint);
  // What was reviewed belongs to the endpoint it was read from.
  if (prevEndpoint !== endpoint) {
    setPrevEndpoint(endpoint);
    setPreview(null);
    setConflict(null);
    setResidual(null);
    setConfirming(false);
    setMessage(operation ? UNSEEN : "");
  }
  useLayoutEffect(() => {
    shown.current = endpoint;
  }, [endpoint]);
  function setOperation(id: string | null) {
    const own = unsettled.get(root) ?? new Map<string, string>();
    unsettled.set(root, own);
    if (id) own.set(key, id);
    else own.delete(key);
    showOperation(id);
  }
  function showResult(result: Awaited<ReturnType<typeof root.api.codeChangeRevert>>) {
    setConflict(result.status === "conflict" ? result : null);
    setResidual((result.status === "restored" && result.residual) || null);
    if (result.status === "conflict") void review();
    setMessage(
      result.status === "restored"
        ? result.residual
          ? "The recorded paths were restored, but the checkout still differs from its earlier state. Review the paths below; nothing else was removed."
          : "Checkout paths restored. Commits and branch refs are unchanged."
        : result.status === "conflict"
          ? "The checkout has later changes. Review both states before deciding what to keep."
          : (result.error ??
            "The original operation is still settling. Check its result before another action."),
    );
    if (result.status !== "unknown") setOperation(null);
  }
  async function review() {
    setPending(true);
    try {
      const next = await root.api.codeChangePreview(sessionId, turnId, receipt.checkout);
      if (shown.current === endpoint) setPreview(next);
    } catch {
      if (shown.current === endpoint)
        setMessage("Code change evidence is unavailable. Reopen history to try again.");
    } finally {
      setPending(false);
    }
  }
  async function revert() {
    const id = crypto.randomUUID();
    setOperation(id);
    setPending(true);
    setConfirming(false);
    try {
      showResult(await root.api.codeChangeRevert(sessionId, turnId, receipt.checkout, id));
    } catch (error) {
      // A refusal is an answer: nothing was started under this identity.
      if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500) {
        setOperation(null);
        setMessage(`The revert was refused. ${error.message}`);
      } else
        setMessage("The response was lost. Check the original operation before another action.");
    } finally {
      setPending(false);
    }
  }
  async function reconcile() {
    if (!operation) return;
    setPending(true);
    try {
      showResult(await root.api.codeChangeRevertStatus(sessionId, turnId, operation));
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 404) {
        setOperation(null);
        setMessage("The original revert was never recorded. Review the checkout, then try again.");
      } else
        setMessage(
          "The original operation is unavailable. Review the checkout before another action.",
        );
    } finally {
      setPending(false);
    }
  }
  return (
    <section className="grid gap-2 min-w-0" aria-label={`Code changes ${receipt.checkout}`}>
      <h3 className="font-medium">Code changes · {receipt.checkout}</h3>
      <p>
        {receipt.paths.length} paths · {receipt.bytes} changed bytes · {receipt.untracked} untracked
        {receipt.ignore_changed ? " · Ignore rules changed" : ""}
        {receipt.state !== "complete" ? " · Incomplete endpoint capture" : ""}. Ignored files and
        intermediate versions are not kept.
      </p>
      <ul>
        {receipt.paths.map((path) => (
          <li key={path.path} className="break-all">
            {path.path} · {path.kind}
            {path.untracked ? " · untracked" : ""}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        {recording ? (
          <p>You can review these changes when the turn ends.</p>
        ) : (
          <Button
            label="Review code changes"
            size="sm"
            reach
            block={false}
            disabled={pending}
            onClick={() => {
              void review();
            }}
          />
        )}
        {canRevert &&
          !recording &&
          receipt.state === "complete" &&
          receipt.paths.length > 0 &&
          !operation && (
            <Button
              label="Revert code changes"
              size="sm"
              reach
              block={false}
              disabled={pending}
              onClick={() => setConfirming(true)}
            />
          )}
        {operation && (
          <Button
            label="Check original operation"
            size="sm"
            reach
            block={false}
            disabled={pending}
            onClick={() => {
              void reconcile();
            }}
          />
        )}
      </div>
      {canRevert && confirming && (
        <div className="grid gap-2" role="group" aria-label="Confirm code revert">
          <p>
            Restore these paths to their earlier tree and remove files this receipt added? A fresh
            comparison refuses later changes.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              label="Confirm code revert"
              reach
              block={false}
              disabled={pending}
              onClick={() => {
                void revert();
              }}
            />
            <Button label="Cancel" reach block={false} onClick={() => setConfirming(false)} />
          </div>
        </div>
      )}
      {message && <p role="status">{message}</p>}
      {residual && (
        <div className="break-all" role="group" aria-label="Remaining differences">
          <RevertPaths of={residual} />
        </div>
      )}
      {conflict && (
        <div className="break-all">
          <p>Recorded endpoint: {conflict.expected}</p>
          <p>Current endpoint: {conflict.current?.tree_after}</p>
          {conflict.current && <RevertPaths of={conflict.current} />}
        </div>
      )}
      {conflict?.currentPreview && (
        <section className="grid gap-2 min-w-0">
          <h4>Current changes</h4>
          {conflict.currentPreview.inline ? (
            <div className="max-h-[60vh] overflow-auto min-w-0">
              <DiffBlock tinted variant="inset" text={conflict.currentPreview.diff ?? ""} />
            </div>
          ) : (
            <p>Current inline diff unavailable ({conflict.currentPreview.reason}).</p>
          )}
        </section>
      )}
      {preview && <h4>{conflict ? "Recorded changes" : "Endpoint diff"}</h4>}
      {preview &&
        (preview.inline ? (
          <div className="max-h-[60vh] overflow-auto min-w-0">
            <DiffBlock tinted variant="inset" text={preview.diff ?? ""} />
          </div>
        ) : (
          <p>Inline diff unavailable ({preview.reason}). The path list above is retained.</p>
        ))}
    </section>
  );
}
