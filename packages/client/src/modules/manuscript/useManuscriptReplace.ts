import { useState } from "react";
import type { FigureNode } from "../story-world";
import type { Manuscript } from "./model";
import { type ReplaceHit, replaceHits } from "./replace";
import type { ManuscriptUpdate } from "./workspaceTypes";

/** One replacement: the manuscript it was made in, and what came of it. */
type ReplaceStep = { before?: Manuscript; after?: Manuscript; replaced: number; skipped: number };

/**
 * Replaces words of the manuscript and knows whether that is still its newest step. Only then
 * can it be taken back from the bar; every other step belongs to the undo of the manuscript.
 */
export function useManuscriptReplace({
  manuscript,
  nodes,
  onUpdate,
  onUndo,
  onRedo,
}: {
  manuscript: Manuscript;
  nodes: FigureNode[];
  onUpdate: ManuscriptUpdate;
  onUndo?: () => void;
  onRedo?: () => void;
}) {
  const [step, setStep] = useState<ReplaceStep | null>(null);
  // Something else was changed since: neither the undo nor the message speaks of it any more.
  if (step && manuscript !== step.after && manuscript !== step.before) setStep(null);

  const replace = (chapterId: string, hits: ReplaceHit[], replacement: string) => {
    // Filled in by the update, which runs before the next render reads it.
    const next: ReplaceStep = { replaced: 0, skipped: hits.length };
    onUpdate(
      (latest) => {
        next.before = latest;
        next.after = latest;
        const chapter = latest.chapters.find(({ id }) => id === chapterId);
        if (!chapter) return latest;
        const result = replaceHits(chapter, hits, replacement, nodes);
        next.replaced = result.replaced;
        next.skipped = result.skipped;
        if (!result.replaced) return latest;
        next.after = {
          ...latest,
          chapters: latest.chapters.map((item) => (item === chapter ? result.chapter : item)),
        };
        return next.after;
      },
      { replacesText: true, separateHistoryStep: true },
    );
    setStep(next);
  };

  const done = step && manuscript === step.after ? step : null;
  const undone = step?.replaced && manuscript === step.before ? step : null;
  return {
    replace,
    /** What the last replacement did, while the manuscript is as it left it. */
    outcome: done && { replaced: done.replaced, skipped: done.skipped },
    undo: done?.replaced ? onUndo : undefined,
    redo: undone ? onRedo : undefined,
  };
}
