import type { FigureNode } from "../story-world";
import { isChapterInBook, orderedChapters } from "./binder/manuscriptTree";
import type { Chapter, Manuscript } from "./model";
import { type ChapterReplacement, type ReplaceHit, splitLinkedHits } from "./replace";
import { type TextSearchOptions, textSearchRanges } from "./search";

export interface BookHit extends ReplaceHit {
  /** Unique in the list. */
  key: string;
  linked: boolean;
}

export interface ChapterHits {
  chapter: Chapter;
  setAside: boolean;
  hits: BookHit[];
}

/** The hits of all chapters, set-aside ones included, in the order of the book. */
export function bookHits(
  manuscript: Manuscript,
  query: string,
  options: TextSearchOptions,
): ChapterHits[] {
  return orderedChapters(manuscript).flatMap((chapter) => {
    const ranges = textSearchRanges(chapter.body, query, { ...options, exact: true });
    if (!ranges.length) return [];
    const linked = new Set(splitLinkedHits(ranges, chapter.mentions).linked);
    const hits = ranges.map((range) => ({
      ...range,
      key: `${chapter.id}:${range.from}`,
      text: chapter.body.slice(range.from, range.to),
      linked: linked.has(range),
    }));
    return [{ chapter, setAside: !isChapterInBook(chapter), hits }];
  });
}

/** The chosen hits, with the text the author saw them in. */
export function chosenReplacements(
  list: ChapterHits[],
  chosen: ReadonlySet<string>,
): ChapterReplacement[] {
  return list.flatMap(({ chapter: { id, title, body }, hits }) => {
    const taken = hits.filter(({ key }) => chosen.has(key));
    return taken.length ? [{ chapterId: id, hits: taken, seen: { title, body } }] : [];
  });
}

const CONTEXT = 40;

/** The words around a hit on one line, cut at a blank where there is one. */
export function hitContext(body: string, { from, to }: ReplaceHit) {
  const start = Math.max(0, from - CONTEXT);
  const end = Math.min(body.length, to + CONTEXT);
  let before = body.slice(start, from);
  let after = body.slice(to, end);
  // Without a blank to cut at, half a character may be left at the edge.
  if (start > 0) before = `…${before.replace(/^\S*(?=\s)|^[\uDC00-\uDFFF]/, "")}`;
  if (end < body.length) after = `${after.replace(/(?<=\s)\S*$|[\uD800-\uDBFF]$/, "")}…`;
  return { before: before.replace(/\s+/g, " "), after: after.replace(/\s+/g, " ") };
}

/** Whether an element goes by these words: renaming it keeps the links. */
export function isElementName(nodes: FigureNode[], query: string) {
  const words = query.trim().toLocaleLowerCase();
  if (!words) return false;
  return nodes.some(({ name, aliases }) =>
    [name, ...(aliases ?? []).map(({ alias }) => alias)].some(
      (candidate) => candidate.trim().toLocaleLowerCase() === words,
    ),
  );
}
