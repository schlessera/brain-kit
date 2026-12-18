/** Pure build-revision token parser, decoupled from config/env.ts for write workers. */

/** Optional host build token. Invalid input is unknown, never guessed. */
export function parseBuildRevision(raw: string | undefined): string | undefined {
  return raw !== undefined && /^[A-Za-z0-9._+-]{1,64}$/.test(raw) ? raw : undefined;
}
