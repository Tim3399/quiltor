import { type RefObject, useEffect, useRef, useState } from "react";
import type { ManuscriptEditorHandle } from "./ManuscriptEditor";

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
 * the most of them still follow each other, then the longest text. A scene break alone proves
 * nothing, and two places that are equally good are no place.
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
  let best = { count: 0, length: 0, from: 0, to: 0, tied: false };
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
      if (count > best.count || (count === best.count && length > best.length)) {
        const from = (chapter[j]?.from ?? 0) + inside;
        best = { count, length, from, to: from + (cited[i]?.length ?? 0), tied: false };
      } else if (count === best.count && length === best.length) best.tied = true;
    }
  }
  return best.count && !best.tied ? { from: best.from, to: best.to } : null;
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
  const [missingIn, setMissingIn] = useState<string>();
  const served = useRef("");
  const currentId = current?.id;
  const body = current?.body;

  useEffect(() => {
    setMissingIn((chapter) => (chapter === currentId ? chapter : undefined));
  }, [currentId]);

  useEffect(() => {
    if (!passage) {
      setMissingIn(undefined);
      return;
    }
    const request = `${targetRequestId ?? ""}\u0000${targetId ?? ""}\u0000${passage}`;
    // Only once: typing there must not pull the caret back.
    if (served.current === request) return;
    if (!targetExists) {
      served.current = request;
      setMissingIn(currentId);
      return;
    }
    // Only in the chapter asked for.
    if (currentId !== targetId || body === undefined) return;
    const range = passageRange(body, passage);
    setMissingIn(range ? undefined : currentId);
    const frame = requestAnimationFrame(() => {
      served.current = request;
      if (range) editor.current?.reveal(range.from, range.to);
    });
    return () => cancelAnimationFrame(frame);
  }, [passage, targetId, targetRequestId, targetExists, currentId, body, editor]);

  return {
    passageMissing: missingIn !== undefined && missingIn === currentId,
    dismissPassageMissing: () => setMissingIn(undefined),
  };
}
