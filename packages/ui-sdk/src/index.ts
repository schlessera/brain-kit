/**
 * @schlessera/brain-ui-sdk — the chat-UI contract layer.
 *
 * - ./protocol       : the wire protocol (compatibility contract)
 * - ./http           : HTTP payload types shared by server and client
 * - ./tool-contracts : names, schemas and briefs of the bridge tools
 * - ./server         : AgentBackend / SpeechProvider seams + transcript store
 * - ./client         : tool-renderer + AsrClient registries (React peer)
 *
 * The root exports the environment and module-settings descriptors. Protocol and
 * tool-contract names come from their own entries only (#2529).
 */
export { ENV_VARS } from "./config/env-vars.js";
export type {
  ModuleSettingsField,
  ModuleSettingsOption,
  ModuleSettingsSnapshot,
  ModuleSettingsFailure,
  ContentRendererDeclaration,
  ConfiguredModule,
  ModuleSettingsMigrationPreview,
} from "./module-settings.js";
