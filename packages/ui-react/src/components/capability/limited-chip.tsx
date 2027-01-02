import type { CSSProperties } from "react";
import { Button } from "@schlessera/brain-ui-kit";

import { useCapabilityReport } from "../../hooks/use-capability-report.js";
import { useMediaQuery } from "../../hooks/use-media-query.js";
import { useSystemLink } from "../../hooks/use-system-link.js";
import { limitedChip } from "../../lib/capability-copy.js";

/** The rail takes over from the phone headers here (D22), so one chip shows at a time. */
const RAIL_QUERY = "(min-width: 480px)";
/** One name for the chip wherever it is drawn: Back focuses whichever one shows. */
export const LIMITED_LINK = "limited";

/** Whether the server reports the brain as limited, and the chip's accessible name. */
export function useLimited(): { name: string } | null {
  const { report, failure, receivedAt } = useCapabilityReport();
  return limitedChip(report, failure ? receivedAt : null);
}

/**
 * The phone's LIMITED chip (#3139), in the header of every primary
 * destination: Chat, Sessions, Actions, Files and Graph. It appears only when
 * the server's report says so, and opens Settings › System. It is static, and
 * it grants, retries and switches nothing. From `tablet:` the rail draws it.
 */
export function LimitedChip({ style }: { style?: CSSProperties }) {
  const rail = useMediaQuery(RAIL_QUERY);
  const limited = useLimited();
  const link = useSystemLink(LIMITED_LINK, "heading");
  if (rail || !limited) return null;
  return (
    <span
      {...link.holder}
      data-limited-chip=""
      className="flex flex-none rounded-[10px] bg-surface"
      style={style}
    >
      <Button
        label="LIMITED"
        ariaLabel={limited.name}
        icon="attention"
        tone="suggest"
        size="sm"
        block={false}
        reach
        onClick={link.open}
      />
    </span>
  );
}
