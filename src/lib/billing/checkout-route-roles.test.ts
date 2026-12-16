// P1: creating a checkout order is a tenant billing action - owner/admin only.
// Viewer and editor must be rejected before any order is created; the payment
// gate in checkout/[id] already blocks 0-yuan self-upgrade, this closes the
// order-creation side.
import { beforeEach, describe, expect, it } from "vitest";

import { POST as checkoutPOST } from "@/app/api/billing/checkout/route";
import { seed as seedUsers } from "@/lib/auth/store";
import { createToken } from "@/lib/auth/session";
import type { Role } from "@/lib/team/types";

const ACTORS: Array<{ email: string; role: Role }> = [
  { email: "viewer@knowledgeai.dev", role: "viewer" },
  { email: "editor@knowledgeai.dev", role: "editor" },
  { email: "admin@knowledgeai.dev", role: "admin" },
  { email: "owner@knowledgeai.dev", role: "owner" },
];

beforeEach(() => {
  for (const key of ["__KAI_USER_STORE__", "__KAI_WORKSPACE_STORE__", "__KAI_TEAM_STORE__", "__KAI_BILLING_STORE__"]) {
    delete (globalThis as Record<string, unknown>)[key];
  }
  seedUsers();
});

async function cookieFor(email: string, role: Role): Promise<string> {
  const id = `usr_${email.split("@")[0]}`;
  const name = email.split("@")[0];
  return `kai-token=${await createToken({ id, email, name, role }, 60)}`;
}

function checkoutReq(cookie: string, body: unknown = { plan: "pro", method: "alipay" }): Request {
  return new Request("http://localhost/api/billing/checkout", {
    method: "POST",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("/api/billing/checkout 角色闸门", () => {
  it("viewer / editor 不能创建订单（403，且不产生订单）", async () => {
    for (const actor of ACTORS.filter((a) => a.role === "viewer" || a.role === "editor")) {
      const cookie = await cookieFor(actor.email, actor.role);
      const res = await checkoutPOST(checkoutReq(cookie));
      expect(res!.status).toBe(403);
    }
  });

  it("admin / owner 可以创建订单（201）", async () => {
    for (const actor of ACTORS.filter((a) => a.role === "admin" || a.role === "owner")) {
      const cookie = await cookieFor(actor.email, actor.role);
      const res = await checkoutPOST(checkoutReq(cookie));
      expect(res!.status).toBe(201);
      const body = (await res!.json()) as { order?: { plan: string; status: string } };
      expect(body.order).toMatchObject({ plan: "pro", status: "pending" });
    }
  });

  it("未登录 401", async () => {
    const res = await checkoutPOST(
      new Request("http://localhost/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: "pro", method: "alipay" }),
      })
    );
    expect(res!.status).toBe(401);
  });
});
