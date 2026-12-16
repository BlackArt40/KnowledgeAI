// 第 0 批止血：/api/billing/checkout/[id] 是"模拟支付"入口，而它会把工作区套餐
// 直接改写（0 元升级）。这里固定两条闸门：
//   1) 配置校验：真实网关已配置时一律 403（付款成功只能由签名 webhook 确认）；
//   2) 角色校验：套餐是工作区级计费动作，只有 Owner/Admin 能触发。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/billing/checkout/[id]/route";
import { createOrder, getOrder } from "@/lib/billing/store";
import { createToken } from "@/lib/auth/session";
import { findUserByEmail, seed as seedUsers } from "@/lib/auth/store";
import { getDefaultWorkspace } from "@/lib/workspace/store";

const STORE_KEYS = [
  "__KAI_USER_STORE__",
  "__KAI_WORKSPACE_STORE__",
  "__KAI_BILLING_STORE__",
  "__KAI_AUDIT_STORE__",
  "__KAI_REVOKED_JTI__",
] as const;

beforeEach(() => {
  for (const k of STORE_KEYS) delete (globalThis as Record<string, unknown>)[k];
  seedUsers();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function cookieFor(email: string): Promise<string> {
  const u = findUserByEmail(email);
  if (!u) throw new Error(`seed user missing: ${email}`);
  const token = await createToken({ id: u.id, email: u.email, name: u.name, role: u.role }, 60);
  return `kai-token=${token}`;
}

function payRequest(cookie: string, orderId: string): Promise<Response> {
  return POST(
    new Request(`http://localhost/api/billing/checkout/${orderId}`, { method: "POST", headers: { cookie } }),
    { params: Promise.resolve({ id: orderId }) }
  );
}

describe("POST /api/billing/checkout/[id]（模拟支付）", () => {
  it("viewer 不能 0 元升级：403，订单与工作区套餐都不变", async () => {
    const viewer = findUserByEmail("viewer@knowledgeai.dev")!;
    const order = createOrder("enterprise", "alipay", viewer.id);

    const res = await payRequest(await cookieFor("viewer@knowledgeai.dev"), order.id);

    expect(res.status).toBe(403);
    expect(getOrder(order.id)?.status).toBe("pending");
    expect(getDefaultWorkspace().plan).toBe("pro");
  });

  it("editor 同样被拒（套餐只由 Owner/Admin 变更）", async () => {
    const editor = findUserByEmail("editor@knowledgeai.dev")!;
    const order = createOrder("enterprise", "alipay", editor.id);

    const res = await payRequest(await cookieFor("editor@knowledgeai.dev"), order.id);

    expect(res.status).toBe(403);
    expect(getDefaultWorkspace().plan).toBe("pro");
  });

  it("admin 支付成功：订单置为已支付且工作区套餐升级", async () => {
    const admin = findUserByEmail("admin@knowledgeai.dev")!;
    const order = createOrder("enterprise", "alipay", admin.id);

    const res = await payRequest(await cookieFor("admin@knowledgeai.dev"), order.id);

    expect(res.status).toBe(200);
    expect(getOrder(order.id)?.status).toBe("paid");
    expect(getDefaultWorkspace().plan).toBe("enterprise");
  });

  it("配置了真实网关时模拟入口一律 403（真实支付只走签名 webhook）", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_dummy");
    const owner = findUserByEmail("owner@knowledgeai.dev")!;
    const order = createOrder("pro", "alipay", owner.id);

    const res = await payRequest(await cookieFor("owner@knowledgeai.dev"), order.id);

    expect(res.status).toBe(403);
    expect(getOrder(order.id)?.status).toBe("pending");
    expect(getDefaultWorkspace().plan).toBe("pro");
  });
});
