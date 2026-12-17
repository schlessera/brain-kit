import type { ActionDigestSummary, ActivityDigest } from "../../lib/api-client.js";
import { DigestSummary } from "./digest-summary.js";
import { digestCostClause } from "./cost-format.js";

export function DigestCardBody({
  digest,
  actions,
  windowLabel,
  onDismiss,
  onOpen,
}: {
  digest: ActivityDigest | null;
  actions: ActionDigestSummary | null;
  windowLabel: string;
  onDismiss: () => void;
  onOpen: () => void;
}) {
  return (
    <DigestSummary
      digest={digest}
      actions={actions}
      windowLabel={windowLabel}
      // Effective-only spend clause; a digest persisted before pricing shipped
      // falls back to its old list-cost clause inside the helper.
      costClause={digest ? digestCostClause(digest) : null}
      onDismiss={onDismiss}
      onOpen={onOpen}
    />
  );
}
