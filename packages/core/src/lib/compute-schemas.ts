/**
 * Static Zod input schemas and tool names for external compute (#3107).
 * Kept free of runtime service/policy imports so MCP startup registers
 * `brain_compute_*` tools without loading the compute service until first call.
 */
import { userInfo } from "node:os";
import { z } from "zod";

/** The operating-system user this process runs as: the CLI and MCP caller principal. */
export function localPrincipal(): string {
  try {
    const name = userInfo().username;
    if (name) return name;
  } catch {
    /* no passwd entry: fall back to the numeric id */
  }
  return typeof process.getuid === "function" ? `uid:${process.getuid()}` : "local";
}

/** The six MCP tools, in registration order. Registered whatever the config says. */
export const COMPUTE_TOOL_NAMES = [
  "brain_compute_health",
  "brain_compute_plan",
  "brain_compute_run",
  "brain_compute_status",
  "brain_compute_cancel",
  "brain_compute_collect",
] as const;

/** An artifact's byte cap when the caller names none. */
export const DEFAULT_ARTIFACT_MAX_BYTES = 1024 * 1024;

const instanceId = z.string().min(1).max(63);

/** `brain compute health` / `brain_compute_health`. */
export const computeHealthInput = z.strictObject({
  provider: instanceId.optional().describe("One configured instance id; omit for every instance"),
});

/** `brain compute plan|run` / `brain_compute_plan|run`. Strict: no caller, no provider identity, no credential. */
export const computeRequestInput = z.strictObject({
  provider: instanceId.describe(
    "The configured compute instance id (a `compute.providers` key). Required: no instance is a default",
  ),
  argv: z
    .array(z.string().max(8192))
    .min(1)
    .max(256)
    .describe("The command and its arguments, run without a shell"),
  cwd: z
    .string()
    .max(1024)
    .optional()
    .describe("Working directory relative to the staged source root"),
  env: z
    .record(z.string().max(128), z.string().max(8192))
    .refine((env) => Object.keys(env).length <= 64, "at most 64 variables")
    .optional()
    .describe(
      "Non-secret sandbox variables. Credential-shaped names are refused; values are recorded and may be kept by the provider",
    ),
  source: z
    .array(z.string().max(1024))
    .max(1000)
    .optional()
    .describe("Repository-relative files to upload. Nothing else is uploaded"),
  artifacts: z
    .array(
      z.strictObject({
        path: z.string().max(1024).describe("Path relative to the staged source root"),
        max_bytes: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(`Byte cap; default ${DEFAULT_ARTIFACT_MAX_BYTES}`),
      }),
    )
    .max(64)
    .optional()
    .describe("Files to fetch back after the command exits"),
  lease_seconds: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Lease length; default and maximum is the instance's lease.maxSeconds"),
  retain: z
    .boolean()
    .optional()
    .describe(
      "Keep the sandbox's data on release; default is the instance's retainOnRelease. false is always allowed; true only where the instance sets retainOnRelease",
    ),
});

/** `brain compute status|cancel|collect|abandon JOB` / `brain_compute_status|cancel|collect`. */
export const computeJobInput = z.strictObject({
  job: z.string().min(1).max(128).describe("The opaque job id returned by run"),
});

export type ComputeHealthInput = z.infer<typeof computeHealthInput>;
export type ComputeRequestInput = z.infer<typeof computeRequestInput>;
export type ComputeJobInput = z.infer<typeof computeJobInput>;
