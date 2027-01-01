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

/** Marks `[` the anchor and `]` the head of a selection, `|` a caret. */
function marked(text: string) {
  const plain = text.replace(/[[\]|]/g, "");
  const at = (mark: string, other: string) =>
    text.slice(0, text.indexOf(mark)).replace(other, "").length;
  const caret = at("|", "|");
  return text.includes("|")
    ? { plain, anchor: caret, head: caret }
    : { plain, anchor: at("[", "]"), head: at("]", "[") };
}

describe("throughChange", () => {
  it.each([
    // A caret
    ["Der| Hafen", "Der| alte Hafen lag"],
    ["Der |Hafen", "Der alte |Hafen"],
    ["Der al|te Hafen", "Der |Hafen"],
    ["Der alte| Hafen", "Der uralte| Hafen"],
    ["Der |alt Hafen", "Der neu| Hafen"],
    ["Der al|te Hafen", "Der kl|eine Hafen"],
    ["Der alte Hafen|.", "Der Hafen|."],
    // A selection: what changes inside belongs to it, what comes in at its edge does not
    ["Der [Hafen]", "Der [Hafen] liegt still"],
    ["Der ]Hafen[", "Der ]Hafen[ liegt still"],
    ["Der [Hafen]", "Der alte [Hafen]"],
    ["[Eins.]\nZwei.", "[Eins.]\nNeu.\nZwei."],
    ["Der [alte] Hafen", "Der [neue] Hafen"],
    ["Der [alte] Hafen", "Der [kleine und graue] Hafen"],
    ["Der [Hafen liegt] still", "Der [Hafen dort liegt] still"],
    ["[Der alte Hafen] liegt", "[Der Hafen] liegt"],
    ["Der alte [Hafen liegt] still", "Der [Hafen liegt] still"],
    // Two changes far apart are one passage: the place keeps its paragraph
    ["Eins a.\nZw|ei b.\nDrei a.", "Eins lang.\nZw|ei b.\nDrei lang."],
    ["Eins a.\n[Zwei] b.\nDrei a.", "Eins lang.\n[Zwei] b.\nDrei lang."],
    ["Eins a.\nZwei b|.\nDrei a.", "Eins lang.\nZw.|\nDrei lang."],
    ["Eins a.\nZw|ei b.\nDrei a.", "Eins lang.|\nNeu.\nZwei b.\nDrei lang."],
    // Never between the halves of an emoji
    ["Der a|lten Hafen", "Der 😀|😀😀 Hafen"],
  ])("leads %j to %j", (from, to) => {
    const { plain: current, ...selection } = marked(from);
    const { plain: next, ...expected } = marked(to);
    const change = minimalChange(current, next, selection.head);
    expect(throughChange(selection, change, current, next)).toEqual(expected);
  });
});
