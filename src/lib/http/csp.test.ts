import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import nextConfig from "../../../next.config";

describe("production Content-Security-Policy", () => {
  it("is emitted by headers() with strict directives and no unsafe-eval", async () => {
    expect(typeof nextConfig.headers).toBe("function");
    const groups = await nextConfig.headers!();
    const allHeaders = groups.flatMap((group) => group.headers);
    const cspHeader = allHeaders.find((h) => h.key === "Content-Security-Policy");
    expect(cspHeader).toBeDefined();
    const csp = cspHeader!.value;

    const directives = new Map(
      csp.split(";").map((part) => {
        const [name, ...rest] = part.trim().split(/\s+/);
        return [name, rest] as const;
      })
    );

    expect(directives.get("default-src")).toEqual(["'self'"]);
    expect(directives.get("script-src")).toEqual(["'self'", "'unsafe-inline'"]);
    expect(csp).not.toContain("unsafe-eval");
    expect(directives.get("connect-src")).toEqual(["'self'"]);
    expect(directives.get("worker-src")).toEqual(["'self'", "blob:"]);
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("frame-ancestors")).toEqual(["'none'"]);
    expect(directives.get("base-uri")).toEqual(["'self'"]);
    expect(directives.get("form-action")).toEqual(["'self'"]);
    expect(allHeaders.find((h) => h.key === "X-Frame-Options")?.value).toBe("DENY");
  });

  it("matches the Vite preview CSP so dev preview and prod enforce the same policy", async () => {
    const viteConfig = readFileSync(resolve(__dirname, "../../../frontend/vite.config.ts"), "utf8");
    const match = viteConfig.match(/"Content-Security-Policy":\s*\n\s*"([^"]+)"/);
    expect(match).not.toBeNull();
    const groups = await nextConfig.headers!();
    const prodCsp = groups
      .flatMap((group) => group.headers)
      .find((h) => h.key === "Content-Security-Policy")!.value;
    expect(match![1]).toBe(prodCsp);
  });
});
