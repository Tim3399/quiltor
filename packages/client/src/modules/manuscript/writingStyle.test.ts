import { describe, expect, it } from "vitest";
import fixture from "../../../../../contracts/fixtures/writing-style.v1.json";
import type { WritingIssue } from "./model";
import {
  carryFindings,
  GRAMMAR_GROUPS,
  STYLE_CATEGORIES,
  STYLE_THRESHOLDS,
  styleCategory,
  withGroup,
} from "./writingStyle";

const finding = (from: number, to: number, category = "fillerWord"): WritingIssue => ({
  id: `${from}-${to}`,
  from,
  to,
  ruleId: "RULE",
  category,
  message: "",
  replacements: [],
  style: true,
});

describe("the categories of the style run", () => {
  it("are those of the server, with the same ranges", () => {
    expect(STYLE_CATEGORIES).toEqual(fixture.categories.map(({ name }) => name));
    for (const { name, threshold } of fixture.categories) {
      const known = STYLE_THRESHOLDS[name as keyof typeof STYLE_THRESHOLDS];
      expect(known && { min: known.min, max: known.max }, name).toEqual(threshold);
      if (known) expect(known.preset).toBeGreaterThanOrEqual(known.min);
    }
  });

  it("stand beside the groups of the grammar check", () => {
    expect(GRAMMAR_GROUPS).toEqual(fixture.grammarGroups);
  });

  it("take in a category of a later server among the others", () => {
    expect(styleCategory(finding(0, 1, "passive"))).toBe("passive");
    expect(styleCategory(finding(0, 1, "rhythm"))).toBe("other");
  });

  it("are switched one by one, and an unknown name stays", () => {
    expect(withGroup(undefined, "passive", false)).toEqual(["passive"]);
    expect(withGroup(["rhythm", "passive"], "passive", false)).toEqual(["rhythm", "passive"]);
    expect(withGroup(["rhythm", "passive"], "passive", true)).toEqual(["rhythm"]);
  });
});

describe("carryFindings", () => {
  const text = "Es war eben so, nun ja.";
  const eben = finding(7, 11);
  const nun = finding(16, 19);
  const places = (after: string) =>
    carryFindings([eben, nun], text, after).map(({ from, to }) => after.slice(from, to));

  it.each([
    ["typed before both", `Ach! ${text}`, ["eben", "nun"]],
    ["typed between them", text.replace("so", "gerade so"), ["eben", "nun"]],
    ["typed behind both", `${text} Und?`, ["eben", "nun"]],
    ["deleted before both", text.slice(3), ["eben", "nun"]],
    ["typed inside the first", text.replace("eben", "ebxen"), ["nun"]],
    ["deleted the first", text.replace("eben ", ""), ["nun"]],
    ["deleted everything", "", []],
    ["unchanged", text, ["eben", "nun"]],
  ])("%s", (_, after, expected) => {
    expect(places(after)).toEqual(expected);
  });

  it("keeps the place of a repeated letter typed again", () => {
    const issue = finding(0, 2);
    expect(carryFindings([issue], "aa aa", "aa aaa")).toEqual([issue]);
  });
});
