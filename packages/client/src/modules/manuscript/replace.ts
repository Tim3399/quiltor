import type { FigureNode } from "../story-world";
import { normalizeMarks } from "./marks";
import { addDeterministicMentions } from "./mentions";
import type { Chapter, EntityMention, Manuscript } from "./model";

type Place = { from: number; to: number };

/** A place to replace, with the words it was found with. */
export type ReplaceHit = Place & { text: string };

const inOrder = <T extends Place>(places: T[] = []) => [...places].sort((a, b) => a.from - b.from);

/** The places that overlap one of the others, and those that do not. Both come in text order. */
function splitByOverlap<T extends Place>(places: T[], others: Place[]) {
  const touching: T[] = [];
  const free: T[] = [];
  let next = 0;
  for (const place of places) {
    while (next < others.length && others[next].to <= place.from) next += 1;
    (next < others.length && others[next].from < place.to ? touching : free).push(place);
  }
  return { touching, free };
}

/** The hits that touch a place linked to an element, and the others. */
export function splitLinkedHits<T extends Place>(hits: T[], mentions?: EntityMention[]) {
  const { touching, free } = splitByOverlap(hits, inOrder(mentions));
  return { linked: touching, free };
}

/**
 * The chapter with every hit replaced, in one pass. A hit whose words are no longer at its place
 * is skipped and counted: the text may have changed since it was searched. Bold and italic stay
 * on the replaced words; a link goes with the words it stood on, and the new text is scanned for
 * names as it is after typing.
 */
export function replaceHits(
  chapter: Chapter,
  hits: ReplaceHit[],
  replacement: string,
  nodes: FigureNode[],
): { chapter: Chapter; replaced: number; skipped: number } {
  const found = hits.filter(({ from, to, text }) => chapter.body.slice(from, to) === text);
  const skipped = hits.length - found.length;
  const changed = inOrder(found.filter((hit) => hit.text !== replacement));
  if (!changed.length) return { chapter, replaced: 0, skipped };

  // Where each replacement starts in the new text.
  const starts: number[] = [];
  let body = "";
  let copied = 0;
  for (const hit of changed) {
    body += chapter.body.slice(copied, hit.from);
    starts.push(body.length);
    body += replacement;
    copied = hit.to;
  }
  body += chapter.body.slice(copied);

  /** A position of the old text in the new one; inside a hit it goes to the asked end of it. */
  const moved = (position: number, end: "start" | "end") => {
    let low = 0;
    let high = changed.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (changed[middle].from < position) low = middle + 1;
      else high = middle;
    }
    if (!low) return position;
    const { to } = changed[low - 1];
    const start = starts[low - 1];
    if (position >= to) return start + replacement.length + position - to;
    return end === "start" ? start : start + replacement.length;
  };

  const mentions = splitByOverlap(inOrder(chapter.mentions), changed).free.map((mention) => ({
    ...mention,
    from: moved(mention.from, "start"),
    to: moved(mention.to, "end"),
  }));
  return {
    chapter: {
      ...chapter,
      body,
      mentions: addDeterministicMentions(body, mentions, nodes),
      ...(chapter.marks && {
        marks: normalizeMarks(
          chapter.marks.map((mark) => ({
            ...mark,
            from: moved(mark.from, "start"),
            to: moved(mark.to, "end"),
          })),
          body.length,
        ),
      }),
    },
    replaced: changed.length,
    skipped,
  };
}

/** The hits to replace in one chapter. */
export interface ChapterReplacement {
  chapterId: string;
  hits: ReplaceHit[];
  /** The text the author saw them in: a chapter with another text by now is left out. */
  seen?: { title: string; body: string };
}

/** Replaces the hits of any number of chapters as one change of the manuscript. */
export function replaceInManuscript(
  manuscript: Manuscript,
  places: ChapterReplacement[],
  replacement: string,
  nodes: FigureNode[],
) {
  const byChapter = new Map(places.map((place) => [place.chapterId, place]));
  const leftOut: string[] = [];
  let replaced = 0;
  let skipped = 0;
  const chapters = manuscript.chapters.map((chapter) => {
    const place = byChapter.get(chapter.id);
    if (!place || (place.seen && place.seen.body !== chapter.body)) return chapter;
    byChapter.delete(chapter.id);
    const result = replaceHits(chapter, place.hits, replacement, nodes);
    replaced += result.replaced;
    skipped += result.skipped;
    return result.chapter;
  });
  // What is left has gone or was changed.
  for (const { seen, hits } of byChapter.values()) {
    if (seen) leftOut.push(seen.title);
    else skipped += hits.length;
  }
  return {
    manuscript: replaced ? { ...manuscript, chapters } : manuscript,
    replaced,
    skipped,
    leftOut,
  };
}
