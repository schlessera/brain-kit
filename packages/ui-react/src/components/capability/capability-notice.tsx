import type { CapabilityId, CapabilityReason } from "@schlessera/brain-ui-sdk/protocol";
import { Callout, TextButton } from "@schlessera/brain-ui-kit";

import { useCapabilityReport } from "../../hooks/use-capability-report.js";
import { useSystemLink } from "../../hooks/use-system-link.js";
import { Remedy } from "./remedy.js";

/** An account nobody set up is not a capability this server lacks; its own setup hint covers it. */
const NOT_A_LIMIT: ReadonlySet<CapabilityReason> = new Set(["credentials_not_configured"]);

/**
 * One sentence beside a control whose capability the server reports as not
 * available, one remedy, and **Details** (#3139). It explains; it never
 * disables the control. An attempt still reaches the server, which refuses it
 * before any effect.
 *
 * `place` names this notice among several of the same capability, so Back
 * returns to the one that was pressed.
 */
export function CapabilityNotice({
  id,
  text,
  place = "",
  className,
}: {
  id: CapabilityId;
  /** The impact, such as `Undo isn't available here.` */
  text: string;
  place?: string;
  className?: string;
}) {
  const { report } = useCapabilityReport();
  const link = useSystemLink(`details:${id}:${place}`, `capability:${id}`);
  const entry = report?.capabilities?.find((item) => item.id === id);
  if (entry?.availability !== "unavailable") return null;
  if (entry.reason && NOT_A_LIMIT.has(entry.reason)) return null;
  return (
    <div className={className} data-capability-notice={id}>
      <Callout tone="amber" variant="boxed" icon="attention">
        <strong className="font-semibold text-foreground">{text}</strong>{" "}
        <Remedy entry={entry} mode={report?.mode} />{" "}
        <span {...link.holder}>
          <TextButton
            label="Details"
            inline
            ariaLabel={`Details: ${entry.label}`}
            onClick={link.open}
          />
        </span>
      </Callout>
    </div>
  );
}
