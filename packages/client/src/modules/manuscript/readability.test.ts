import { describe, expect, it, vi } from "vitest";
import { countParagraph, createReadability, rate } from "./readability";

const read = (text: string) => createReadability().paragraphs([text])[0];

describe("readability by Flesch-Amstad", () => {
  it("matches the value worked out by hand", () => {
    // 10 words, 1 sentence, 13 syllables: 180 − 10 − 58.5 × 1.3 = 93.95
    const text = "Der alte Hund läuft heute sehr langsam durch den Wald.";
    expect(countParagraph(text)).toEqual({ sentences: 1, words: 10, syllables: 13 });
    expect(read(text)).toEqual({ value: 94, step: "easy" });
  });

  it.each([
    [
      "dialogue",
      "„Komm jetzt!“, rief sie. „Nein“, sagte er leise und blieb stehen.",
      { sentences: 2, words: 11, syllables: 14 },
    ],
    ["a spoken call that goes on", "„Komm!“ rief sie.", { sentences: 1, words: 3, syllables: 3 }],
    [
      "abbreviations and a date",
      "Er kam z. B. am 3. Mai mit Dr. Weiß an. Das war gut.",
      { sentences: 2, words: 14, syllables: 14 },
    ],
    [
      "sentences of one word",
      "Nein. Nie. Niemals. Geh. Jetzt. Sofort. Los. Raus. Weg. Schnell.",
      { sentences: 10, words: 10, syllables: 12 },
    ],
    ["a number, by its digits", "Seit 1984 nicht.", { sentences: 1, words: 3, syllables: 6 }],
    ["umlauts and qu", "Über Öl, Bäume und Quellen.", { sentences: 1, words: 5, syllables: 8 }],
    [
      "dashes, which are no words",
      "Er ging — und kam nie wieder – das war alles.",
      { sentences: 1, words: 9, syllables: 11 },
    ],
    [
      "inner quotation marks",
      "›Komm her.‹ Anna ging zur Tür. ›Bleib.‹ Er blieb noch.",
      { sentences: 4, words: 10, syllables: 11 },
    ],
    ["a decomposed umlaut", "U\u0308ber O\u0308l.", { sentences: 1, words: 2, syllables: 3 }],
    [
      "a number at a sentence's end",
      "Er war erst 17. Die Mutter weinte.",
      { sentences: 2, words: 7, syllables: 10 },
    ],
    [
      "usw. at a sentence's end",
      "Brot, Salz usw. Er ging.",
      { sentences: 2, words: 5, syllables: 5 },
    ],
    ["usw. inside a sentence", "Brot usw. kaufte er.", { sentences: 1, words: 4, syllables: 5 }],
    ["no end mark", "Ein Satz ohne Punkt", { sentences: 1, words: 4, syllables: 5 }],
    ["a scene break", "⁂", { sentences: 0, words: 0, syllables: 0 }],
  ])("counts %s", (_case, text, counts) => {
    expect(countParagraph(text)).toEqual(counts);
  });

  it("gives an empty or very short paragraph no value", () => {
    expect(read("")).toBeUndefined();
    expect(read("Er ging nach Hause und blieb dort bis morgen.")).toBeUndefined();
  });

  it("names three steps and stays between 0 and 100", () => {
    // 20 words in one sentence: 160 − 58.5 × syllables per word.
    const step = (syllables: number) => rate({ sentences: 1, words: 20, syllables });
    expect(step(34)).toEqual({ value: 61, step: "easy" });
    expect(step(36)).toEqual({ value: 55, step: "medium" });
    expect(step(42)).toEqual({ value: 37, step: "hard" });
    expect(step(100)).toEqual({ value: 0, step: "hard" });
    expect(rate({ sentences: 20, words: 20, syllables: 20 })).toEqual({ value: 100, step: "easy" });
  });

  it("takes the chapter as a whole, short paragraphs included", () => {
    // Twice 5 words, 1 sentence, 5 syllables: 180 − 5 − 58.5 = 116.5, shown as 100.
    const reader = createReadability();
    expect(reader.paragraphs(["Er ging und kam."])).toEqual([undefined]);
    expect(reader.chapter("Er ging und sie kam.\n\nEr ging und sie kam.")).toEqual({
      value: 100,
      step: "easy",
    });
  });

  it("counts only the paragraph that changed, in a chapter of 5,000 words", () => {
    const count = vi.fn(countParagraph);
    const reader = createReadability(count);
    const paragraphs = Array.from(
      { length: 100 },
      (_, at) => `${"Das Wort steht hier. ".repeat(12)}Nummer ${at}.`,
    );
    expect(countParagraph(paragraphs.join("\n")).words).toBe(5000);
    reader.paragraphs(paragraphs);
    expect(count).toHaveBeenCalledTimes(100);
    count.mockClear();
    const changed = [...paragraphs];
    changed[41] += " N";
    reader.paragraphs(changed);
    expect(count.mock.calls).toEqual([[changed[41]]]);
    // What an earlier key press held is gone: going back counts it again.
    count.mockClear();
    reader.paragraphs(paragraphs);
    expect(count.mock.calls).toEqual([[paragraphs[41]]]);
  });
});
