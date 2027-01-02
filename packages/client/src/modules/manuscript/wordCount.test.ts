import { readFileSync } from "node:fs";
import { join } from "node:path";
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

describe("wordCount, the vectors shared with the server (T-295)", () => {
  const { vectors } = JSON.parse(
    readFileSync(join(process.cwd(), "contracts", "fixtures", "word-count.v1.json"), "utf8"),
  ) as { vectors: { name: string; text: string; words: number }[] };

  it.each(vectors)("$name", ({ text, words }) => {
    expect(wordCount(text)).toBe(words);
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
