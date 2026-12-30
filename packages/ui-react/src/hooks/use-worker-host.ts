import { useEffect, useRef } from "react";

import { useRootStore } from "../root-context.js";
import { activeChat, anyStreaming } from "../stores/chat-state.js";
import { useCapabilityReport } from "./use-capability-report.js";

/**
 * What the server last found about running agent workers on its host
 * (#1632), from the same `/api/status` answer as the capability report
 * (#3139). Beyond the shared reads, it is read again when a turn was refused
 * for the host, and when any turn ends while the host is known to be
 * unavailable (a fixed host lets that turn run, and the server re-records it).
 *
 * The answer is a report, not a gate. Nothing here stops a send: the server
 * probes the host before every turn and refuses with the same requirement.
 */
export function useWorkerHostStatus() {
  const { workerHost: status, report, checking, check, read } = useCapabilityReport();
  const streaming = useRootStore("chat", anyStreaming);
  const refused = useRootStore(
    "chat",
    (s) => activeChat(s).messages.at(-1)?.failure?.errorClass === "worker_host_unsupported",
  );
  const unavailable = status?.ordinary?.available === false;

  useEffect(() => {
    if (refused) read();
  }, [read, refused]);
  const wasStreaming = useRef(streaming);
  useEffect(() => {
    if (wasStreaming.current && !streaming && unavailable) read();
    wasStreaming.current = streaming;
  }, [read, streaming, unavailable]);

  // Only a trusted local brain runs turns without the ordinary worker (#3137).
  // Everywhere else the last worker check decides alone (#1632): the report is
  // evidence from its own time, and never a reason to hide a refusal.
  const turns = report?.capabilities?.find((entry) => entry.id === "agent_turns")?.availability;
  const turnsRun = report?.mode === "local_trusted" && turns === "available";
  // A local refusal is never about the sandbox: the report has its reason and remedy (#3140).
  const reported =
    (report?.mode === "local_trusted" || report?.mode === "local_pre_trust") &&
    turns === "unavailable";
  return { status, blocked: unavailable && !turnsRun, reported, checking, check };
}
