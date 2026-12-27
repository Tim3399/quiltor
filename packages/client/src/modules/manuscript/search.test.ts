import { describe, expect, it } from "vitest";
import { manuscriptSearchMatches, textSearchRanges } from "./search";

describe("manuscript text search", () => {
  it("finds every literal occurrence without caring about case", () => {
    expect(textSearchRanges("Nebel, nebel. NEBEL", "nebel.")).toEqual([{ from: 7, to: 13 }]);
  });

  it("keeps document coordinates while collecting matches across chapters", () => {
    expect(
      manuscriptSearchMatches(
        [
          { id: "c1", title: "Eins", body: "Tor Tor", note: "" },
          { id: "c2", title: "Zwei", body: "Am Tor", note: "" },
        ],
        "Tor",
      ),
    ).toEqual([
      { chapterId: "c1", from: 0, to: 3 },
      { chapterId: "c1", from: 4, to: 7 },
      { chapterId: "c2", from: 3, to: 6 },
    ]);
  });

  it("searches exactly what was typed when asked to", () => {
    expect(textSearchRanges("Herr Kern, Herrn", "Herr ")).toHaveLength(2);
    expect(textSearchRanges("Herr Kern, Herrn", "Herr ", { exact: true })).toEqual([
      { from: 0, to: 5 },
    ]);
    expect(textSearchRanges("eins  zwei", "  ", { exact: true })).toEqual([{ from: 4, to: 6 }]);
  });

  it("minds the case when asked to", () => {
    expect(textSearchRanges("Tor, tor", "tor", { matchCase: true })).toEqual([{ from: 5, to: 8 }]);
  });

  it("takes umlauts as letters of a word", () => {
    const options = { wholeWord: true };
    expect(textSearchRanges("Tor Türe Tür", "Tür", options)).toEqual([{ from: 9, to: 12 }]);
    expect(textSearchRanges("überall All", "all", options)).toEqual([{ from: 8, to: 11 }]);
    expect(textSearchRanges("Fuß Fu", "fu", options)).toEqual([{ from: 4, to: 6 }]);
  });

  it("reads an umlaut in either spelling, and counts in the text as it is", () => {
    const apart = "a\u0308hnlich a";
    const options = { exact: true, wholeWord: true };
    expect(textSearchRanges(apart, "a", options)).toEqual([{ from: 9, to: 10 }]);
    expect(textSearchRanges(apart, "a", { exact: true })).toEqual([{ from: 9, to: 10 }]);
    expect(textSearchRanges(apart, "Ähnlich", options)).toEqual([{ from: 0, to: 8 }]);
    expect(textSearchRanges("ähnlich", "a\u0308h", { exact: true })).toEqual([{ from: 0, to: 2 }]);
    expect(textSearchRanges("sa\u0308", "s", options)).toEqual([]);
    // The search from the palette knows no options, and finds the same.
    expect(textSearchRanges(apart, " Ähnlich ")).toEqual([{ from: 0, to: 8 }]);
  });

  it("finds a whole word that begins inside a refused one, and ends", () => {
    expect(textSearchRanges("la a a", "a a", { wholeWord: true })).toEqual([{ from: 3, to: 6 }]);
    expect(textSearchRanges("x😀 😀", "😀", { wholeWord: true })).toEqual([{ from: 4, to: 6 }]);
  });

  it("does not ask for whole words where the text ends with a blank", () => {
    expect(textSearchRanges("Herr Kern", "Herr ", { exact: true, wholeWord: true })).toHaveLength(
      1,
    );
  });
});
