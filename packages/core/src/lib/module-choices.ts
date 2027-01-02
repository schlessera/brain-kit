import { resolveEnv } from "../config/env.js";
import { createJevClient, type JevChoiceQuestion } from "./jev.js";

/** Only for an explicitly requested classification. No fallback or implicit permission to write. */
export async function askJevChoices(
  model: string,
  state: Record<string, unknown>,
  questions: Record<string, JevChoiceQuestion>,
): Promise<Record<string, string> | null> {
  const client = createJevClient({ apiKey: resolveEnv().typesafeApiKey });
  const result = await client.ask({ model, state, questions });
  if (!result.answers || result.model !== model) return null;
  return Object.fromEntries(
    Object.entries(result.answers).flatMap(([key, answer]) =>
      answer.type === "choice" ? [[key, answer.choice]] : [],
    ),
  );
}
