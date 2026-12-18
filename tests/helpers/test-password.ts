/**
 * Fast real Argon2id password hashing for test fixtures.
 *
 * Production auth still hashes and verifies with default Argon2id parameters
 * (covered by `auth.test.ts`, `auth-entry-points.test.ts`, and
 * `passkeys.test.ts`). Non-auth-policy tests only need a valid Argon2id PHC
 * string so `Bun.password.verify()` runs real Argon2id verification without
 * burning ~90–180 ms of CPU per call on default 64 MiB memory cost.
 */
const TEST_ARGON2ID_OPTIONS = {
  algorithm: "argon2id",
  memoryCost: 4096,
  timeCost: 1,
} as const;

const cachedHashes = new Map<string, string>();

export async function testPasswordHash(password: string): Promise<string> {
  const cached = cachedHashes.get(password);
  if (cached !== undefined) return cached;
  const hash = await Bun.password.hash(password, TEST_ARGON2ID_OPTIONS);
  cachedHashes.set(password, hash);
  return hash;
}

export function testPasswordHashSync(password: string): string {
  const cached = cachedHashes.get(password);
  if (cached !== undefined) return cached;
  const hash = Bun.password.hashSync(password, TEST_ARGON2ID_OPTIONS);
  cachedHashes.set(password, hash);
  return hash;
}
