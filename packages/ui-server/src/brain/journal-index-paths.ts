/** Pure index-family path constants shared by journal-store and native-journal-policy. */
import {
  EMBEDDING_LOCK_FAMILY,
  INDEX_DIR,
  INDEX_FAMILY,
} from "@schlessera/brain-common/internal/index-location";

/**
 * The exact journal-relative paths of the index database, its SQLite sidecars
 * and the embeddings lock database beside it (#2903), in the brain root.
 */
export const INDEX_FAMILY_PATHS: readonly string[] = [
  ...INDEX_FAMILY,
  ...EMBEDDING_LOCK_FAMILY,
].map((name) => `${INDEX_DIR}/${name}`);
const indexFamilyPaths = new Set(INDEX_FAMILY_PATHS);

/**
 * Maintenance publication stages each changed file as `.maintenance-<uuid>`
 * beside its target, then renames it over the target (`prepareNativeWorkerOutput`,
 * `packages/host-runtime/src/server/worker-native-output.ts`). Inside the index
 * directory such a copy is an index refresh in progress. As a SQLite GLOB.
 */
const hex = (count: number) => "[0-9a-f]".repeat(count);
export const INDEX_PUBLICATION_COPY = `${INDEX_DIR}/.maintenance-${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`;
const publicationCopy = new RegExp(`^${INDEX_PUBLICATION_COPY.replaceAll(".", "\\.")}$`, "u");

/**
 * The brain root's disposable index family (#2873): the database, its SQLite
 * sidecars, the embeddings lock database and its sidecars (#2903) and an index
 * publication copy, by exact journal-relative path.
 */
export function journalMetadataOnlyPath(path: string): boolean {
  return indexFamilyPaths.has(path) || publicationCopy.test(path);
}
