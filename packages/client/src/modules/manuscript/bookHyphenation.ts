import german from "hyphen/de-1996";
import { letterAt, SOFT_HYPHEN, textNodes } from "./bookWordBreaks";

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
    const ends: Array<{ node: Text; end: number }> = [];
    for (const node of texts) ends.push({ node, end: (ends.at(-1)?.end ?? 0) + node.length });
    const places: number[] = [];
    for (const { 0: word, index } of text.matchAll(/[\p{L}\p{M}\u00ad]{5,}/gu)) {
      if (word.includes(SOFT_HYPHEN)) continue;
      let next = word.length + index + 1;
      const found: number[] = [];
      for (const place of breakPlaces(word).reverse()) {
        const at = index + place;
        const end = ends.find((text) => at < text.end)?.end ?? at;
        // Paged.js finds no page break before the last letter of a text node: it would lose it.
        if (end - at < 2 || next - at < 2) continue;
        next = at;
        found.unshift(at);
      }
      places.push(...found);
    }
    // A place on the edge of two text nodes belongs to the first.
    let start = 0;
    let done = 0;
    for (const { node, end } of ends) {
      let marked = "";
      for (; places[done] <= end; done += 1) {
        marked += text.slice(start, places[done]) + SOFT_HYPHEN;
        start = places[done];
      }
      if (marked) node.data = marked + text.slice(start, end);
      start = end;
    }
  }
  return template.innerHTML;
}

const WORDS_MEASURED_AT_ONCE = 4;

const lastLetter = ({ 0: word, index }: RegExpExecArray) => index + word.length - 1;

/** Whether the letters from `first` to `last` stand on one line, asked with a single measuring. */
function sharesOneLine(texts: Text[], first: number, last: number) {
  const from = letterAt(texts, first);
  const to = letterAt(texts, last);
  if (!from || !to) return false;
  const letters = document.createRange();
  letters.setStart(...from);
  letters.setEnd(to[0], to[1] + 1);
  const [line, ...others] = letters.getClientRects();
  // The lower of the two boxes: a drop cap is as tall as several lines.
  return (
    Boolean(line) &&
    others.every(({ top, height }) => Math.abs(top - line.top) < Math.min(height, line.height) / 2)
  );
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
    const words = [...text.matchAll(/[\p{L}\p{M}\u00ad]+/gu)];
    for (let first = 0; first < words.length; first += WORDS_MEASURED_AT_ONCE) {
      const group = words.slice(first, first + WORDS_MEASURED_AT_ONCE);
      // Measuring is what this costs in a long book, and most words share a line with the next.
      const oneLine = sharesOneLine(texts, group[0].index, lastLetter(group[group.length - 1]));
      for (const word of group) {
        if (!word[0].includes(SOFT_HYPHEN)) continue;
        const { index } = word;
        const last = lastLetter(word);
        const whole = oneLine || sharesOneLine(texts, index, last);
        for (let at = index; at <= last; at += 1)
          if (text[at] === SOFT_HYPHEN) {
            const inside = at > index && at < last;
            if (whole || !inside || sharesOneLine(texts, at - 1, at + 1)) drop.add(at);
          }
      }
    }
    let start = 0;
    for (const node of texts) {
      const { data } = node;
      const from = start;
      start += data.length;
      const kept = data.replace(/\u00ad/g, (sign, offset: number) =>
        drop.has(from + offset) ? "" : sign,
      );
      if (kept.length < data.length) unused.push([node, kept]);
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
