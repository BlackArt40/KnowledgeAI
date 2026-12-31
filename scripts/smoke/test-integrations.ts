// Acceptance verification: Widget-only integrations on mainline.
//   1. Embeddable widget assets served and self-contained (kai-widget.js + demo.html)
//   2. API key (chat:read scope) drives POST /api/chat SSE stream end-to-end
//   3. Retired bot endpoints are removed from mainline (404)
// Run: npx tsx scripts/smoke/test-integrations.ts (against BASE_URL / default :3000).

import { resolveSmokeBase } from "./lib/base-url";
import { DEMO_PASSWORD } from "./lib/demo";

const BASE = resolveSmokeBase();

async function main() {
  let failures = 0;
  function check(name: string, cond: boolean, detail = "") {
    console.log(`${cond ? "✅" : "❌"} ${name}${cond ? "" : " " + detail}`);
    if (!cond) failures++;
  }

  const req = async (method: string, path: string, opts: { token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${BASE}${path}`, {
      method, headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    let data: any = null;
    try { data = await res.json(); } catch {}
    return { status: res.status, data };
  };

  const widget = await fetch(`${BASE}/widget/kai-widget.js`);
  const widgetText = await widget.text();
  check("widget.js: 200", widget.status === 200, `status=${widget.status}`);
  check("widget.js: has KnowledgeAIWidget.init", widgetText.includes("KnowledgeAIWidget.init"));
  check("widget.js: self-contained (no static imports)", !/import\s|require\(|from\s+["']/.test(widgetText));
  const demo = await fetch(`${BASE}/widget/demo.html`);
  check("widget demo.html: 200", demo.status === 200, `status=${demo.status}`);

  const login = await req("POST", "/api/auth/login", {
    body: { email: "owner@knowledgeai.dev", password: DEMO_PASSWORD },
  });
  const token = login.data?.token;
  check("login: owner token", !!token);
  const kbs = await req("GET", "/api/knowledge-base", { token });
  const kbId = kbs.data?.kbs?.[0]?.id;
  check("setup: kbId", !!kbId);

  const keyRes = await req("POST", "/api/api-keys", {
    token,
    body: { name: "widget-smoke-key", scopes: ["chat:read"] },
  });
  const keySecret = keyRes.data?.key?.secret;
  const keyId = keyRes.data?.key?.id;
  check("api key: created chat:read key", keyRes.status === 201 && !!keySecret, `status=${keyRes.status}`);

  if (keySecret && kbId) {
    const chatRes = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: { Authorization: `Bearer ${keySecret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kbId, query: "Hello widget" }),
    });
    const chatText = await chatRes.text();
    check("widget path: API key SSE chat completes", chatRes.status === 200 && chatText.includes('"type":"done"'), `status=${chatRes.status}`);
  }
  if (keyId) await req("DELETE", `/api/api-keys/${keyId}`, { token });

  const botGone = await req("POST", "/api/integrations/bot", { token, body: { platform: "test", kbId } });
  check("bots moved off mainline: /api/integrations/bot returns 404", botGone.status === 404, `status=${botGone.status}`);

  if (failures) {
    console.error(`test-integrations failed: ${failures} check(s)`);
    process.exit(1);
  }
  console.log("test-integrations: all checks passed");
}

main().catch((e) => { console.error(e); process.exit(1); });
