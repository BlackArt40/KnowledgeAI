// ---------------------------------------------------------------------------
// Password hash format (sync, Node crypto).
//
// `session.ts` hashes with Web Crypto (`crypto.subtle`, async) because it runs
// in the request path. Seed scripts cannot use it: `prisma/seed.ts` runs as a
// standalone tsx process in the bootstrap `migrate` container, and importing
// session.ts pulls `getAuthSecret()` - which refuses to load in production
// without AUTH_SECRET. Hence a small sync twin that produces the **same**
// string format:
//
//   pbkdf2$<iterations>$<base64url salt>$<base64url derived key>
//
// (PBKDF2-SHA256, 16-byte salt, 32-byte key.) `session.test.ts` asserts that
// hashes produced here verify with `verifyPassword`, so the two cannot drift.
//
// Why it matters: `pnpm db:audit-legacy` treats any non-`pbkdf2$` hash as a
// legacy row that blocks deleting the old unsalted-SHA-256 branch. Seed used
// to write exactly that legacy format, so a freshly seeded database could
// never satisfy its own retirement criterion.
// ---------------------------------------------------------------------------

import { pbkdf2Sync, randomBytes } from "node:crypto";

export const PBKDF2_ITERATIONS = 100_000;

/** Hash a password in the same format as `session.hashPassword` (sync). */
export function hashPasswordSync(password: string): string {
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, 32, "sha256");
  return `pbkdf2$${PBKDF2_ITERATIONS}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}
