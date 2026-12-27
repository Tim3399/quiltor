import { describe, expect, it } from "vitest";
import { minimalChange, throughChange } from "./minimalChange";

const apply = (text: string, change: ReturnType<typeof minimalChange>) =>
  text.slice(0, change.from) + change.insert + text.slice(change.to);

describe("minimalChange (T-177)", () => {
  it.each([
    ["Eins.", "Eins. Zwei."],
    ["Eins. Zwei.", "Eins."],
    ["Hafen", "Hafen"],
    ["", "Neu"],
    ["Alt", ""],
    ["aXb", "aYb"],
    ["abab", "ab"],
    ["😀 Hafen", "😃 Hafen"],
    ["Hafen 😀", "Hafen 😃"],
    ["x😀y", "x😀😀y"],
  ])("turns %j into %j and nothing more", (current, next) => {
    const change = minimalChange(current, next);
    expect(apply(current, change)).toBe(next);
    expect(change.to - change.from).toBeLessThanOrEqual(current.length);
  });

  it("touches only the edited range", () => {
    expect(minimalChange("Eins. Zwei.", "Eins. Drei.")).toEqual({ from: 6, to: 8, insert: "Dr" });
  });

  it("never splits a surrogate pair", () => {
    const change = minimalChange("😀", "😃");
    expect(change).toEqual({ from: 0, to: 2, insert: "😃" });
  });
});

describe("minimalChange at a caret (T-455)", () => {
  it.each([
    // [text, text afterwards, caret, from, to, insert]
    ["ababab", "abab", 2, 0, 2, ""],
    ["ababab", "abab", 4, 2, 4, ""],
    ["ababab", "abab", 1, 4, 6, ""],
    ["abab", "ababab", 2, 2, 2, "ab"],
    ["abcdab", "abcd", 4, 4, 6, ""],
    ["nnn", "nnnn", 0, 0, 0, "n"],
    ["Eins. Zwei.", "Eins. Drei.", 0, 6, 8, "Dr"],
    ["Eins. Zwei.", "Eins.", 3, 5, 11, ""],
    ["😀😀😀", "😀😀", 2, 0, 2, ""],
    ["😀😀", "😀😀😀", 1, 4, 4, "😀"],
  ])("turns %j into %j with the caret at %i", (current, next, caret, from, to, insert) => {
    const change = minimalChange(current, next, caret);
    expect(change).toEqual({ from, to, insert });
    expect(apply(current, change)).toBe(next);
  });
});

describe("throughChange", () => {
  it.each([
    ["before the change", 3, { from: 5, to: 9, insert: "" }, 3],
    ["at its start", 5, { from: 5, to: 9, insert: "neu" }, 8],
    ["where something comes in", 5, { from: 5, to: 5, insert: "neu" }, 8],
    ["in what goes", 7, { from: 5, to: 9, insert: "" }, 5],
    ["in what becomes another passage", 7, { from: 5, to: 9, insert: "länger als" }, 7],
    ["at its end", 9, { from: 5, to: 9, insert: "neu" }, 8],
    ["behind it", 12, { from: 5, to: 9, insert: "" }, 8],
  ])("leads a caret %s", (_where, at, change, expected) => {
    expect(throughChange(at, change)).toBe(expected);
  });
});
