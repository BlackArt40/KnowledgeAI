// Shared HTTP / SSE helpers for tests/integration/*.test.ts.
// These tests exercise a running server over real HTTP (no in-process imports).

export const BASE = (process.env.KAI_TEST_BASE || "http://localhost:3000").replace(/\/+$/, "");

export interface LoginResult {
  token: string;
  cookie: string;
  email: string;
}

let defaultCookie: string | null = null;

/** Log in with a demo account. Pass cookie to api() to use a specific session. */
export async function login(
  email = "owner@knowledgeai.dev",
  password = "password123",
): Promise<LoginResult> {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const data = (await res.json().catch(() => ({}))) as { token?: string };
  if (!res.ok || !data.token) {
    throw new Error(`登录失败 ${email}: status=${res.status} body=${JSON.stringify(data)}`);
  }
  return { token: data.token, cookie: `kai-token=${data.token}`, email };
}

export function setDefaultCookie(cookie: string): void {
  defaultCookie = cookie;
}

export function rawApi(path: string, opts: RequestInit = {}): Promise<Response> {
  return fetch(`${BASE}${path}`, opts);
}

export function api(path: string, opts: RequestInit = {}, cookie?: string): Promise<Response> {
  const headers = new Headers(opts.headers);
  const effectiveCookie = cookie ?? defaultCookie;
  if (effectiveCookie && !headers.has("Cookie")) headers.set("Cookie", effectiveCookie);
  return fetch(`${BASE}${path}`, { ...opts, headers });
}

export interface JsonResponse<T> {
  status: number;
  data: T;
  headers: Headers;
}

export async function req<T = Record<string, unknown>>(
  method: string,
  path: string,
  body?: unknown,
  opts: { cookie?: string; headers?: Record<string, string> } = {},
): Promise<JsonResponse<T>> {
  const headers = new Headers(opts.headers);
  if (body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const res = await api(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, opts.cookie);
  const text = await res.text();
  let data: unknown = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return { status: res.status, data: data as T, headers: res.headers };
}

export interface SseFrame {
  type?: string;
  [key: string]: unknown;
}

/** Parse `data: <json>` frames from an SSE payload, ignoring `: ping` heartbeats. */
export function parseSse(text: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (!data) continue;
    try {
      frames.push(JSON.parse(data) as SseFrame);
    } catch {
      // Ignore non-JSON data frames; tests assert on parsed JSON frames.
    }
  }
  return frames;
}

export async function postSse(
  path: string,
  body: unknown,
  opts: { cookie?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; contentType: string | null; text: string; frames: SseFrame[] }> {
  const headers = new Headers(opts.headers);
  headers.set("Content-Type", "application/json");
  const res = await api(path, { method: "POST", headers, body: JSON.stringify(body) }, opts.cookie);
  const text = await res.text();
  return { status: res.status, contentType: res.headers.get("content-type"), text, frames: parseSse(text) };
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
