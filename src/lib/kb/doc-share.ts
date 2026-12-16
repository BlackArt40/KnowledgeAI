// ---------------------------------------------------------------------------
// Document share links (P4-2): time-limited public access to a single
// document. Mirrors the Agent report share pattern (src/lib/agent/store.ts
// ShareConfig): expiry / password / view limit, 410/401/403 error codes.
// One active link per document; revoking removes it entirely.
// ---------------------------------------------------------------------------

import crypto from "crypto";
import { getDocument } from "./store";
import { hashSharePassword, verifySharePassword } from "@/lib/security/share-password";
import { persistDocShare, deleteDocShareFromDb } from "@/lib/db/persist";

export interface DocShare {
  token: string;
  docId: string;
  createdBy: string;
  createdAt: number;
  expiresAt?: number;   // epoch ms; undefined = never expires
  passwordHash?: string; // L-2: PBKDF2+salt (see share-password.ts); undefined = no password
  maxViews?: number;    // undefined = unlimited
  views: number;
}

type Store = Map<string, DocShare>;
const g = globalThis as unknown as { __KAI_DOC_SHARE_STORE__?: Store };

function store(): Store {
  if (!g.__KAI_DOC_SHARE_STORE__) g.__KAI_DOC_SHARE_STORE__ = new Map();
  return g.__KAI_DOC_SHARE_STORE__;
}

function genToken(): string {
  return "sh_" + crypto.randomBytes(12).toString("hex");
}

// L-2: hash/verify moved to src/lib/security/share-password.ts (PBKDF2+salt).
// Re-exported so existing call sites keep their imports.
export { hashSharePassword, verifySharePassword };

/** Create (or replace) the share link of a document - one per document. */
export function createDocShare(input: {
  docId: string;
  createdBy: string;
  expiresAt?: number;
  password?: string;
  maxViews?: number;
}): DocShare {
  const s = store();
  for (const [token, sh] of s) {
    if (sh.docId === input.docId) s.delete(token); // replace existing
  }
  const share: DocShare = {
    token: genToken(),
    docId: input.docId,
    createdBy: input.createdBy,
    createdAt: Date.now(),
    expiresAt: input.expiresAt,
    passwordHash: input.password ? hashSharePassword(input.password) : undefined,
    maxViews: input.maxViews,
    views: 0,
  };
  s.set(share.token, share);
  // 2026-12-16: 落库（此前只挂进程内 Map，重启后所有公开链接失效）。
  void persistDocShare(share);
  return share;
}

function getDocShare(token: string): DocShare | undefined {
  return store().get(token);
}

export function getDocShareByDoc(docId: string): DocShare | undefined {
  for (const sh of store().values()) {
    if (sh.docId === docId) return sh;
  }
  return undefined;
}

export function revokeDocShare(token: string): boolean {
  const ok = store().delete(token);
  void deleteDocShareFromDb(token);
  return ok;
}

export function revokeDocShareByDoc(docId: string): boolean {
  const s = store();
  for (const [token, sh] of s) {
    if (sh.docId === docId) {
      s.delete(token);
      void deleteDocShareFromDb(token);
      return true;
    }
  }
  return false;
}

export type ShareCheckResult =
  | { ok: true; share: DocShare; doc: NonNullable<ReturnType<typeof getDocument>> }
  | { ok: false; status: 401 | 403 | 404 | 410; code: "needPassword" | "expired" | "exhausted" | "notFound" };

/** Validate a share token (public endpoint): not-found / expired / password
 *  / view-limit. Successful checks count the view (like Agent share views). */
export function checkDocShare(token: string, password?: string): ShareCheckResult {
  const share = getDocShare(token);
  if (!share) return { ok: false, status: 404, code: "notFound" };
  if (share.expiresAt && Date.now() > share.expiresAt) {
    return { ok: false, status: 410, code: "expired" };
  }
  if (share.passwordHash) {
    if (!password || !verifySharePassword(password, share.passwordHash)) {
      return { ok: false, status: 401, code: "needPassword" };
    }
  }
  if (share.maxViews !== undefined && share.views >= share.maxViews) {
    return { ok: false, status: 403, code: "exhausted" };
  }
  const doc = getDocument(share.docId);
  if (!doc) return { ok: false, status: 404, code: "notFound" };
  share.views += 1;
  // 次数预算必须跨重启保留（与 Agent 报告 shareConfig 的 views 同语义）。
  void persistDocShare(share);
  return { ok: true, share, doc };
}
