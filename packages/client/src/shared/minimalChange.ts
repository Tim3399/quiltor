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

/**
 * Where a caret stands after the change: at the same words, and behind the change if it stood at
 * its edge. Inside a passage that became another one no words are left to stay at.
 */
export function throughChange(position: number, { from, to, insert }: TextChange): number {
  if (position < from) return position;
  const after = from + insert.length;
  if (position > from && position < to) return Math.min(position, after);
  return position + after - to > after ? position + after - to : after;
}
