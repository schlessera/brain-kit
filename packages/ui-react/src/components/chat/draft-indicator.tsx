import { memo, useMemo, useRef, useState, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { Button, StatusIndicator, type StatusIndicatorFact } from "@schlessera/brain-ui-kit";
import { useBrainUiRoot, useRootStore } from "../../root-context.js";
import { useLocalWorkStatus } from "../../hooks/use-local-work.js";
import { useRestoreDisabledFocus } from "../../hooks/use-restore-disabled-focus.js";
import { draftIndicatorView } from "../../lib/draft-indicator.js";
import { CompareDrafts, openOtherVersion } from "./draft-save-line.js";
import type { QueuedFile } from "../../lib/attachment-queue.js";

type CheckResult = "saved" | "not_saved" | "changed" | "unreachable" | "none";

/**
 * What the last Check again found, in the reader's words. Never a claim the
 * host has not made. `unreachable` is every failed read other than a 404 or
 * a 410: no answer, an abort, or an error status, a 401 included. Its words
 * claim no cause (#5429).
 */
const CHECKED: Record<Exclude<CheckResult, "saved">, string> = {
  not_saved: "The brain doesn't have this change yet.",
  changed: "The brain holds a different version. It is compared when the drafts refresh.",
  unreachable: "Couldn't check. Try again.",
  none: "Nothing to check.",
};

/**
 * The composer's draft indicator (#3155, rev 4 §1): the kit's compact
 * `StatusIndicator` beside Attach, in place of D52's persistent save line.
 * Hover, focus or tap shows the summary; activating it opens details with
 * the facts and, where one applies, a single action. Opening details reads
 * and writes nothing; only Check again, a read, and the reader's own
 * choices (Compare, Open other version, Open Storage) do anything.
 *
 * Its live region is off: like the line it replaces, saving is silent, and
 * upload outcomes have the composer's own announcement.
 */
export const DraftIndicator = memo(function DraftIndicator({
  draftId,
  queued,
  photosWaiting = 0,
  photosFailed = false,
  online,
}: {
  draftId: string;
  queued: readonly QueuedFile[];
  photosWaiting?: number;
  photosFailed?: boolean;
  online: boolean;
}) {
  const root = useBrainUiRoot();
  const localFailed = useLocalWorkStatus((s) => s.failed);
  // Remounting the indicator closes its details: an action that moves the reader elsewhere does.
  const [epoch, setEpoch] = useState(0);
  const [comparing, setComparing] = useState(false);
  const [checking, setChecking] = useState(false);
  const checkFocus = useRestoreDisabledFocus(checking);
  const [checked, setChecked] = useState<{
    edit: number;
    result: Exclude<CheckResult, "saved">;
  } | null>(null);
  const [prevDraftId, setPrevDraftId] = useState(draftId);
  if (prevDraftId !== draftId) {
    setPrevDraftId(draftId);
    setChecked(null);
    setChecking(false);
  }

  // Subscribe only to the derived visual fields so ordinary typing does not
  // re-render the indicator when its status remains unchanged.
  const snapshot = useRootStore(
    "drafts",
    useShallow((s) => {
      const d = s.drafts[draftId];
      const switchNote =
        s.versionSwitch?.draftId === draftId && s.versionSwitch.outcome !== "unattached"
          ? s.versionSwitch.outcome
          : null;
      const view = draftIndicatorView({
        draft: d,
        store: { supported: s.supported, limits: s.limits },
        queued,
        photos: { waiting: photosWaiting, failed: photosFailed },
        online,
        localFailed,
        switchNote,
      });
      const hasConflict = Boolean(d?.conflict);
      const deviceOtherId = d?.deviceConflict?.otherId ?? null;
      const checkedMatches = Boolean(checked && d && checked.edit === d.edit);
      if (view.key === "none") {
        return {
          key: "none" as const,
          state: undefined,
          stateLabel: "",
          summary: "",
          explanation: undefined,
          action: undefined,
          factsKey: "",
          hasConflict,
          deviceOtherId,
          checkedMatches,
        };
      }
      const factsKey = view.facts.length > 0 ? JSON.stringify(view.facts) : "";
      return {
        key: view.key,
        state: view.state,
        stateLabel: view.stateLabel,
        summary: view.summary,
        explanation: view.explanation,
        action: view.action,
        factsKey,
        hasConflict,
        deviceOtherId,
        checkedMatches,
      };
    }),
  );

  if (!snapshot.hasConflict && comparing) {
    setComparing(false);
  }

  const triggerRef = useRef<HTMLButtonElement>(null);
  const compareButton = useRef<HTMLButtonElement>(null);
  const trigger = () => triggerRef.current;

  const check = async () => {
    if (checking) return;
    setChecking(true);
    const edit = root.stores.drafts.getState().drafts[draftId]?.edit ?? 0;
    const authEpoch = root.authLock.epoch();
    try {
      const result = await root.connection.drafts.checkSave(draftId);
      // A sign-in that ended while the read was out: the sign-in flow takes
      // over, and the check says nothing. Only the root's own auth state says
      // so (#5429); a failed read alone does not.
      const signedOut =
        authEpoch !== root.authLock.epoch() || root.authLock.state.getState().phase !== "active";
      setChecked(result === "saved" || signedOut ? null : { edit, result });
    } finally {
      setChecking(false);
    }
  };

  // Each action is a kit Button, found by its wrapper's `data-draft-action`.
  const act = (
    name: string,
    label: string,
    onClick: () => void,
    extra: { disabled?: boolean } = {},
  ) => (
    <span data-draft-action={name} className="contents">
      <Button
        label={label}
        tone="ghost"
        size="md"
        block={false}
        reach
        {...extra}
        onClick={onClick}
        buttonRef={
          name === "compare" ? compareButton : name === "check" ? checkFocus.ref : undefined
        }
      />
    </span>
  );
  let actions: ReactNode;
  if (snapshot.key !== "none") {
    if (snapshot.action === "check")
      actions = act(
        "check",
        checking ? "Checking…" : "Check again",
        () => {
          checkFocus.arm();
          void check();
        },
        { disabled: checking },
      );
    else if (snapshot.action === "storage")
      actions = act("storage", "Open Storage", () => {
        setEpoch((n) => n + 1);
        root.stores.ui.getState().openSettings("storage");
      });
    else if (snapshot.action === "compare")
      actions = act("compare", "Compare drafts", () => setComparing(true));
    else if (snapshot.action === "other_version")
      actions = act("other_version", "Open other version", () => {
        setEpoch((n) => n + 1);
        const otherId = snapshot.deviceOtherId;
        if (otherId) void openOtherVersion(root, otherId, draftId);
      });
  }
  const baseFacts = useMemo<readonly StatusIndicatorFact[]>(
    () => (snapshot.key !== "none" && snapshot.factsKey ? JSON.parse(snapshot.factsKey) : []),
    [snapshot.key, snapshot.factsKey],
  );
  const facts: StatusIndicatorFact[] =
    snapshot.key === "unconfirmed" && checked && snapshot.checkedMatches
      ? [...baseFacts, { key: "Checked", value: CHECKED[checked.result] }]
      : [...baseFacts];

  return (
    <span
      className="contents"
      data-draft-indicator=""
      data-draft-save={snapshot.key}
      data-draft-id={draftId}
      data-draft-summary={snapshot.key === "none" ? undefined : snapshot.summary}
      data-device-conflict={snapshot.key === "device_conflict" ? "" : undefined}
    >
      <StatusIndicator
        key={epoch}
        label="Draft"
        title="Draft status"
        announce={false}
        returnFocus={trigger}
        triggerRef={triggerRef}
        summary={snapshot.key === "none" ? "" : snapshot.summary}
        operations={
          snapshot.key === "none"
            ? []
            : [
                {
                  id: draftId,
                  state: snapshot.state!,
                  stateLabel: snapshot.stateLabel,
                  explanation: snapshot.explanation,
                  facts,
                  actions,
                },
              ]
        }
      />
      {comparing && snapshot.hasConflict ? (
        <CompareDrafts
          draftId={draftId}
          onClose={() => {
            setComparing(false);
            if (!root.stores.drafts.getState().drafts[draftId]?.conflict) setEpoch((n) => n + 1);
          }}
          returnFocus={() =>
            compareButton.current?.isConnected ? compareButton.current : trigger()
          }
        />
      ) : null}
    </span>
  );
});
