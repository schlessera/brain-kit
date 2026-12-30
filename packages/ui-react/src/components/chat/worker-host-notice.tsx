import { Button, Callout, UnreadableFoldersNotice } from "@schlessera/brain-ui-kit";

import { useWorkerHostStatus } from "../../hooks/use-worker-host.js";
import { ROOT_SERVER_DOCS_URL, WORKER_HOST_DOCS_URL } from "../../lib/host-docs.js";
import { CapabilityNotice } from "../capability/capability-notice.js";
import { ProseLink } from "./prose-link.js";

interface WorkerHostNoticeViewProps {
  /** The probe's named requirement, as a refused turn names it. */
  requirement: string;
  checking: boolean;
  onCheck: () => void;
}

/**
 * The standing notice above the composer while the server's host cannot run
 * agent turns (#1632). It names what the host lacks, links the fix and offers
 * a re-check. The composer stays usable: a turn sent anyway is refused by the
 * server with the same requirement.
 */
function WorkerHostNoticeView({ requirement, checking, onCheck }: WorkerHostNoticeViewProps) {
  return (
    <div className="mb-2 flex items-start gap-2" role="status" data-worker-host-notice="">
      <div className="min-w-0 flex-1">
        <Callout tone="amber" variant="boxed" icon="attention">
          <strong className="font-semibold text-foreground">
            This server can't run agent turns.
          </strong>{" "}
          Its host lacks what the agent sandbox needs:{" "}
          <span data-worker-host-requirement="">{requirement}</span>.{" "}
          <ProseLink href={WORKER_HOST_DOCS_URL}>Fix the host</ProseLink>
        </Callout>
      </div>
      <Button
        label={checking ? "Checking…" : "Check again"}
        tone="quiet"
        size="sm"
        block={false}
        disabled={checking}
        reach
        onClick={onCheck}
      />
    </div>
  );
}

/**
 * The standing notice while the server runs as root (#1638). Turns still run,
 * so it only says what an agent turn can reach and links the fix. There is
 * nothing to re-check: only restarting the server as another user clears it.
 */
function RootServerNoticeView() {
  return (
    <div className="mb-2" role="status" data-root-server-notice="">
      <Callout tone="amber" variant="boxed" icon="attention">
        <strong className="font-semibold text-foreground">This server runs as root.</strong> Agent
        turns can read root-owned files and connect to root-owned and abstract Unix sockets on its
        host. <ProseLink href={ROOT_SERVER_DOCS_URL}>Run it as a non-root user</ProseLink>
      </Callout>
    </div>
  );
}

/**
 * The host notices: one while the latest probe says the ordinary worker
 * cannot run (a local server's own report says why instead), one while the server runs as root, and one while the latest
 * maintenance run skipped folders the server cannot read (#5700).
 */
export function WorkerHostNotice() {
  const { status, blocked, reported, checking, check } = useWorkerHostStatus();
  const ordinary = status?.ordinary;
  return (
    <>
      {blocked && !reported && ordinary && !ordinary.available ? (
        <WorkerHostNoticeView
          requirement={ordinary.requirement}
          checking={checking}
          onCheck={check}
        />
      ) : (
        <CapabilityNotice
          id="agent_turns"
          text="Agent turns aren't available here."
          className="mb-2"
        />
      )}
      {status?.rootServer && <RootServerNoticeView />}
      {status?.unreadableSubtrees && (
        <div className="mb-2">
          <UnreadableFoldersNotice
            paths={status.unreadableSubtrees.paths}
            more={status.unreadableSubtrees.more}
          />
        </div>
      )}
    </>
  );
}
