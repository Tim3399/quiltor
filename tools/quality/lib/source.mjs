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

export function isHexDigit(character) {
  return character !== undefined && /[\dA-Fa-f]/u.test(character);
}
