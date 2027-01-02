import type { CapabilityEntry, CapabilityReport } from "@schlessera/brain-ui-sdk/protocol";

import { explanation } from "../../lib/capability-copy.js";
import { LOCAL_DOCS_URL, WORKER_HOST_DOCS_URL } from "../../lib/host-docs.js";
import { ProseLink } from "../chat/prose-link.js";

/** Why, and the one thing that helps. The guide for this kind of server is a link. */
export function Remedy({
  entry,
  mode,
}: {
  entry: Partial<CapabilityEntry>;
  mode: CapabilityReport["mode"] | undefined;
}) {
  const { reason, remedy } = explanation(entry);
  return (
    <>
      {reason}{" "}
      {entry.remedy !== "see_isolation_guide" ? (
        remedy
      ) : mode === "hosted" ? (
        <ProseLink href={WORKER_HOST_DOCS_URL}>Agent worker guide</ProseLink>
      ) : (
        <ProseLink href={LOCAL_DOCS_URL}>Local development guide</ProseLink>
      )}
    </>
  );
}
