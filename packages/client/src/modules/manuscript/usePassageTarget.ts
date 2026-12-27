import { type RefObject, useEffect, useState } from "react";
import type { ManuscriptEditorHandle } from "./ManuscriptEditor";

type Range = { from: number; to: number };

/** The most characters of one part (domain/story_world/knowledge.py): longer paragraphs are cut. */
const PART_LIMIT = 1400;

function paragraphsOf(body: string) {
  const found: Array<{ text: string; from: number }> = [];
  let at = 0;
  for (const block of body.split(/(\n\s*\n)/)) {
    const text = block.trim();
    if (text) found.push({ text, from: at + block.indexOf(text) });
    at += block.length;
  }
  return found;
}

/**
 * Where a cited passage stands in a chapter today, or null when that is not certain.
 *
 * The passage is the text a source carried when it was read: whole paragraphs, trimmed and
 * joined by the server (a paragraph longer than a part arrives in pieces). The place is where
 * the most of its text still stands together, then the most paragraphs, then the first such
 * place (D-819). A scene break alone proves nothing. A leftover of the passage that stands in
 * several places is no place; the whole passage standing twice is its first one.
 */
export function passageRange(body: string, passage: string) {
  const cited = paragraphsOf(passage).map((paragraph) => paragraph.text);
  const chapter = paragraphsOf(body);
  const offset = (i: number, j: number) => {
    const wanted = cited[i];
    const paragraph = chapter[j]?.text;
    if (wanted === undefined || paragraph === undefined) return -1;
    if (paragraph === wanted) return 0;
    return paragraph.length > PART_LIMIT ? paragraph.indexOf(wanted) : -1;
  };
  // Runs of cited paragraphs that still follow each other, by which of them they are.
  const runs = new Map<string, { count: number; length: number; places: Range[] }>();
  for (let i = 0; i < cited.length; i++) {
    for (let j = 0; j < chapter.length; j++) {
      const inside = offset(i, j);
      // A match that continues the one before it belongs to that run.
      if (inside < 0 || offset(i - 1, j - 1) >= 0) continue;
      let count = 0;
      let length = 0;
      let words = false;
      for (; offset(i + count, j + count) >= 0; count++) {
        const text = cited[i + count] ?? "";
        length += text.length;
        words ||= /[\p{L}\p{N}]/u.test(text);
      }
      if (!words) continue;
      const key = `${i}:${count}`;
      const run = runs.get(key) ?? { count, length, places: [] };
      const from = (chapter[j]?.from ?? 0) + inside;
      run.places.push({ from, to: from + (cited[i]?.length ?? 0) });
      runs.set(key, run);
    }
  }
  const found = [...runs.values()]
    .filter((run) => run.places.length === 1 || run.count === cited.length)
    .map((run) => ({ ...run, place: run.places[0] as Range }))
    .sort((a, b) => b.length - a.length || b.count - a.count || a.place.from - b.place.from);
  return found[0]?.place ?? null;
}

/**
 * Brings the editor to the passage a navigation names, once per request. Returns whether the
 * passage was not found, and the way to take that message back. The message belongs to the
 * chapter that was open when it came up and goes with it.
 */
export function usePassageTarget({
  passage,
  targetId,
  targetRequestId,
  targetExists,
  current,
  editor,
}: {
  passage?: string;
  targetId?: string;
  targetRequestId?: number;
  /** False for a chapter that is not in the manuscript (any more). */
  targetExists: boolean;
  current?: { id: string; body: string };
  editor: RefObject<ManuscriptEditorHandle | null>;
}) {
  // The request that is done with, and the chapter whose passage was not found.
  const [notice, setNotice] = useState<{ served: string; missingIn?: string }>({ served: "" });
  const currentId = current?.id;
  const body = current?.body;
  const request = passage
    ? `${targetRequestId ?? ""}\u0000${targetId ?? ""}\u0000${passage}`
    : undefined;

  let next = notice;
  if (next.missingIn !== undefined && (!passage || next.missingIn !== currentId)) {
    next = { ...next, missingIn: undefined };
  }
  let range: Range | null | undefined;
  // Only once: typing there must not pull the caret back.
  if (passage && request !== undefined && request !== next.served) {
    // Only in the chapter asked for.
    if (targetExists && currentId === targetId && body !== undefined) {
      range = passageRange(body, passage);
    }
    if (range) {
      if (next.missingIn !== undefined) next = { ...next, missingIn: undefined };
    } else if (!targetExists || range === null) {
      // Nothing to jump to: served at once, or leaving within the frame would leave it armed.
      next = { served: request, missingIn: currentId };
    }
  }
  if (next !== notice) setNotice(next);

  const from = range?.from;
  const to = range?.to;
  useEffect(() => {
    if (request === undefined || from === undefined || to === undefined) return;
    const frame = requestAnimationFrame(() => {
      setNotice({ served: request });
      editor.current?.reveal(from, to);
    });
    return () => cancelAnimationFrame(frame);
  }, [request, from, to, editor]);

  return {
    passageMissing: next.missingIn !== undefined,
    dismissPassageMissing: () => setNotice(({ served }) => ({ served })),
  };
}
