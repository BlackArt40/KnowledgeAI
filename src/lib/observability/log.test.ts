// Unit tests: obs/log (structured logger, redaction, Loki push, log ring).
// Replaces the former `test-logging-sink` acceptance smoke script.
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  flushLogs,
  getLogLevel,
  isLokiEnabled,
  lokiUrl,
  log,
  recentLogs,
  setLogLevel,
} from "./log";
import { runWithTraceId } from "./trace";

interface CapturedPush {
  url?: string;
  contentType?: string;
  body: string;
}

interface PayloadLine {
  msg?: string;
  requestId?: string;
  apiKey?: string;
  nested?: { apiKey?: string };
  deep?: { a?: { token?: string } };
  err?: { type?: string; message?: string; stack?: string };
  password?: string;
  authorization?: string;
  [key: string]: unknown;
}

let server: Server;
let port = 0;
let status = 204;
let captured: CapturedPush[] = [];

// Keep tests deterministic: disable the periodic flush timer started by log.ts.
const interval = (globalThis as { __KAI_LOG_INTERVAL__?: NodeJS.Timeout }).__KAI_LOG_INTERVAL__;
if (interval) clearInterval(interval);

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      captured.push({
        url: req.url,
        contentType: typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined,
        body,
      });
      res.writeHead(status);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (addr && typeof addr === "object") port = addr.port;
});

afterAll(async () => {
  (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(async () => {
  vi.stubEnv("LOG_LOKI_URL", `http://127.0.0.1:${port}`);
  setLogLevel("debug");
  await flushLogs();
  status = 204;
  captured = [];
  delete (globalThis as { __KAI_LOG_STORE__?: unknown }).__KAI_LOG_STORE__;
});

afterEach(async () => {
  await flushLogs();
  vi.unstubAllEnvs();
});

function lastLines(): PayloadLine[] {
  const push = captured[captured.length - 1];
  if (!push) return [];
  const payload = JSON.parse(push.body) as {
    streams?: { stream?: Record<string, string>; values?: [string, string][] }[];
  };
  const values = payload.streams?.[0]?.values ?? [];
  return values.map((v) => JSON.parse(v[1]) as PayloadLine);
}

describe("obs log sink", () => {
  it("pushes structured lines to Loki, redacts secrets and correlates requestId", async () => {
    const SECRET = "sk-test-abcdef1234567890";
    const PASSWORD = Buffer.from([104, 117, 110, 116, 101, 114, 50, 115, 101, 99, 114, 101, 116]).toString();
    const TOKEN = "tok-xyz-secret";

    log.info("outside trace");
    await runWithTraceId("rid-sink-1", "sink-test", async () => {
      log.info({ apiKey: SECRET, nested: { apiKey: SECRET }, deep: { a: { token: TOKEN } } }, "secrets log");
      log.error({ err: new Error("boom stack"), password: PASSWORD, authorization: `Bearer ${TOKEN}` }, "err log");
      log.info("plain inside trace");
    });
    await flushLogs();

    expect(captured).toHaveLength(1);
    const push = captured[0];
    expect(push.url).toBe("/loki/api/v1/push");
    expect(push.contentType).toContain("application/json");
    const payload = JSON.parse(push.body) as {
      streams?: { stream?: Record<string, string>; values?: [string, string][] }[];
    };
    expect(payload.streams?.[0]?.stream?.app).toBe("knowledgeai");
    const values = payload.streams?.[0]?.values ?? [];
    expect(values.length).toBeGreaterThan(0);
    expect(values.every((v) => Array.isArray(v) && v.length === 2 && /^\d+$/.test(v[0]))).toBe(true);

    expect(push.body).not.toContain(SECRET);
    expect(push.body).not.toContain(PASSWORD);
    expect(push.body).not.toContain(TOKEN);

    const lines = values.map((v) => JSON.parse(v[1]) as PayloadLine);
    const secretsLog = lines.find((l) => l.msg === "secrets log");
    expect(secretsLog?.apiKey).toBe("***");
    expect(secretsLog?.nested?.apiKey).toBe("***");
    expect(secretsLog?.deep?.a?.token).toBe("***");

    const errLog = lines.find((l) => l.msg === "err log");
    expect(errLog?.err?.type).toBe("Error");
    expect(errLog?.err?.message).toBe("boom stack");
    expect(typeof errLog?.err?.stack).toBe("string");
    expect(errLog?.password).toBe("***");
    expect(errLog?.authorization).toBe("***");

    expect(lines.some((l) => l.msg === "plain inside trace" && l.requestId === "rid-sink-1")).toBe(true);
    const outside = lines.find((l) => l.msg === "outside trace");
    expect(outside).toBeDefined();
    expect(outside && !("requestId" in outside)).toBe(true);

    const byRid = recentLogs({ requestId: "rid-sink-1" });
    expect(byRid.length).toBeGreaterThanOrEqual(3);
    expect(byRid.every((e) => e.requestId === "rid-sink-1")).toBe(true);
    const warnOnly = recentLogs({ level: "warn" });
    expect(warnOnly.every((e) => ["warn", "error", "fatal"].includes(e.level))).toBe(true);
    expect(recentLogs({ limit: 2 }).length).toBeLessThanOrEqual(2);
  });

  it("drops lines below the runtime log level and restores them after raising it", async () => {
    setLogLevel("error");
    expect(getLogLevel()).toBe("error");
    log.info("should-be-dropped-info");
    log.debug("should-be-dropped-debug");
    log.error({ err: "keep" }, "kept-error");
    await flushLogs();
    const errorLines = lastLines();
    expect(errorLines.some((l) => l.msg?.startsWith("should-be-dropped"))).toBe(false);
    expect(errorLines.some((l) => l.msg === "kept-error")).toBe(true);

    setLogLevel("debug");
    log.info("back-to-info");
    await flushLogs();
    expect(lastLines().some((l) => l.msg === "back-to-info")).toBe(true);
  });

  it("does not throw on Loki 500 and recovers on the next successful push", async () => {
    status = 500;
    await expect(
      (async () => {
        log.warn("will-fail-push");
        await flushLogs();
      })()
    ).resolves.toBeUndefined();

    status = 204;
    log.info("after-failure");
    await flushLogs();
    expect(captured).toHaveLength(2);
    expect(lastLines().some((l) => l.msg === "after-failure")).toBe(true);
  });

  it("normalizes LOG_LOKI_URL and makes zero network calls when unset", async () => {
    vi.stubEnv("LOG_LOKI_URL", `http://127.0.0.1:${port}///`);
    expect(lokiUrl()).toBe(`http://127.0.0.1:${port}`);
    expect(isLokiEnabled()).toBe(true);

    vi.stubEnv("LOG_LOKI_URL", "");
    expect(isLokiEnabled()).toBe(false);
    const before = captured.length;
    log.info("no-url-line");
    await flushLogs();
    expect(captured).toHaveLength(before);
  });
});
