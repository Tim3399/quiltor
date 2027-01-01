import { describe, expect, it } from "vitest";
import { withSoftHyphens } from "./bookHyphenation";
import { DEFAULT_BOOK_LAYOUT } from "./bookLayout";
import { bookStyles } from "./bookPagination";

const paragraph = (inner: string) => `<p class="book-paragraph">${inner}</p>`;
const shown = (markup: string) => markup.replaceAll("\u00ad", "|");
const hyphenated = (inner: string) => shown(withSoftHyphens(paragraph(inner)));

describe("the break places of a German book", () => {
  it.each([
    ["Gezeitenarchiv", "Ge|zei|ten|ar|chiv"],
    ["Straßenbahn", "Stra|ßen|bahn"],
    ["Übergangslösung", "Über|gangs|lö|sung"],
    ["Nachbarschaftsübung", "Nach|bar|schafts|übung"],
    ["Treppenhausöffnung", "Trep|pen|haus|öff|nung"],
    // Two letters at least stay on each side: not "A|bend" and not "Radi|o".
    ["Abend", "Abend"],
    ["Ideen", "Ideen"],
    ["Radio", "Ra|dio"],
    ["Auto", "Auto"],
    ["K2020X", "K2020X"],
    ["Nord-Ostsee", "Nord-Ost|see"],
  ])("breaks %s only where the patterns allow it", (word, expected) => {
    expect(hyphenated(`Das ${word}.`)).toBe(paragraph(`Das ${expected}.`));
  });

  it("keeps a word whole that is partly bold or italic", () => {
    expect(hyphenated("Ge<strong>zeiten</strong>archiv")).toBe(
      paragraph("Ge|<strong>zei|ten|</strong>ar|chiv"),
    );
    expect(hyphenated("Gez<em><strong>eiten</strong></em>archiv")).toBe(
      paragraph("Gez<em><strong>ei|ten|</strong></em>ar|chiv"),
    );
  });

  it("never leaves one letter between a break place and the end of its text node", () => {
    expect(hyphenated("Gezeitena<em>rchiv</em>")).toBe(paragraph("Ge|zei|tena<em>r|chiv</em>"));
  });

  it("keeps a decomposed umlaut in its word", () => {
    const word = "Gebäudeflügel";
    expect(word.normalize("NFD")).not.toBe(word);
    const composed = hyphenated(word);
    expect(composed).toContain("|");
    expect(hyphenated(word.normalize("NFD")).normalize("NFC")).toBe(composed);
  });

  it("leaves a word alone that carries the author's own soft hyphen", () => {
    expect(hyphenated("Gezeiten\u00adarchiv")).toBe(paragraph("Gezeiten|archiv"));
  });

  it("changes neither markup in the text nor anything outside the paragraphs", () => {
    expect(hyphenated("&lt;strong&gt; &amp; Hafen")).toBe(paragraph("&lt;strong&gt; &amp; Ha|fen"));
    const heading = "<h2>Gezeitenarchiv</h2>";
    expect(withSoftHyphens(heading)).toBe(heading);
  });

  it("leaves the breaking to these places, never to the web view", () => {
    expect(bookStyles({ ...DEFAULT_BOOK_LAYOUT, hyphenation: true })).toContain("hyphens: manual;");
    expect(bookStyles({ ...DEFAULT_BOOK_LAYOUT, hyphenation: false })).toContain("hyphens: none;");
  });
});
