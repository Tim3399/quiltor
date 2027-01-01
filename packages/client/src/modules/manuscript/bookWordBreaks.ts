/** U+00AD: a place where a word may break, visible only where a line does break there. */
export const SOFT_HYPHEN = "\u00ad";

export function textNodes(root: Node): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const found: Text[] = [];
  while (walker.nextNode()) found.push(walker.currentNode as Text);
  return found;
}

/** The text node and offset of one letter in the joined text of `texts`. */
export function letterAt(texts: Text[], at: number): [node: Text, offset: number] | undefined {
  let offset = at;
  for (const node of texts) {
    if (offset < node.length) return [node, offset];
    offset -= node.length;
  }
  return undefined;
}

/** The box of one letter itself: after a soft hyphen, Chromium lists the hyphen's box first. */
function letterBox(texts: Text[], at: number): DOMRect | undefined {
  const place = letterAt(texts, at);
  if (!place) return undefined;
  const letter = document.createRange();
  letter.setStart(...place);
  letter.setEnd(place[0], place[1] + 1);
  return Array.from(letter.getClientRects()).at(-1);
}

export function onOneLine(texts: Text[], first: number, second: number) {
  const a = letterBox(texts, first);
  const b = letterBox(texts, second);
  return Boolean(a && b && Math.abs(a.top - b.top) < a.height / 2 && a.left <= b.left);
}

/**
 * Puts a page break inside a word right behind its soft hyphen (T-336).
 *
 * Paged.js looks for the first letter that no longer fits. It takes the hyphen drawn on the old
 * page for a part of the next letter and so breaks one letter late, or it breaks before the soft
 * hyphen, which then opens the new page. The two letters may stand in different text nodes, where
 * bold or italic text begins. For Paged.js's `onOverflow` hook.
 */
export function breakBehindSoftHyphen(overflow?: Range): Range | undefined {
  if (!overflow) return overflow;
  const { startContainer, startOffset } = overflow;
  const inText = startContainer instanceof Text;
  const first = inText ? startContainer : startContainer.childNodes[startOffset];
  const paragraph = first?.parentElement?.closest(".book-paragraph");
  if (!paragraph) return overflow;

  const texts = textNodes(paragraph);
  const node = texts.findIndex((text) => first.contains(text));
  if (node < 0) return overflow;
  const text = texts.map(({ data }) => data).join("");
  let at = inText ? startOffset : 0;
  for (const before of texts.slice(0, node)) at += before.length;

  let behind = at + 1;
  if (text[at] !== SOFT_HYPHEN) {
    behind = text.lastIndexOf(SOFT_HYPHEN, at - 1) + 1;
    const between = text.slice(behind, at);
    if (!behind || !/^[\p{L}\p{M}]+$/u.test(between) || !onOneLine(texts, behind, at))
      return overflow;
  }
  const place = letterAt(texts, behind);
  if (!place) return overflow;
  if (place[1] > 0) {
    overflow.setStart(...place);
    return overflow;
  }
  // The new page begins with a text node, and with the bold or italic element that it opens.
  let opening: Node = place[0];
  while (opening.parentNode !== paragraph && !opening.previousSibling && opening.parentNode)
    opening = opening.parentNode;
  overflow.setStartBefore(opening);
  return overflow;
}

/**
 * Ends a page that breaks a word with one visible hyphen (T-336).
 *
 * A soft hyphen at the end of the text is not drawn. Paged.js adds a hyphen behind it, but only
 * where the next letter is an ASCII one of the same text node. For Paged.js's
 * `afterOverflowRemoved` hook.
 */
export function hyphenAtPageEnd(_removed: DocumentFragment, page: Node) {
  const last = textNodes(page)
    .filter((text) => text.length > 0)
    .at(-1);
  if (!last || !/\u00ad\u2011?$/.test(last.data)) return;
  last.data = last.data.replace(/\u00ad\u2011?$/, "-");
  last.parentElement?.classList.remove("pagedjs_hyphen");
  last.parentElement?.closest(".book-paragraph")?.classList.add("pagedjs_hyphen");
}
