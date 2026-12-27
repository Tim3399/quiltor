// Whether a closed-list row's spelling is really held by its fixture (T-281 F-281s7-2): as a
// token of its own, on a line that takes part in an expected finding.

/** `span` stands in `text` as its own token: `em` is not in `1rem`, `os` is not in `node:os`. */
export function holdsSpelling(text, span) {
  const escaped = span.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Digits may stand before a word (a unit, `1em`), and `::` before a Rust path segment.
  const before = /^[A-Za-z_]/.test(span) ? "(?<![A-Za-z_$])(?<![\\w$]:)" : "";
  const after = /[\w$]$/.test(span) ? "(?![\\w$])" : "";
  return new RegExp(before + escaped + after).test(text);
}

const IMPORT = /^\s*(?:import\b|from\s|export\s*[*{])|\brequire\(/;

/** A module that only passes names on has no finding of its own. */
const passesOn = (lines) => lines.every((line) => !line.trim() || IMPORT.test(line));

/** Rust: a cfg attribute and the item below it, when one of these lines has a finding. */
function rustGroups(lines) {
  const groups = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^\s*#!?\[/.test(lines[index])) continue;
    const group = [];
    let depth = 0;
    for (; index < lines.length; index += 1) {
      group.push(index);
      const opensAttribute = depth > 0 || /^\s*#!?\[/.test(lines[index]);
      depth +=
        (lines[index].match(/[([]/g)?.length ?? 0) - (lines[index].match(/[)\]]/g)?.length ?? 0);
      if (!opensAttribute) break;
    }
    groups.push(group);
  }
  return groups;
}

/** CSS: the selector lines of the rules that are open at each line, from the outside in. */
function cssSelectors(lines) {
  const open = [];
  return lines.map((line, index) => {
    const around = [...open];
    for (const brace of line.match(/[{}]/g) ?? []) {
      if (brace === "{") open.push(index);
      else open.pop();
    }
    return around;
  });
}

/**
 * The lines of one fixture file that take part in a finding: the lines the findings stand on,
 * the imports and re-exports that carry the name there, a Rust attribute's item and a CSS
 * declaration's selectors. `findingLines` counts from 1. No finding, no line.
 */
export function findingText(path, source, findingLines) {
  const lines = source.split("\n");
  const hit = new Set(findingLines.map((line) => line - 1));
  const used = new Set(hit);
  if (hit.size || passesOn(lines)) {
    lines.forEach((line, index) => {
      if (IMPORT.test(line)) used.add(index);
    });
  }
  if (path.endsWith(".rs")) {
    for (const group of rustGroups(lines)) {
      if (group.some((index) => hit.has(index))) for (const index of group) used.add(index);
    }
  }
  if (path.endsWith(".css")) {
    const selectors = cssSelectors(lines);
    for (const index of hit) for (const line of selectors[index]) used.add(line);
  }
  return [...used].sort((a, b) => a - b).map((index) => lines[index]);
}
