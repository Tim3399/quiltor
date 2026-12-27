import { useState } from "react";
import type { FigureNode } from "../story-world";
import type { Manuscript } from "./model";
import { type ChapterReplacement, replaceInManuscript } from "./replace";
import type { ManuscriptUpdate } from "./workspaceTypes";

export interface ReplaceOutcome {
  replaced: number;
  skipped: number;
  /** Titles of the chapters that had another text than the author saw. */
  leftOut: string[];
  /** The state before was a version already, under a name of its own. */
  heldBefore?: boolean;
}

/** One replacement: the manuscript it was made in, and what came of it. */
type ReplaceStep = ReplaceOutcome & {
  places: ChapterReplacement[];
  replacement: string;
  before?: Manuscript;
  after?: Manuscript;
};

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

  const replace = (places: ChapterReplacement[], replacement: string, heldBefore = false) => {
    // Filled in by the update, which runs before the next render reads it.
    const next: ReplaceStep = {
      places,
      replacement,
      replaced: 0,
      skipped: 0,
      leftOut: [],
      heldBefore,
    };
    onUpdate(
      (latest) => {
        const { manuscript: after, ...outcome } = replaceInManuscript(
          latest,
          places,
          replacement,
          nodes,
        );
        Object.assign(next, outcome, { before: latest, after });
        return after;
      },
      { replacesText: true, separateHistoryStep: true },
    );
    setStep(next);
  };

  const done = step && manuscript === step.after ? step : null;
  const undone = step?.replaced && manuscript === step.before ? step : null;
  return {
    replace,
    /** The replacement that is the newest step of the manuscript, or was just taken back. */
    step,
    /** What the last replacement did, while the manuscript is as it left it. */
    outcome: done,
    undo: done?.replaced ? onUndo : undefined,
    redo: undone ? onRedo : undefined,
  };
}
