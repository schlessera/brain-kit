import { brain, day, labels, training, type Item } from "./day";

export const cap = 3;

export function eligible(items: Item[]) {
  const seen = new Set([...brain.saved, ...brain.dismissed]);
  return items.filter(({ source, bulletin }) => {
    const key = bulletin.trim().toLowerCase();
    if (!brain.sources.includes(source) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const words = (text: string) => text.toLowerCase().match(/[a-z]+/g) ?? [];

function literal({ text }: Item) {
  const terms = new Set(words(text));
  return brain.keywords.filter((keyword) => terms.has(keyword)).length;
}

// Multinomial naive Bayes. Equal class priors, add-one smoothing, ignore
// words absent from training. Positive log odds favour showing an item.
const useful = training.useful.flatMap(words);
const noise = training.noise.flatMap(words);
const vocabulary = new Set([...useful, ...noise]);
function likelihood(token: string, bag: string[]) {
  return (1 + bag.filter((word) => word === token).length) / (bag.length + vocabulary.size);
}
function classify({ text }: Item) {
  return words(text).reduce(
    (score, token) =>
      vocabulary.has(token)
        ? score + Math.log(likelihood(token, useful) / likelihood(token, noise))
        : score,
    0,
  );
}

// Authored response to the focus, project, question and candidate texts.
// Higher bands mean a shorter window to act. Includes a deliberate miss
// on a paraphrase. No access to tools, a provider or the scoring key.
const response: Record<string, [band: number, explanation: string]> = {
  A: [0, "Museum only."],
  C: [4, "Inspect the lashings before pushing off."],
  D: [5, "Change exit channel now."],
  G: [3, "Mark the two fires before plotting the crossing."],
  H: [0, "Drill, no diversion."],
  J: [0, "Construction is over."],
  K: [1, "Can contribute after the first watch."],
  L: [2, "Check the bearing before eleven."],
  M: [0, "Already left Troy."],
  N: [0, "No merchant vessel."],
};

export const methods = {
  literal,
  classify,
  agentStub: ({ id }: Item) => response[id]?.[0] ?? 0,
};

export function rank(items: Item[], score: (item: Item) => number) {
  return eligible(items)
    .map((item) => ({ id: item.id, score: score(item) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .map(({ id }) => id);
}

export function measure(ranked: string[], k: number) {
  const shown = ranked.slice(0, k);
  const hits = shown.filter((id) => labels[id]![0]).length;
  return { shown, hits, precision: hits / k };
}

if (import.meta.main) {
  for (const [name, score] of Object.entries(methods)) {
    const ranked = rank(day, score);
    console.log(
      name,
      [1, cap, 5].map((k) => measure(ranked, k)),
    );
  }
}
