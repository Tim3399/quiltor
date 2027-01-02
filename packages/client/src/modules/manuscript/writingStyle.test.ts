import { describe, expect, it } from "vitest";
import fixture from "../../../../../contracts/fixtures/writing-style.v1.json";
import type { WritingIssue } from "./model";
import {
  carryFindings,
  findWords,
  GRAMMAR_GROUPS,
  STYLE_CATEGORIES,
  STYLE_OFF_AT_FIRST,
  STYLE_THRESHOLDS,
  STYLE_WORDS,
  styleCategory,
  styleSettings,
  withGroup,
  withStyleWord,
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

  it("start with the few that help in prose, and send the presets shown to the author", () => {
    const { groupsOff, thresholds } = styleSettings({ chapters: [] });
    expect(STYLE_CATEGORIES.filter((name) => !groupsOff.includes(name))).toEqual([
      "longSentence",
      "repeatedWord",
      "phrase",
      "shortSentences",
    ]);
    expect(thresholds).toEqual({
      longSentence: 40,
      fillerWord: 0,
      passive: 0,
      repeatedWord: 1,
      phrase: 0,
    });
  });

  it("are those the author chose once there is a choice, also with none off", () => {
    const chosen = { chapters: [], styleGroupsOff: [], styleThresholds: { passive: 5, rhythm: 3 } };
    expect(styleSettings(chosen)).toEqual({
      groupsOff: [],
      thresholds: { longSentence: 40, fillerWord: 0, passive: 5, repeatedWord: 1, phrase: 0 },
    });
  });

  it("are the same settings again once a rule was switched on and off", () => {
    const first = { chapters: [] };
    const on = { chapters: [], styleGroupsOff: withGroup(STYLE_OFF_AT_FIRST, "passive", true) };
    const off = { chapters: [], styleGroupsOff: withGroup(on.styleGroupsOff, "passive", false) };
    expect(off.styleGroupsOff).not.toEqual(STYLE_OFF_AT_FIRST);
    expect(styleSettings(on)).not.toEqual(styleSettings(first));
    expect(styleSettings(off)).toEqual(styleSettings(first));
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

  it.each([
    ["at its end", "Es war eben so.", "Es war ebenso."],
    ["at its beginning", "Es war so eben.", "Es war soeben."],
    ["by a letter behind it", "Es war eben.", "Es war ebene."],
    ["by a letter before it", "Es war eben.", "Es war neben."],
    ["by a letter outside the basic plane", "Es war eben .", "Es war eben\u{20000}."],
  ])("drops a finding whose word grew %s", (_, before, after) => {
    const from = before.indexOf("eben");
    expect(carryFindings([finding(from, from + 4)], before, after)).toEqual([]);
  });

  it.each([
    ["behind it", "Es war eben, so.", 7],
    ["before it", "Es war «eben so.", 8],
  ])("keeps a finding when only a sign comes %s", (_, after, from) => {
    const moved = { ...finding(7, 11), from, to: from + 4 };
    expect(carryFindings([finding(7, 11)], "Es war eben so.", after)).toEqual([moved]);
  });

  it("keeps the place of a repeated letter typed again", () => {
    const issue = finding(0, 2);
    expect(carryFindings([issue], "aa aa", "aa aaa")).toEqual([issue]);
  });
});

describe("the author's own words", () => {
  const found = (text: string, words: string[]) =>
    findWords(text, words).map(({ from, to }) => `${from}:${text.slice(from, to)}`);

  it("are found as whole words, in any case", () => {
    expect(found("Eben, eben eben. Nebenan ebene «eben» 👍eben", ["eben"])).toEqual([
      "0:Eben",
      "6:eben",
      "11:eben",
      "32:eben",
      "40:eben",
    ]);
    expect(found("Über den Übergang, über", ["über"])).toEqual(["0:Über", "19:über"]);
  });

  it("may have several parts, and the longer one is found first", () => {
    expect(found("eben  noch, eben", ["eben", "eben noch"])).toEqual(["0:eben  noch", "12:eben"]);
  });

  it("are taken as they are written, not as a pattern", () => {
    expect(found("axb a.b (x) C++", ["a.b", "(x)", "C++"])).toEqual(["4:a.b", "8:(x)", "12:C++"]);
    expect(found("Text", [" ", ""])).toEqual([]);
    expect(found("Text", [])).toEqual([]);
    expect(findWords("Text", undefined)).toEqual([]);
  });

  it("stand in one of the two lists only, and once", () => {
    const manuscript = { chapters: [], styleWords: ["Eben", "nun"], styleIgnoredWords: ["ja"] };
    expect(withStyleWord(manuscript, "styleIgnoredWords", " eben ")).toEqual({
      styleIgnoredWords: ["ja", "eben"],
      styleWords: ["nun"],
    });
    expect(withStyleWord(manuscript, "styleWords", "EBEN")).toEqual({});
    expect(withStyleWord(manuscript, "styleWords", "  ")).toEqual({});
    expect(withStyleWord({ chapters: [] }, "styleWords", "nun  ja")).toEqual({
      styleWords: ["nun ja"],
    });
  });

  it("never grow past what the document may hold", () => {
    const full = Array.from({ length: STYLE_WORDS.most }, (_, index) => `wort${index}`);
    const manuscript = { chapters: [], styleWords: full, styleIgnoredWords: ["eben"] };
    expect(withStyleWord(manuscript, "styleWords", "eben")).toEqual({});

    const longest = "a".repeat(100);
    expect(withStyleWord({ chapters: [] }, "styleWords", ` ${longest} `)).toEqual({
      styleWords: [longest],
    });
    expect(withStyleWord({ chapters: [] }, "styleWords", `${longest}b`)).toEqual({});
  });
});
