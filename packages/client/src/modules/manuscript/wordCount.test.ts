import { describe, expect, it } from "vitest";
import { standardPages, wordCount } from "./wordCount";

describe("wordCount", () => {
  it("counts words regardless of whitespace", () => {
    expect(wordCount("  Eins\n zwei   drei ")).toBe(3);
  });
  it("handles empty text correctly", () => {
    expect(wordCount("   ")).toBe(0);
  });
});

describe("standardPages", () => {
  it("writes its one decimal the way the interface language does, without grouping", () => {
    expect(standardPages(1234, "de")).toBe("4,9");
    expect(standardPages(1234, "en")).toBe("4.9");
    expect(standardPages(500_000, "de")).toBe("2000,0");
    expect(standardPages(0, "en")).toBe("0.0");
  });
});
