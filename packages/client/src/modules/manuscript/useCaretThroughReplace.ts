import { type MutableRefObject, useEffect, useLayoutEffect, useRef } from "react";
import type { ManuscriptEditorHandle } from "./ManuscriptEditor";
import type { Chapter } from "./model";
import { type ChapterReplacement, throughReplacement } from "./replace";

/**
 * A replacement hands the editor a whole new text, and a caret left at its old number would then
 * stand in other words. It goes behind the last replaced hit in view, else it stays at the words
 * it was at; so it does when the replacement is undone or done again (T-204).
 */
export function useCaretThroughReplace({
  editor,
  current,
  step,
}: {
  editor: MutableRefObject<ManuscriptEditorHandle | null>;
  current?: Chapter;
  step: { places: ChapterReplacement[]; replacement: string } | null;
}) {
  const shown = useRef<Chapter | undefined>(undefined);
  const caret = useRef<number | null>(null);
  // Before the editor's own effect: here it still holds the text from before, and its caret.
  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = current;
    caret.current = null;
    if (!step || !before || !current || before.id !== current.id) return;
    const hits = step.places.find(({ chapterId }) => chapterId === current.id)?.hits;
    const position = editor.current?.getPosition();
    if (!hits || !position) return;
    const moved = throughReplacement(before.body, current.body, hits, step.replacement);
    if (!moved) return;
    const done = hits.every(({ from, to, text }) => before.body.slice(from, to) === text);
    const seen = done ? editor.current?.lastInView(hits) : null;
    caret.current = moved(seen ? seen.to : position.head);
  }, [current, editor, step]);
  useEffect(() => {
    if (caret.current === null) return;
    const at = caret.current;
    caret.current = null;
    editor.current?.restorePosition({ anchor: at, head: at, focused: false });
  });
}
