import {
  createJevClient as core,
  JEV_ENDPOINT,
  type FetchLike,
} from "../packages/core/src/lib/jev";
import { createJevClient as server } from "../packages/ui-server/src/classification/jev-client";
import { sha256 } from "./catalog";
import { answerMap, incomplete, reserve, type Cell, type Receipt, type Sample } from "./matrix";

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
// Match the shipped core client's probability tolerance for the server path too.
function checkedAnswers(raw: unknown, questions: Request["body"]["questions"]) {
  const parsed = answerMap.safeParse(raw);
  if (!parsed.success || Object.keys(parsed.data).length !== Object.keys(questions).length)
    return null;
  for (const [id, q] of Object.entries(questions)) {
    const a = parsed.data[id];
    if (!a || a.type !== q.type) return null;
    if (a.type === "choice" && q.type === "choice") {
      const keys = Object.keys(q.criteria);
      if (
        !keys.includes(a.choice) ||
        Object.keys(a.probabilities).length !== keys.length ||
        !keys.every((key) => Object.hasOwn(a.probabilities, key)) ||
        Math.abs(Object.values(a.probabilities).reduce((sum, p) => sum + p, 0) - 1) > 0.05
      )
        return null;
    }
  }
  return parsed.data;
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
    target.endpoint === endpoint.origin + endpoint.pathname &&
    /^\/client\/v4\/accounts\/[a-zA-Z0-9]+\/ai\/run\/(clef|clef-flash)$/.test(endpoint.pathname) &&
    endpoint.pathname.endsWith("/" + target.model) &&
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
      !target.price ||
      env.EVAL_AUTHORIZED_ISSUE !== String(issue) ||
      !env.EVAL_AUTHORIZED_MODELS?.split(",").includes(target.model))
  )
    return incomplete("Missing authorization or reservation bound", "unavailable");
  // Neither client can constrain output tokens on the provider. An estimate
  // or a local timeout cannot guarantee that a priced response fits.
  if (!dry && target.price!.outputPerMillion > 0)
    return incomplete("No enforceable output bound", "unavailable");
  const samples: Sample[] = [];
  for (const { client, caseId, body } of requests) {
    const asked = Object.values(body.questions);
    const question = asked.length === 1 ? asked[0].type : "bundle";
    const attempts: Sample["attempts"] = [];
    let reason: string | null = null;
    const transport: FetchLike = async (url, init) => {
      if (reason || signal.aborted || init.signal?.aborted) throw Error("cancelled");
      const price = target.price;
      let settle: ReturnType<typeof reserve> | undefined;
      if (!dry) {
        const inputBound = Math.max(
          Buffer.byteLength(String(init.body)),
          issue === 4090 ? Buffer.byteLength(JSON.stringify(body.state)) + 2000 : 0,
        );
        if ((inputBound * price!.inputPerMillion) / 1e6 > target.maxAttemptUsd!) {
          reason = "Input bound exceeds reservation";
          throw Error(reason);
        }
        try {
          settle = reserve(ledger!, issue, target.model, target.maxAttemptUsd!);
        } catch {
          reason = "Cumulative allowance unavailable or exceeded";
          throw Error(reason);
        }
      }
      const attempt: Sample["attempts"][number] = {
        inputTokens: null,
        outputTokens: null,
        answeredModel: null,
        status: null,
      };
      attempts.push(attempt);
      const response = await send(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.any([signal, ...(init.signal ? [init.signal] : [])]),
      });
      attempt.status = response.status;
      if (response.status === 402) reason = "usage limit or active overage";
      const json = await response
        .clone()
        .json()
        .catch(() => null);
      attempt.answeredModel =
        typeof json?.model === "string" && json.model.trim() ? json.model : null;
      attempt.inputTokens = tokens(json?.usage?.input_tokens);
      attempt.outputTokens = tokens(json?.usage?.output_tokens);
      if (response.ok && !dry && attempt.answeredModel && attempt.answeredModel !== target.model)
        reason = "wrong_model";
      if (settle && price) {
        if (attempt.inputTokens === null && (issue === 4090 || price.inputPerMillion > 0)) {
          reason ??= "Billed input usage unknown";
          throw Error(reason);
        }
        const known = ((attempt.inputTokens ?? 0) * price.inputPerMillion) / 1e6;
        try {
          settle(known);
        } catch {
          reason = "Charge exceeded reservation or reconciliation failed";
          throw Error(reason);
        }
      }
      if (!dry && issue === 4090 && (!response.ok || attempt.inputTokens === null)) {
        reason ??= "Billed input usage unknown";
        throw Error(reason);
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

    const answeredModel = attempts.at(-1)?.answeredModel ?? null;
    const answers =
      answeredModel && !reason ? checkedAnswers(result.answers, body.questions) : null;
    const outcome = result.outcome === "answered" && !answers ? "bad_response" : result.outcome;
    const total = (key: "inputTokens" | "outputTokens") =>
      attempts.length && attempts.every((a) => a[key] !== null)
        ? attempts.reduce((n, a) => n + a[key]!, 0)
        : null;
    samples.push({
      client,
      caseId,
      requestSha: sha256(JSON.stringify(request)),
      answers,
      attempts,
      question,
      outcome,
      answeredModel,
      inputTokens: total("inputTokens"),
      outputTokens: total("outputTokens"),
      physicalRequests: attempts.length,
      latencyMs: result.durationMs,
    });
    if (reason || signal.aborted || outcome !== "answered")
      return { ...incomplete(reason ?? (signal.aborted ? "cancelled" : outcome)), samples };
  }
  return { samples, observedEffort: null, status: "complete", reason: null, runIds: [] };
}
