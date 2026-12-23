// Unit tests: obs/errors (error ring + zero-dependency Sentry envelope).
// Replaces the former `test-sentry` acceptance smoke script.
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildEnvelope,
  buildSentryEvent,
  listErrors,
  parseDsn,
  reportError,
  sendToSentry,
  type SentryDsn,
  type SentryEvent,
} from "./errors";

interface Captured {
  url?: string;
  auth?: string;
  contentType?: string;
  body: string;
}

let server: Server;
let port = 0;
let status = 200;
let captured: Captured[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      captured.push({
        url: req.url,
        auth: typeof req.headers["x-sentry-auth"] === "string" ? req.headers["x-sentry-auth"] : undefined,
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

beforeEach(() => {
  status = 200;
  captured = [];
  vi.stubEnv("SENTRY_DSN", "");
  delete (globalThis as { __KAI_ERROR_STORE__?: unknown }).__KAI_ERROR_STORE__;
});

afterEach(() => {
  vi.unstubAllEnvs();
  delete (globalThis as { __KAI_ERROR_STORE__?: unknown }).__KAI_ERROR_STORE__;
});

const localDsn = () => `http://localkey@127.0.0.1:${port}/999`;

describe("parseDsn", () => {
  it("parses protocol / publicKey / host / projectId", () => {
    const dsn = parseDsn("https://abc123def@o123456.ingest.sentry.io/4500000000000000");
    expect(dsn).toMatchObject({
      host: "o123456.ingest.sentry.io",
      publicKey: "abc123def",
      projectId: "4500000000000000",
      protocol: "https",
    });
  });

  it("returns null for invalid or incomplete DSNs", () => {
    expect(parseDsn("not-a-url")).toBeNull();
    expect(parseDsn("https://o1.sentry.io/123")).toBeNull();
  });
});

describe("Sentry event + envelope", () => {
  it("builds node/client events with platform, 32-hex event id and parsed stack frames", () => {
    const event = buildSentryEvent({
      id: "err_test",
      message: "boom",
      stack: "Error: boom\n    at main (file:///app/route.ts:12:5)",
      source: "server",
      createdAt: Date.now(),
    });
    expect(event.platform).toBe("node");
    expect(event.event_id).toMatch(/^[0-9a-f]{32}$/);
    expect(event.exception?.values[0].value).toBe("Error: boom");
    expect(event.exception?.values[0].stacktrace?.frames.some((f) => f.filename.includes("route.ts"))).toBe(true);

    const clientEvent = buildSentryEvent({
      id: "err2",
      message: "ui boom",
      source: "client",
      createdAt: Date.now(),
    });
    expect(clientEvent.platform).toBe("javascript");
  });

  it("serializes the envelope as header + event JSON lines carrying the dsn", () => {
    const dsn = parseDsn("https://abc123def@o123456.ingest.sentry.io/4500000000000000") as SentryDsn;
    const event = buildSentryEvent({
      id: "err_test",
      message: "boom",
      source: "server",
      createdAt: Date.now(),
    });
    const [headerLine, eventLine] = buildEnvelope(event, dsn).split("\n");
    const header = JSON.parse(headerLine) as { dsn?: string; event_id?: string };
    const payload = JSON.parse(eventLine) as SentryEvent;
    expect(headerLine).toBeTruthy();
    expect(eventLine).toBeTruthy();
    expect(header.dsn).toContain("4500000000000000");
    expect(header.event_id).toBe(event.event_id);
    expect(payload.platform).toBe("node");
  });
});

describe("sendToSentry", () => {
  it("POSTs the envelope to a local receiver with X-Sentry-Auth", async () => {
    const event = buildSentryEvent({
      id: "err_test",
      message: "boom",
      stack: "Error: boom\n    at main (file:///app/route.ts:12:5)",
      source: "server",
      createdAt: Date.now(),
    });
    await expect(sendToSentry(event, localDsn())).resolves.toBe(true);
    expect(captured).toHaveLength(1);
    const got = captured[0];
    expect(got.url).toBe("/api/999/envelope/");
    expect(got.auth).toMatch(/sentry_version=7/);
    expect(got.auth).toMatch(/sentry_key=localkey/);
    expect(got.contentType).toBe("application/x-sentry-envelope");
    const recvEvent = JSON.parse(got.body.split("\n")[1] ?? "{}") as SentryEvent;
    expect(recvEvent.event_id).toBe(event.event_id);
    expect(recvEvent.exception?.values[0].value).toBe("Error: boom");
  });

  it("treats HTTP 429 as accepted", async () => {
    status = 429;
    const event = buildSentryEvent({ id: "err_rl", message: "rate", source: "server", createdAt: Date.now() });
    await expect(sendToSentry(event, localDsn())).resolves.toBe(true);
  });

  it("returns false without sending when no DSN is configured or the DSN is invalid", async () => {
    const event = buildSentryEvent({ id: "err_no", message: "no dsn", source: "server", createdAt: Date.now() });
    await expect(sendToSentry(event)).resolves.toBe(false);
    await expect(sendToSentry(event, "not-a-dsn")).resolves.toBe(false);
    expect(captured).toHaveLength(0);
  });
});

describe("reportError ring", () => {
  it("records errors, exposes them newest-first via listErrors, and keeps metadata", () => {
    const err = reportError(new Error("local ring error"), { source: "test", context: "ctx", tags: { k: "v" } });
    expect(err.message).toBe("local ring error");
    expect(err.source).toBe("test");
    expect(err.context).toBe("ctx");
    expect(err.tags).toEqual({ k: "v" });
    expect(listErrors(10).some((e) => e.id === err.id)).toBe(true);

    const second = reportError("string error");
    expect(second.message).toBe("string error");
    expect(listErrors(10)[0].id).toBe(second.id);
  });
});
