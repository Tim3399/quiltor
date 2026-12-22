/** Small helpers the quality scripts share. */
import { isAbsolute, relative, sep } from "node:path";

/** A path with forward slashes on every platform. */
export function normalizedPath(path) {
  return path.split(sep).join("/");
}

/** True when `candidate` is `root` or lies below it. */
export function isWithin(root, candidate) {
  const path = relative(root, candidate);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

function isHexDigit(character) {
  return character !== undefined && /[\dA-Fa-f]/u.test(character);
}

/**
 * The CSS escape whose backslash is at `index`, as `{ value, end }`. Whether an escape is allowed
 * there is the caller's rule: a newline or the end of the source is passed through.
 */
export function decodeCssEscape(source, index) {
  const next = source[index + 1];
  if (!isHexDigit(next)) return { value: next, end: index + 2 };

  let end = index + 1;
  while (end < source.length && end < index + 7 && isHexDigit(source[end])) end += 1;
  const codePoint = Number.parseInt(source.slice(index + 1, end), 16);
  if (source[end] === "\r" && source[end + 1] === "\n") end += 2;
  else if (/\s/u.test(source[end] || "")) end += 1;
  const value =
    codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ? "\ufffd"
      : String.fromCodePoint(codePoint);
  return { value, end };
}
