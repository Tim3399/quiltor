import german from "hyphen/de-1996";
import { letterAt, onOneLine, SOFT_HYPHEN, textNodes } from "./bookWordBreaks";

/** Break places of one word, as offsets into it. The patterns know only composed letters. */
function breakPlaces(word: string): number[] {
  const composed = word.normalize("NFC");
  const places: number[] = [];
  let letters = 0;
  for (const part of german.hyphenateSync(composed).split(SOFT_HYPHEN).slice(0, -1)) {
    letters += part.length;
    let place = letters;
    // A decomposed umlaut is one letter of the patterns and two of the text.
    while (
      word !== composed &&
      (word.slice(0, place).normalize("NFC").length < letters || /^\p{M}/u.test(word.slice(place)))
    )
      place += 1;
    places.push(place);
  }
  return places;
}

/**
 * Marks every place where a word of a paragraph may break with a soft hyphen (T-336).
 *
 * The places come from the German TeX patterns, not from the web view's own dictionary: that one
 * is different on every system, and on some there is none. A word with a soft hyphen of the
 * author's keeps only that one. Headings and the title page are not hyphenated.
 */
export function withSoftHyphens(markup: string): string {
  // Inert: nothing in it loads or runs.
  const template = document.createElement("template");
  template.innerHTML = markup;
  for (const paragraph of template.content.querySelectorAll(".book-paragraph")) {
    const texts = textNodes(paragraph);
    const text = texts.map(({ data }) => data).join("");
    // From the end, so that the places before an insertion stay where they are.
    for (const { 0: word, index } of [...text.matchAll(/[\p{L}\p{M}\u00ad]{5,}/gu)].reverse()) {
      if (word.includes(SOFT_HYPHEN)) continue;
      let next = word.length + index + 1;
      for (const place of breakPlaces(word).reverse()) {
        const at = index + place;
        const [node, offset] = letterAt(texts, at) ?? [];
        // Paged.js finds no page break before the last letter of a text node: it would lose it.
        if (!node || offset === undefined || node.length - offset < 2 || next - at < 2) continue;
        next = at;
        if (offset > 0) node.insertData(offset, SOFT_HYPHEN);
        else {
          const before = texts[texts.indexOf(node) - 1];
          before.appendData(SOFT_HYPHEN);
        }
      }
    }
  }
  return template.innerHTML;
}

/**
 * Leaves only the soft hyphens at which a line of the finished book breaks (T-336). The others
 * would stand invisibly inside the words of the PDF, where a search then misses them.
 */
export function removeUnusedSoftHyphens(book: Element) {
  const unused: Array<[node: Text, text: string]> = [];
  for (const paragraph of book.querySelectorAll(".book-paragraph")) {
    const texts = textNodes(paragraph);
    const text = texts.map(({ data }) => data).join("");
    if (!text.includes(SOFT_HYPHEN)) continue;
    const drop = new Set<number>();
    for (const { 0: word, index } of text.matchAll(/[\p{L}\p{M}\u00ad]+/gu)) {
      if (!word.includes(SOFT_HYPHEN)) continue;
      const whole = onOneLine(texts, index, index + word.length - 1);
      for (let at = index; at < index + word.length; at += 1)
        if (text[at] === SOFT_HYPHEN) {
          const inside = at > index && at < index + word.length - 1;
          if (whole || !inside || onOneLine(texts, at - 1, at + 1)) drop.add(at);
        }
    }
    let start = 0;
    for (const node of texts) {
      const from = start;
      start += node.length;
      const kept = Array.from({ length: node.length }, (_, offset) =>
        drop.has(from + offset) ? "" : node.data[offset],
      ).join("");
      if (kept.length < node.length) unused.push([node, kept]);
    }
  }
  // Only now, so that the measuring above lays the book out once.
  for (const [node, text] of unused) node.data = text;
}

/** Copies from the book without soft hyphens; its bold and italic text stays formatted. */
export function copyWithoutSoftHyphens(event: ClipboardEvent) {
  const selection = document.getSelection();
  if (!selection?.toString().includes(SOFT_HYPHEN) || !event.clipboardData) return;
  const copied = document.createElement("div");
  for (let index = 0; index < selection.rangeCount; index += 1)
    copied.append(selection.getRangeAt(index).cloneContents());
  event.clipboardData.setData("text/plain", selection.toString().replaceAll(SOFT_HYPHEN, ""));
  event.clipboardData.setData("text/html", copied.innerHTML.replaceAll(SOFT_HYPHEN, ""));
  event.preventDefault();
}
