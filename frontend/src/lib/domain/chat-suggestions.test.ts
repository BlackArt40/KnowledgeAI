// P1-5 unit tests: chat-suggestions (pure helpers extracted from ChatView.vue).
import { describe, expect, it } from "vitest";
import { brandFromHost, docTopic, kbSuggestions, type ChatTFunc } from "./chat-suggestions";

const fakeT: ChatTFunc = (k, vars) => (vars ? `${k}:${Object.values(vars).join(",")}` : k);

describe("docTopic", () => {
  it("file docs drop extension, version suffix and separators", () => {
    expect(docTopic({ name: "deploy-guide_v2.md", type: "md" })).toBe("deploy guide");
    expect(docTopic({ name: "README.md", type: "md" })).toBe("README");
  });

  it("web docs prefer a cleaned name, falling back to the host brand", () => {
    expect(docTopic({ name: "Vue 3 Documentation | Guide", type: "web", url: "https://www.vuejs.org/guide" }))
      .toBe("Vue 3");
    expect(docTopic({ name: "404 Not Found", type: "web", url: "https://www.example.com/x" }))
      .toBe("example");
    expect(docTopic({ name: "https://docs.example.dev/a", type: "web", url: "https://www.example.dev/a" }))
      .toBe("example");
  });
});

describe("brandFromHost", () => {
  it("skips stopwords and www prefix", () => {
    expect(brandFromHost("www.docs.python.org")).toBe("python");
    expect(brandFromHost("api.vuejs.org")).toBe("vuejs");
    expect(brandFromHost("example.com")).toBe("example");
  });
});

describe("kbSuggestions", () => {
  const docs = [
    { name: "deploy.md", type: "md", status: "ready" },
    { name: "deploy_v2.md", type: "md", status: "ready" }, // same topic after cleanup → dedup
    { name: "pricing.pdf", type: "pdf", status: "ready" },
    { name: "pending.md", type: "md", status: "processing" },
  ];

  it("returns [] when nothing is ready", () => {
    expect(kbSuggestions([{ name: "a.md", type: "md", status: "queued" }], "KB", fakeT)).toEqual([]);
  });

  it("dedupes by topic, caps at 4 and cycles templates", () => {
    const res = kbSuggestions(docs, "KB", fakeT);
    expect(res).toEqual([
      "page.chat.whatIsTheMainContentOf:deploy",
      "page.chat.whatAreTheKeyPointsOf:pricing",
    ]);
    const many = Array.from({ length: 6 }, (_, i) => ({
      name: `topic${i}.md`,
      type: "md",
      status: "ready",
    }));
    const capped = kbSuggestions(many, "KB", fakeT);
    expect(capped).toHaveLength(4);
    expect(capped[3]).toBe("page.chat.whatUseCasesIsSuitableFor:topic3");
  });

  it("falls back to a KB-name suggestion when ready docs yield no topic", () => {
    expect(kbSuggestions([{ name: "", type: "md", status: "ready" }], "My KB", fakeT)).toEqual([
      "page.chat.whatDoesTheKnowledgeBaseContain:My KB",
    ]);
  });
});
