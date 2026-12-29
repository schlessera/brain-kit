import { createRequire } from "node:module";

// Check and start the same installation, including the SDK's own platform package.
export const sdkRequire = createRequire(
  createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"),
);
