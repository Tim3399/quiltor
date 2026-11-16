import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { editBudget, foldName, nameDistance } from "./entityCompletion";

const fixture = JSON.parse(
  readFileSync(
    join(process.cwd(), "contracts/fixtures/story-world/entity-resolution.v3.json"),
    "utf8",
  ),
) as {
  fold: Array<{ input: string; expected: string }>;
  distance: Array<{ mention: string; candidate: string; budget: number; expected: number }>;
  typoBudget: Array<{ mention: string; candidate: string; matches: boolean }>;
};

describe("entity resolution cross-language contract", () => {
  it("shares spelling folding and conservative typo vectors with Python", () => {
    for (const testCase of fixture.fold) {
      expect(foldName(testCase.input).trim().replace(/\s+/g, " ")).toBe(testCase.expected);
    }
    for (const testCase of fixture.distance) {
      expect(
        nameDistance(foldName(testCase.mention), foldName(testCase.candidate), testCase.budget),
      ).toBe(testCase.expected);
    }
  });

  it("caps the typo budget of long names the way Python does", () => {
    for (const testCase of fixture.typoBudget) {
      const mention = foldName(testCase.mention);
      const budget = editBudget(mention.length);
      const distance = nameDistance(mention, foldName(testCase.candidate), budget);
      expect(distance <= budget, `${testCase.mention} vs ${testCase.candidate}`).toBe(
        testCase.matches,
      );
    }
  });
});
