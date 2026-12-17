/**
 * The ordinary message that carries a list, rank or form answer when it can no
 * longer answer its question: a reopened card's reask, and `Copy answer` /
 * `Send as message` on a closed or expired one (#910).
 */
import type {
  AskUserFormSpec,
  AskUserListSpec,
  AskUserRankSpec,
} from "@schlessera/brain-ui-sdk/protocol";

/**
 * The composer message a reopened list sends: the prompt, then one line per
 * item that got an answer (and any note), then the ones left open.
 */
export function listReaskMessage(
  list: Pick<AskUserListSpec, "prompt" | "items">,
  answers: Record<string, string>,
  notes: Record<string, string> = {},
): string {
  const lines = [`Answering “${list.prompt}”:`];
  const skipped: string[] = [];
  for (const item of list.items) {
    const note = notes[item.id] ? ` (${notes[item.id]})` : "";
    if (Object.hasOwn(answers, item.id)) lines.push(`- ${item.label}: ${answers[item.id]}${note}`);
    else skipped.push(`${item.label}${note}`);
  }
  if (skipped.length) lines.push(`Skipped: ${skipped.join(", ")}`);
  return lines.join("\n");
}

export function rankReaskMessage(
  rank: Pick<AskUserRankSpec, "prompt" | "items" | "cutoff">,
  order: string[],
): string {
  const labels = new Map(rank.items.map((item) => [item.id, item.label]));
  return [
    `Answering “${rank.prompt}”:`,
    ...order.map((id, index) => `${index + 1}. ${labels.get(id)}`),
    ...(rank.cutoff ? [`Only the top ${rank.cutoff} matter.`] : []),
  ].join("\n");
}

export function formReaskMessage(form: Pick<AskUserFormSpec, "prompt">, result: unknown): string {
  return `Answering “${form.prompt}”: ${JSON.stringify(result)}`;
}
