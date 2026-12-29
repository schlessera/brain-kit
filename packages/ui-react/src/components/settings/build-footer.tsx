import { TextButton } from "@schlessera/brain-ui-kit";

import { buildCopy, type HostBuild } from "../../lib/build-identity.js";
import { CLIENT_RELEASE } from "../../lib/stats/software.js";
import { useBrainUiRoot } from "../../root-context.js";

/**
 * Which build this tab runs and which one the host runs (#1721). When the two
 * differ it says so and offers the reload D31 asks for, without claiming
 * which of them is newer: commits do not order.
 */
export function BuildFooter({ host }: { host: HostBuild }) {
  const root = useBrainUiRoot();
  const copy = buildCopy({ release: CLIENT_RELEASE, sourceCommit: root.config.sourceCommit }, host);
  return (
    <div
      data-build-footer
      className="min-w-0 font-mono text-[11px] leading-5 text-muted-foreground [overflow-wrap:anywhere]"
    >
      <p>
        <span className="inline-block">{copy.tab}</span>{" "}
        <span className="inline-block">· {copy.host}</span>
      </p>
      {copy.differs ? (
        <p role="status" className="mt-2 text-warning">
          This tab and the host run different builds.{" "}
          <TextButton inline label="Reload" onClick={() => window.location.reload()} />
        </p>
      ) : null}
    </div>
  );
}
