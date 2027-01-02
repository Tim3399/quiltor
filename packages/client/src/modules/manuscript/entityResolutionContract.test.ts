import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeEntityAliasV1 } from "../../shared";
import { editBudget, entityCompletion, nameDistance } from "./entityCompletion";

const fixture = JSON.parse(
  readFileSync(
    join(process.cwd(), "contracts/fixtures/story-world/entity-resolution.v3.json"),
    "utf8",
  ),
) as {
  fold: Array<{ input: string; expected: string }>;
  distance: Array<{ mention: string; candidate: string; budget: number; expected: number }>;
};

describe("entity resolution cross-language contract", () => {
  it("shares spelling folding and conservative typo vectors with Python", () => {
    for (const testCase of fixture.fold) {
      expect(normalizeEntityAliasV1(testCase.input).trim().replace(/\s+/g, " ")).toBe(
        testCase.expected,
      );
    }
    for (const testCase of fixture.distance) {
      expect(
        nameDistance(
          normalizeEntityAliasV1(testCase.mention),
          normalizeEntityAliasV1(testCase.candidate),
          testCase.budget,
        ),
      ).toBe(testCase.expected);
    }
  });
});

const budgets = JSON.parse(
  readFileSync(
    join(process.cwd(), "contracts/fixtures/story-world/entity-edit-budget.v1.json"),
    "utf8",
  ),
) as {
  budget: Array<{ length: number; budget: number }>;
  names: Array<{ id: string; name: string; mention: string; found: boolean }>;
};

describe("typo budget cross-language contract (T-297)", () => {
  it("gives every length the budget Python gives it", () => {
    for (const testCase of budgets.budget) {
      expect(editBudget(testCase.length), `length ${testCase.length}`).toBe(testCase.budget);
    }
  });

  it("finds and leaves the same long names as Python", () => {
    for (const testCase of budgets.names) {
      const node = { id: "n", x: 0, y: 0, type: "person" as const, name: testCase.name };
      const text = `Sie sah ${testCase.mention}`;
      const match = entityCompletion(text, text.length, [node], []);
      expect(match?.word ?? null, testCase.id).toBe(testCase.found ? testCase.name : null);
    }
  });
});
