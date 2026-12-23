// Unit tests: agent workflow templates (presets, sections, agents, flags).
import { describe, expect, it } from "vitest";
import { getTemplate, TEMPLATES, type TemplateId } from "./templates";

describe("workflow templates", () => {
  it("ships at least 3 presets including competitive/tech-selection/market", () => {
    expect(TEMPLATES.length).toBeGreaterThanOrEqual(3);
    const ids = TEMPLATES.map((t) => t.id);
    expect(ids).toContain("competitive");
    expect(ids).toContain("tech-selection");
    expect(ids).toContain("market");
  });

  it("every template has >=4 sections and 4 agents", () => {
    for (const t of TEMPLATES) {
      expect(t.sections.length).toBeGreaterThanOrEqual(4);
      expect(t.agents).toHaveLength(4);
    }
  });

  it("competitive template enables parallel search and conditional expand", () => {
    const competitive = TEMPLATES.find((t) => t.id === "competitive");
    expect(competitive?.parallelSearch).toBe(true);
    expect(competitive?.conditionalExpand).toBe(true);
  });

  it("getTemplate falls back to default for unknown ids", () => {
    expect(getTemplate("market").id).toBe("market");
    expect(getTemplate("missing" as TemplateId).id).toBe("default");
  });
});
