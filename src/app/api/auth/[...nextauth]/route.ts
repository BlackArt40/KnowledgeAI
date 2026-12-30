// Auth.js v5 route handlers (OAuth signin/callback/providers/etc).
// The provider dance lives under /api/auth/* (signin, callback, csrf,
// providers). Its session cookie is a 10-minute handshake relay cleared by
// oauth/bridge; the app's /api/auth/login (password) and /api/auth/me
// (kai-token) routes stay the single source of truth for user sessions.
import { handlers } from "@/lib/auth/authjs";

export const { GET, POST } = handlers;
