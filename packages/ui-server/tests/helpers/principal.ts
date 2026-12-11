import type { Database } from "bun:sqlite";
import type { Principal } from "../../src/db/principals";
import type { AuthorizationContext } from "../../src/ws/turns";

export function testPrincipal(id = "test-principal"): Principal {
  return {
    id,
    kind: "owner",
    authMethod: "password",
    label: "Test device",
    credentialId: null,
    createdBy: null,
    createdAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER,
    lastSeenAt: null,
    revokedAt: null,
  };
}

export function testAuthorization(principalId = "test-principal"): AuthorizationContext {
  return {
    principalId,
    expiresAt: Number.MAX_SAFE_INTEGER,
    valid: true,
    retain: () => () => {},
    release: () => {},
  } as unknown as AuthorizationContext;
}

/**
 * Store each id as an owner login in `db`, as two sign-ins of the one owner
 * are (#3963): the host's account rule then holds them as one account, so a
 * turn's frames and cards reach every one of them (#4594). A `testPrincipal`
 * without a row is unknown and matches only itself.
 */
export function seedOwnerLogins(db: Database, ...ids: string[]): void {
  for (const id of ids)
    db.query(
      `INSERT OR IGNORE INTO principals
       (id, kind, auth_method, label, credential_id, created_by, created_at, expires_at)
       VALUES (?, 'owner', 'password', ?, NULL, NULL, 0, ?)`,
    ).run(id, `Test device ${id}`, Number.MAX_SAFE_INTEGER);
}
