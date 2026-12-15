import type { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isUsablePrincipal, resolvePrincipal } from "../db/principals.js";
import { accountScope } from "../middleware/account-partition.js";
import type { AuthMode } from "../middleware/auth.js";

const MAX_LINKS = 100;
const MAX_BYTES = 128 * 1024 * 1024;
const PART_BYTES = 64 * 1024;

export const url = import.meta.url;

export function setup(db: Database, scope: { authMode: AuthMode; brain: string; origin: string }) {
  // Body reads and the writer queue may outlive the session that admitted the request.
  function owner(id: string, now: number) {
    const principal = resolvePrincipal(db, id);
    return (
      principal &&
      isUsablePrincipal(principal, now) &&
      accountScope(principal, scope.authMode) === "owner"
    );
  }

  return {
    publish(principal: string, path: string, bytes: Uint8Array) {
      return db
        .transaction(() => {
          const createdAt = Date.now();
          if (!owner(principal, createdAt)) return "forbidden" as const;
          // Charge the same links the owner can list and revoke, including former hostnames.
          const usage = db
            .query<{ count: number; total: number }, [string]>(
              "SELECT count(*) AS count, coalesce(sum(size), 0) AS total FROM file_links WHERE brain = ?",
            )
            .get(scope.brain)!;
          if (usage.count >= MAX_LINKS || usage.total + bytes.length > MAX_BYTES)
            return "link_limit" as const;

          const id = randomUUID();
          const token = randomBytes(32).toString("base64url");
          db.query(
            `INSERT INTO file_links (id, token, brain, origin, path, size, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(id, token, scope.brain, scope.origin, path, bytes.length, createdAt);
          const insert = db.query(
            "INSERT INTO file_link_parts (link_id, part, bytes, sha256) VALUES (?, ?, ?, ?)",
          );
          // Seal each part of the reviewed bytes so the reader can verify it before sending it.
          for (let offset = 0; offset < bytes.length; offset += PART_BYTES) {
            const part = bytes.subarray(offset, offset + PART_BYTES);
            insert.run(
              id,
              offset / PART_BYTES,
              part,
              createHash("sha256").update(part).digest("hex"),
            );
          }
          return { id, token, path, createdAt };
        })
        .immediate();
    },
    checksumFailure(id: string, part: number, sha256: string, bytes: Uint8Array, at: number) {
      // Only mark the exact part the reader checked. A concurrent revoke or repair wins.
      db.query(
        `UPDATE file_links SET checksum_failed_at = ?
         WHERE id = ? AND brain = ? AND origin = ? AND checksum_failed_at IS NULL
           AND EXISTS (SELECT 1 FROM file_link_parts WHERE link_id = file_links.id
                       AND part = ? AND sha256 = ? AND bytes = ?)`,
      ).run(at, id, scope.brain, scope.origin, part, sha256, bytes);
    },
    revoke(principal: string, id: string) {
      return db
        .transaction(() => {
          if (!owner(principal, Date.now())) return false;
          // A hostname change disables old links but must not prevent the owner reclaiming space.
          db.query("DELETE FROM file_links WHERE id = ? AND brain = ?").run(id, scope.brain);
          return true;
        })
        .immediate();
    },
  };
}
