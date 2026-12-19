// Compatibility surface (P1-3): the shared (Redis) jti revocation store now
// lives in @/lib/jti-blacklist alongside the local Map. Extracted out of the
// auth module so security/store.ts can revoke tokens without importing auth
// (removes the security ↔ auth module cycle). Existing imports keep working.
export {
  jtiStoreDegradation,
  sharedRevokeJti,
  sharedIsJtiRevoked,
  __setJtiRedisForTest,
  __resetJtiStateForTest,
  type JtiRedisClient,
} from "@/lib/jti-blacklist";
