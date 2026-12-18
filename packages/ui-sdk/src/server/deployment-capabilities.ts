/**
 * A per-deployment bridge capability (#6503): external compute, Apify, the
 * host GitHub tools, and Gmail with Calendar. An interactive session carries
 * one's tools and brief only when the deployment configured it at the
 * session's creation, and keeps that choice for the session's life.
 *
 * @experimental Part of the `AgentBackend` seam.
 */
export type DeploymentCapability = "compute" | "apify" | "github" | "google";
/** Every {@link DeploymentCapability}, in roster order. @experimental Part of the `AgentBackend` seam. */
export const DEPLOYMENT_CAPABILITIES: readonly DeploymentCapability[] = Object.freeze([
  "compute",
  "apify",
  "github",
  "google",
]);
