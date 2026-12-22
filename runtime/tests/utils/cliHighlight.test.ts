import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.doUnmock("cli-highlight");
  vi.resetModules();
});

describe("getCliHighlightPromise", () => {
  it("colours code and keeps its text", async () => {
    const { getCliHighlightPromise } = await import("../../src/utils/cliHighlight.js");
    const highlighter = await getCliHighlightPromise();
    const theme = { keyword: (text: string) => `[${text}]` };
    expect(highlighter!.highlight("const a = 1", { language: "javascript", theme })).toContain("[const] a = ");
    expect(highlighter!.supportsLanguage("javascript")).toBe(true);
  });

  it("returns code it cannot highlight as it is", async () => {
    vi.doMock("cli-highlight", () => ({
      highlight: () => { throw new RangeError("Maximum call stack size exceeded"); },
      supportsLanguage: () => true,
    }));
    const { applyMarkdown } = await import("../../src/utils/markdown.js");
    const { getCliHighlightPromise } = await import("../../src/utils/cliHighlight.js");
    const highlighter = await getCliHighlightPromise();
    expect(highlighter!.highlight("puts 1", { language: "ruby" })).toBe("puts 1");
    expect(applyMarkdown("```ruby\nputs 1\n```", "dark", highlighter)).toContain("puts 1");
  });
});
