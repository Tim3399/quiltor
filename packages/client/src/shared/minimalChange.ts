type TextChange = { from: number; to: number; insert: string };

const isLow = (text: string, index: number) => {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
};

/**
 * The smallest single change that turns `current` into `next`: the text between their common
 * prefix and suffix. The same note can be open in two places (T-177); replacing the whole
 * document moved the cursor of the editor that did not type to its start, while a narrow change
 * lets CodeMirror map every selection outside the edited range.
 *
 * Where the text repeats itself, several places fit: of "abab" either "ab" may be the one that
 * goes. Then it is the one that ends at `caret`, which an undo finds behind what was typed.
 */
export function minimalChange(current: string, next: string, caret?: number): TextChange {
  let start = 0;
  const shorter = Math.min(current.length, next.length);
  while (start < shorter && current.charCodeAt(start) === next.charCodeAt(start)) start += 1;
  let end = 0;
  while (
    end < shorter - start &&
    current.charCodeAt(current.length - 1 - end) === next.charCodeAt(next.length - 1 - end)
  ) {
    end += 1;
  }
  // Never cut a surrogate pair in half: widen the range over a split pair on either side.
  if (start > 0 && isLow(current, start)) start -= 1;
  if (end > 0 && isLow(current, current.length - end)) end -= 1;
  const change = {
    from: start,
    to: current.length - end,
    insert: next.slice(start, next.length - end),
  };
  return caret === undefined ? change : endingAt(caret, change, current, next);
}

/** The same insertion or deletion further ahead, ending at the caret, if the text allows it. */
function endingAt(caret: number, change: TextChange, current: string, next: string) {
  const { from, to, insert } = change;
  if (from !== to && insert) return change;
  const longer = insert ? next : current;
  const length = insert ? insert.length : to - from;
  const back = to - caret;
  if (back <= 0 || back > from || isLow(longer, from - back)) return change;
  for (let at = from; at > from - back; at -= 1) {
    if (longer.charCodeAt(at - 1) !== longer.charCodeAt(at + length - 1)) return change;
  }
  const start = from - back;
  return { from: start, to: caret, insert: insert && next.slice(start, start + length) };
}

type Selection = { anchor: number; head: number };

/**
 * Where a caret or a selection stands after `change` turned `current` into `next`: at its words.
 *
 * - A caret at the edge of the change goes behind it, where an undo or a redo has just worked.
 * - A selection takes in what changed inside it, and nothing that comes in at its edge: the next
 *   key would write over words the author did not select (D-872).
 */
export function throughChange(
  { anchor, head }: Selection,
  change: TextChange,
  current: string,
  next: string,
): Selection {
  const { from, to, insert } = change;
  const shift = insert.length - (to - from);
  const inside = (position: number) => insideChange(position, change, current, next);
  // The front end of a selection, and a caret: behind what comes in at this place.
  const front = (position: number) => {
    if (position < from) return position;
    return position >= to ? position + shift : inside(position);
  };
  if (anchor === head) {
    const caret = head === from ? from + insert.length : front(head);
    return { anchor: caret, head: caret };
  }
  const back = (position: number) => {
    if (position <= from) return position;
    return position >= to ? position + shift : inside(position);
  };
  const first = front(Math.min(anchor, head));
  const last = back(Math.max(anchor, head));
  return anchor < head ? { anchor: first, head: last } : { anchor: last, head: first };
}

/**
 * A place inside a passage that became another one. The passage may be all the text between two
 * changes far apart, so with as many paragraphs as before the place keeps its paragraph and its
 * distance from the start of it. Else no words are left to stay at, and it keeps its number.
 */
function insideChange(
  position: number,
  { from, to, insert }: TextChange,
  current: string,
  next: string,
): number {
  const end = from + insert.length;
  let place = Math.min(position, end);
  const before = current.slice(from, position).split("\n").length - 1;
  if (
    insert &&
    before &&
    current.slice(from, to).split("\n").length === insert.split("\n").length
  ) {
    let start = from;
    for (let line = 0; line < before; line += 1) start = next.indexOf("\n", start) + 1;
    const lineEnd = next.indexOf("\n", start);
    const distance = position - current.lastIndexOf("\n", position - 1) - 1;
    place = Math.min(start + distance, lineEnd < 0 ? next.length : lineEnd);
  }
  // Never between the halves of an emoji.
  return isLow(next, place) ? place + 1 : place;
}
