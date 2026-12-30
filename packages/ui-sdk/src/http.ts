/**
 * HTTP payloads declared once for the server that sends them and the clients
 * that read them (#2533): supported routes (`docs/http-api.md`) and the results
 * of the public client. WebSocket frames and the types they share stay in
 * `./protocol.ts`; payloads only first-party code reads are in
 * `./internal-http.ts`. Types only.
 */

/** One hit of `GET /api/brain/search`. `snippet` marks matches as `>>>term<<<`. */
export interface BrainSearchResult {
  path: string;
  title: string;
  type: string;
  relevance: string;
  /** Comma-separated tags; `null` when the document has none. */
  tags: string | null;
  score: number;
  snippet: string;
}

/** `GET /api/brain/search`. */
export interface BrainSearchResponse {
  results: BrainSearchResult[];
  /** Degraded-mode notices, e.g. vector search unavailable so results are FTS-only. */
  warnings: string[];
}

/**
 * `GET /api/brain/stats`: the `brain stats --json` object, passed through.
 * Restated rather than imported: the SDK may not depend on the optional CLI
 * package, so a type test compares the two.
 * A figure that could not be measured is `null`, never `0`.
 */
export interface BrainStats {
  /** Verdicts computed by core from recorded observations, never classified here. */
  trends?: BrainStatsTrends;
  documents: number;
  byType: Record<string, number>;
  byStatus: Record<string, number>;
  byRelevance: Record<string, number>;
  tags: number;
  links: number;
  brokenLinks: number;
  chunks: number;
  /** Stored vectors; `0` with no vector table, `null` when one could not be counted. */
  embeddings: number | null;
  health: {
    brokenLinkRate: number | null;
    /** `null` when the brain neither embeds nor holds vectors, has no eligible chunks, or the count failed. */
    embeddingCoverage: number | null;
    stale: number;
    orphans: number;
    untagged: number;
    thresholds: { coverageFloor: number; brokenLinkCeiling: number };
  };
  size: {
    corpus: { bytes: number; files: number } | null;
    db: {
      bytes: number | null;
      tables: Record<string, number>;
      vectorSlots: { live: number | null; allocated: number | null };
    };
    freeBytes: number | null;
  };
}

/**
 * `GET /api/brain/stats/history` (additive in 0.40.0): the
 * `brain stats --history --json` object, passed through. The daily snapshots,
 * oldest first, one array per field, so `dates[i]` names `documents[i]`. A
 * slot is `null` where that snapshot has no figure, never `0`. Only the
 * fields the PWA draws are typed; the rest pass through.
 */
export interface BrainStatsHistory {
  trends?: BrainStatsTrends;
  dates: string[];
  documents: (number | null)[];
  health: {
    brokenLinkRate: (number | null)[];
    embeddingCoverage: (number | null)[];
    stale: (number | null)[];
    orphans: (number | null)[];
    untagged: (number | null)[];
  };
}

/** The trend verdicts core computes from recorded history. */
export interface BrainStatsTrends {
  evaluatedAt: string;
  verdicts: BrainStatsTrend[];
}
export interface BrainStatsTrend {
  metric: "embeddingCoverage" | "brokenLinks" | "orphans";
  state: "warning" | "measured-no-warning" | "insufficient" | "stale" | "incomparable";
  baseline: BrainStatsTrendWindow;
  recent: BrainStatsTrendWindow;
  latestAt: string | null;
  change: number | null;
  countChange: number | null;
  relativeChange: number | null;
  rule: {
    minimumSamples: number;
    maximumAgeHours: number;
    minimumChange: number;
    minimumCountChange: number | null;
    minimumRelativeChange: number | null;
    currentThreshold: number | null;
  };
  message: string;
}
export interface BrainStatsTrendWindow {
  start: string;
  end: string;
  dates: string[];
  samples: number;
  median: number | null;
  countMedian: number | null;
  versions: string[];
}

// ============================================================
// Settings payloads the public client returns
//
// Their routes are internal (`docs/http-api.md`), but `BrainApi` in
// `@schlessera/brain-ui-react` resolves to these types, so they are part of
// its supported signatures.
// ============================================================

/**
 * Pricing-table freshness (GET /api/models/pricing). The route is additive: an older server 404s, and
 * callers treat the rejection as "no freshness signal, show nothing".
 */
export interface PricingState {
  enabled: boolean;
  /** When a refresh last succeeded (either source); null when none ever has. */
  fetchedAt: number | null;
  /** The current table is older than the TTL (or was never fetched). */
  stale: boolean;
  /** What the table is served from: remote data (cache included) or the bundled snapshot. */
  source: "remote" | "snapshot";
  /** Last refresh failure, if the current table is served despite one. */
  error?: string;
}

/** Auth status of one configured pi provider. */
export interface PiAuthProviderStatus {
  providerId: string;
  /** Human label for the credential, e.g. "OpenAI (ChatGPT Plus/Pro)". */
  name: string;
  configured: boolean;
  source?: string;
  /** Whether this provider can be signed in through the UI. */
  oauth: boolean;
}

/** One OAuth device-code login flow. */
export interface PiLoginFlow {
  id: string;
  providerId: string;
  status: "pending" | "success" | "error" | "cancelled";
  userCode?: string;
  verificationUri?: string;
  intervalSeconds?: number;
  expiresInSeconds?: number;
  error?: string;
  startedAt: number;
}

/** One managed skill row. */
export interface SkillEntry {
  name: string;
  description: string;
  /** "builtin" = shipped by brain-kit/modules (read-only); "custom" = the user's. */
  source: "builtin" | "custom";
  enabled: boolean;
  warning?: string;
}

/** One skill with its SKILL.md content. */
export interface SkillDetail extends SkillEntry {
  content: string;
  extraFiles: string[];
}

/** Per-skill result of an archive/GitHub install. */
export interface SkillInstallOutcome {
  name: string;
  status: "installed" | "replaced" | "skipped";
  reason?: string;
  files?: number;
}

/** One toggleable web-search provider. */
export interface WebSearchProvider {
  id: string;
  label: string;
  /** In the active chain. */
  enabled: boolean;
  /** Whether this provider accepts an API key. */
  hasKeyField: boolean;
  /** True when a key for it is stored server-side (values never travel). */
  keyConfigured: boolean;
  /** Its key comes from the environment instead — not editable here. */
  keyFromEnv: boolean;
  /** The stored key is a credential command, which the host never runs (#3686). */
  keyIsCommand?: boolean;
  /** True when the provider works without any credential. */
  keyless: boolean;
  /** Qualitative cost note, e.g. "Free tier, rate-limited". */
  costNote: string;
  /** What the provider is good at. */
  blurb: string;
}

/** Web-search configuration for the pi backend's web extension. */
export interface WebSearchConfig {
  /** False when the pi backend is not configured — hide the card. */
  configured: boolean;
  /** The enabled chain, cheapest first. Empty = the extension chooses. */
  order: string[];
  /**
   * Set when a single-provider selection in the config file is overriding the
   * chain (a pre-toggle config, or pi's own /curator command). Until it is
   * cleared, the chain below is not what actually runs.
   */
  overriddenBy: string | null;
  /**
   * Labels of the models these providers reach (the pi profiles). Claude
   * models use Anthropic's own built-in web search and ignore all of this.
   */
  appliesTo: string[];
  providers: WebSearchProvider[];
  /** What the host's web tools do not offer, whatever the config says (#3686). */
  unavailable?: Array<{ id: string; label: string; kind: "deferred" | "excluded" }>;
}
