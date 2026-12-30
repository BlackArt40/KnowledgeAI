import { describe, expect, it } from "vitest";
import { canSeeNavItem, isPlatformAdminPath, routeGuard } from "./useAppShell";

const ADMIN_NAV = { href: "/admin", roles: ["owner", "admin"] };
const MONITOR_NAV = { href: "/admin/monitoring", roles: ["owner", "admin"] };
const AGENT_NAV = { href: "/agent", roles: ["owner", "admin", "editor"] };
const KEYS_NAV = { href: "/api-keys", roles: ["owner", "admin", "editor"] };

describe("AppShell platform vs workspace role gating", () => {
  it("classifies platform admin paths by boundary-safe prefix", () => {
    expect(isPlatformAdminPath("/admin")).toBe(true);
    expect(isPlatformAdminPath("/admin/monitoring")).toBe(true);
    expect(isPlatformAdminPath("/administrator")).toBe(false);
    expect(isPlatformAdminPath("/agent")).toBe(false);
  });

  it("shows /admin nav for global platform admin even when workspace role is viewer", () => {
    const user = { role: "viewer", platformRole: "admin" };
    expect(canSeeNavItem(ADMIN_NAV, user)).toBe(true);
    expect(canSeeNavItem(MONITOR_NAV, user)).toBe(true);
    // Workspace-scoped nav still uses workspace role.
    expect(canSeeNavItem(AGENT_NAV, user)).toBe(false);
  });

  it("hides /admin nav for workspace owner with non-admin platform role", () => {
    const user = { role: "owner", platformRole: "editor" };
    expect(canSeeNavItem(ADMIN_NAV, user)).toBe(false);
    expect(canSeeNavItem(MONITOR_NAV, user)).toBe(false);
    expect(canSeeNavItem(AGENT_NAV, user)).toBe(true);
    expect(canSeeNavItem(KEYS_NAV, user)).toBe(true);
  });

  it("falls back to workspace role when platformRole is absent (legacy mocks)", () => {
    expect(canSeeNavItem(ADMIN_NAV, { role: "owner" })).toBe(true);
    expect(canSeeNavItem(ADMIN_NAV, { role: "editor" })).toBe(false);
  });

  it("guards routes using platformRole for /admin and role for workspace paths", () => {
    expect(routeGuard("viewer", "/admin", "admin")).toBe(true);
    expect(routeGuard("viewer", "/admin/monitoring", "owner")).toBe(true);
    expect(routeGuard("owner", "/admin", "viewer")).toBe(false);
    expect(routeGuard("owner", "/admin/users", "editor")).toBe(false);
    // Fallback when platformRole undefined
    expect(routeGuard("admin", "/admin")).toBe(true);
    expect(routeGuard("viewer", "/admin")).toBe(false);
    // Workspace routes ignore platformRole and use workspace role
    expect(routeGuard("viewer", "/usage", "owner")).toBe(false);
    expect(routeGuard("editor", "/api-keys", "viewer")).toBe(true);
    expect(routeGuard("viewer", "/api-keys", "owner")).toBe(false);
  });
});
