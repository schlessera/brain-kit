/**
 * Policy proposals on a local server (#3136). A policy change is published
 * only inside a journaled window, which needs native checkpoints. The agent's
 * tool stays listed and answers with this refusal, before the proposal is
 * recorded or anyone is asked to approve what could never be written.
 */
import { GOVERNANCE_POLICY_PATH } from "@schlessera/brain-common/internal/governance-policy";
import { CAPABILITY_REMEDIES } from "@schlessera/brain-ui-sdk/protocol";

import { CapabilityUnavailableError } from "../capabilities/resolver.js";

export const refusePolicyChange = () =>
  new CapabilityUnavailableError(
    "undo",
    "snapshot_unavailable",
    "A policy change needs one too. Nothing was proposed or written. " +
      `The owner can edit ${GOVERNANCE_POLICY_PATH} outside this chat. ` +
      `Or: ${CAPABILITY_REMEDIES.use_hosted}`,
  );
