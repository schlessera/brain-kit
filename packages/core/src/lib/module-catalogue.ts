/**
 * The first-party modules a brain can add (#5705). Core cannot depend on the
 * module packages and nothing here may reach the network, so this is a static
 * table. `tests/module-catalogue.test.ts` checks it against every
 * `packages/module-*` package.json, so adding or renaming a module without
 * updating it fails there. Keys are built from short names so the table is
 * not read as an undeclared dependency on those packages
 * (`tests/dependency-edges.test.ts`).
 */
const FIRST_PARTY_TABLE: ReadonlyArray<{ name: string; description: string }> = [
  {
    name: "diagrams",
    description: "Versioned editorial diagrams with accessible client and static SVG renderers",
  },
  {
    name: "finance",
    description: "brain-kit module: client finance — ledgers, accounts-receivable tracking",
  },
  {
    name: "images",
    description:
      "Image generation and editing for brain-kit — routes between OpenAI and Gemini image models by capability, not by preference",
  },
  {
    name: "jobs",
    description: "brain-kit module: job-search pipeline — board scraping, scoring, dedup, triage",
  },
  {
    name: "speaking",
    description: "brain-kit module: speaking — talks, conferences and CFP pipeline",
  },
  {
    name: "travel",
    description: "brain-kit module: journeys, day trips and visited places",
  },
  {
    name: "video",
    description: "Opt-in Gemini video understanding for brain-kit",
  },
];

export const FIRST_PARTY_MODULES: ReadonlyArray<{ key: string; description: string }> =
  FIRST_PARTY_TABLE.map(({ name, description }) => ({
    key: `@schlessera/brain-module-${name}`,
    description,
  }));

interface ModuleCatalogueEntry {
  key: string;
  description: string;
  /** Addressed to the brain's owner: a hosted turn cannot install a package. */
  install: string;
}

/** The owner's install step for one first-party module. */
function moduleInstallHint(key: string): string {
  return `In the brain repository, run \`bun add ${key}\`, then use \`/brain-module\` to configure and enable it.`;
}

/** First-party modules this brain neither declares in package.json nor configures. */
export function moduleCatalogue(known: Iterable<string>): ModuleCatalogueEntry[] {
  const skip = new Set(known);
  return FIRST_PARTY_MODULES.filter(({ key }) => !skip.has(key)).map(({ key, description }) => ({
    key,
    description,
    install: moduleInstallHint(key),
  }));
}
