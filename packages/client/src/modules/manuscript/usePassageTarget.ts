import { type RefObject, useEffect, useRef, useState } from "react";
import type { ManuscriptEditorHandle } from "./ManuscriptEditor";

/**
 * Where a cited passage stands in a chapter today, or null when none of it does.
 *
 * The passage is the text a source carried when it was read: whole paragraphs, trimmed and
 * joined by the server. The first of them that still stands in the chapter is the place.
 */
export function passageRange(body: string, passage: string) {
  for (const paragraph of passage.split(/\n\s*\n/)) {
    const line = paragraph.trim().split("\n")[0];
    const from = line ? body.indexOf(line) : -1;
    if (from >= 0) return { from, to: from + line.length };
  }
  return null;
}

/**
 * Brings the editor to the passage a navigation names, once per request. Returns whether the
 * passage was not found, and the way to take that message back.
 */
export function usePassageTarget({
  passage,
  targetId,
  targetRequestId,
  current,
  editor,
}: {
  passage?: string;
  targetId?: string;
  targetRequestId?: number;
  current?: { id: string; body: string };
  editor: RefObject<ManuscriptEditorHandle | null>;
}) {
  const [missing, setMissing] = useState(false);
  const served = useRef("");
  const currentId = current?.id;
  const body = current?.body;

  useEffect(() => {
    const request = `${targetRequestId ?? ""}\u0000${targetId ?? ""}\u0000${passage ?? ""}`;
    // Only the chapter asked for, and only once: typing there must not pull the caret back.
    if (!passage || currentId !== targetId || body === undefined || served.current === request) {
      return;
    }
    const range = passageRange(body, passage);
    setMissing(!range);
    const frame = requestAnimationFrame(() => {
      served.current = request;
      if (range) editor.current?.reveal(range.from, range.to);
    });
    return () => cancelAnimationFrame(frame);
  }, [passage, targetId, targetRequestId, currentId, body, editor]);

  return { passageMissing: missing, dismissPassageMissing: () => setMissing(false) };
}
