import {
  createJevClient as core,
  JEV_ENDPOINT,
  type FetchLike,
} from "../packages/core/src/lib/jev";
import { createJevClient as server } from "../packages/ui-server/src/classification/jev-client";
import { sha256 } from "./catalog";
import { incomplete, reserve, type Cell, type Receipt, type Sample } from "./matrix";

// This is the #919 transport comparison. It cannot certify a task-specific score.
const questions = {
  choice: {
    type: "choice",
    instructions: "Where is Odysseus sailing?",
    criteria: { home: "Ithaca", away: "Elsewhere" },
  },
  noul: { type: "noul", instructions: "Is the destination Ithaca?" },
} as const;
const state = { voyage: "On 2026-07-12 Odysseus sets sail for Ithaca." };
const tokens = (x: unknown) =>
  typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : null;
export const probeFixture = { questions, state };
export type Request = {
  client: "core" | "server";
  caseId: string;
  body: {
    state: Record<string, unknown>;
    questions: Record<
      string,
      | { type: "choice"; instructions: string; criteria: Record<string, string> }
      | { type: "noul"; instructions: string }
    >;
  };
};
export function probe(
  cell: Cell,
  signal: AbortSignal,
  env: Record<string, string | undefined>,
  send: FetchLike,
) {
  const requests: Request[] = [];
  for (const client of ["core", "server"] as const)
    for (const question of ["choice", "noul"] as const)
      requests.push({
        client,
        caseId: "voyage-" + question,
        body: { state, questions: { voyage: questions[question] } },
      });
  return measure(cell, signal, env, send, requests);
}
export async function measure(
  cell: Cell,
  signal: AbortSignal,
  env: Record<string, string | undefined>,
  send: FetchLike,
  requests: Request[],
  dry = false,
): Promise<Receipt> {
  const { target, issue } = cell;
  const apiKey = dry ? "offline-fixture" : env[target.credentialEnv]?.trim();
  if (!apiKey) return incomplete("Missing target credential", "unavailable");
  if (cell.effort !== "default") return incomplete("Classifier effort unsupported", "unavailable");
  const endpoint = new URL(target.endpoint);
  const typesafe =
    target.provider === "typesafe" &&
    target.endpoint === JEV_ENDPOINT &&
    target.credentialEnv === "TYPESAFE_API_KEY" &&
    target.model === "jev-1.13.0";
  const workers =
    target.provider === "workers-ai" &&
    endpoint.origin === "https://api.cloudflare.com" &&
    /^\/client\/v4\/accounts\/[a-zA-Z0-9]+\/ai\/run\//.test(endpoint.pathname) &&
    target.credentialEnv === "CLOUDFLARE_API_TOKEN" &&
    ["clef", "clef-flash"].includes(target.model);
  if (
    (!typesafe && !workers) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    return incomplete("Unsupported target", "unavailable");
  const ledger = env.EVAL_USAGE_FILE;
  if (
    !dry &&
    (!ledger ||
      !target.maxAttemptUsd ||
      env.EVAL_AUTHORIZED_ISSUE !== String(issue) ||
      !env.EVAL_AUTHORIZED_MODELS?.split(",").includes(target.model))
  )
    return incomplete("Missing authorization or reservation bound", "unavailable");
  const samples: Sample[] = [];
  for (const { client, caseId, body } of requests) {
    const asked = Object.values(body.questions);
    const question = asked.length === 1 ? asked[0].type : "bundle";
    let physicalRequests = 0,
      reason: string | null = null;
    let inputTokens: number | null = null,
      outputTokens: number | null = null,
      answeredModel: string | null = null;
    const transport: FetchLike = async (url, init) => {
      if (signal.aborted || init.signal?.aborted) throw Error("cancelled");
      try {
        if (!dry) reserve(ledger!, issue, target.model, target.maxAttemptUsd!);
      } catch {
        reason = "Cumulative allowance unavailable or exceeded";
        throw Error(reason);
      }
      physicalRequests++;
      const response = await send(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.any([signal, ...(init.signal ? [init.signal] : [])]),
      });
      if (response.status === 402) reason = "usage limit or active overage";
      if (response.ok) {
        const json = await response
          .clone()
          .json()
          .catch(() => null);
        answeredModel = typeof json?.model === "string" ? json.model : null;
        // A retry without usage cannot be priced as a free request.
        if (physicalRequests === 1) {
          inputTokens = tokens(json?.usage?.input_tokens);
          outputTokens = tokens(json?.usage?.output_tokens);
        }
      }
      return response;
    };
    const options = {
      apiKey,
      endpoint: target.endpoint,
      fetch: transport,
      timeoutMs: cell.timeoutMs,
    };
    const request = { model: target.model, ...body };
    const result =
      client === "core"
        ? await core(options).ask(request)
        : await server({
            ...options,
            production: issue === 4090 && Object.hasOwn(body.questions, "verdict"),
          }).classify(request);

    const outcome =
      result.outcome === "answered" &&
      (!answeredModel ||
        Object.entries(body.questions).some(([id, q]) => result.answers?.[id]?.type !== q.type))
        ? "bad_response"
        : result.outcome;
    samples.push({
      client,
      caseId,
      requestSha: sha256(JSON.stringify(request)),
      answers: result.answers,
      question,
      outcome,
      answeredModel,
      inputTokens,
      outputTokens,
      physicalRequests,
      latencyMs: result.durationMs,
    });
    if (reason || signal.aborted || outcome !== "answered")
      return { ...incomplete(reason ?? (signal.aborted ? "cancelled" : outcome)), samples };
  }
  return { samples, observedEffort: null, status: "complete", reason: null, runIds: [] };
}
