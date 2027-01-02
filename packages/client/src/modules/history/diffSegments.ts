import { wordCount } from "../manuscript";
import { describePath, type PathKind } from "./pathNames";

/** What a comparison says about one file. */
export interface DiffSegment {
  path: string;
  kind: PathKind;
  title: string;
  /** Why no lines are shown, where the file has none to show. */
  note: "binaryChange" | "tooLargeToCompare" | null;
  lines: string[];
  added: number;
  removed: number;
  /** Line ends that came or went, by words only. */
  addedBreaks: number;
  removedBreaks: number;
}

/** Stands between two places of a file that do not follow each other. */
export const GAP_MARK = "⋯";
/** Ends a mark whose line end came or went. */
const BREAK_MARK = "¶";

function segmentStats(lines: string[], word: boolean) {
  const stats = { added: 0, removed: 0, addedBreaks: 0, removedBreaks: 0 };
  for (const line of lines) {
    if (!word) {
      if (line.startsWith("+")) stats.added++;
      else if (line.startsWith("-")) stats.removed++;
      continue;
    }
    const removedBreak = line.endsWith(`${BREAK_MARK}-]`);
    const addedBreak = line.endsWith(`${BREAK_MARK}+}`);
    if (removedBreak) stats.removedBreaks++;
    if (addedBreak) stats.addedBreaks++;
    const text = removedBreak || addedBreak ? line.slice(0, -3) + line.slice(-2) : line;
    for (const match of text.matchAll(/\{\+(.*?)\+\}/gs)) stats.added += wordCount(match[1] ?? "");
    for (const match of text.matchAll(/\[-(.*?)-\]/gs)) stats.removed += wordCount(match[1] ?? "");
  }
  return stats;
}

export function parseDiff(text: string, word: boolean): DiffSegment[] {
  const segments: DiffSegment[] = [];
  let current: { path: string; header: string[]; lines: string[]; hunks: number } | null = null;
  const finish = () => {
    if (current) segments.push(buildSegment(current, word));
  };
  for (const line of text.split("\n")) {
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (header) {
      finish();
      current = { path: header[2], header: [], lines: [], hunks: 0 };
      continue;
    }
    if (!current) continue;
    if (/^@@/.test(line)) {
      current.hunks++;
      if (current.hunks > 1) current.lines.push(GAP_MARK);
      continue;
    }
    // What stands before the first hunk is about the file (names, hashes, modes), whatever it
    // begins with; what stands after it is text of the author, "-- " and "++ " included.
    (current.hunks ? current.lines : current.header).push(line);
  }
  finish();
  return segments;
}

function buildSegment(
  raw: { path: string; header: string[]; lines: string[] },
  word: boolean,
): DiffSegment {
  const { kind, title } = describePath(raw.path);
  const note = raw.header.some((line) => line.startsWith("Binary files "))
    ? "binaryChange"
    : raw.header.some((line) => line.endsWith(" are too large to compare"))
      ? "tooLargeToCompare"
      : null;
  return { path: raw.path, kind, title, note, lines: raw.lines, ...segmentStats(raw.lines, word) };
}
