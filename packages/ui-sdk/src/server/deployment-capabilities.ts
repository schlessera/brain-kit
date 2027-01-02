/**
 * A per-deployment bridge capability (#6503): external compute, Apify, the
 * host GitHub tools, Gmail with Calendar, and scheduled tasks (#916). An
 * interactive session carries one's tools and brief only when the deployment
 * configured it at the session's creation, and keeps that choice for the
 * session's life.
 *
 * @experimental Part of the `AgentBackend` seam.
 */
export type DeploymentCapability = "compute" | "apify" | "github" | "google" | "schedules";
/** Every {@link DeploymentCapability}, in roster order. @experimental Part of the `AgentBackend` seam. */
export const DEPLOYMENT_CAPABILITIES: readonly DeploymentCapability[] = Object.freeze([
  "compute",
  "apify",
  "github",
  "google",
  "schedules",
]);
/**
 * What a session carries when nothing names its set: one retained before the
 * set existed, or a host that omits `configuredCapabilities`. Fixed at the
 * four capabilities that existed then, so a capability added later never
 * enters the roster of a session that was opened without it.
 *
 * @experimental Part of the `AgentBackend` seam.
 */
export const UNNAMED_DEPLOYMENT_CAPABILITIES: readonly DeploymentCapability[] = Object.freeze([
  "compute",
  "apify",
  "github",
  "google",
]);
