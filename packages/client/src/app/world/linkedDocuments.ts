import {
  addDeterministicMentions,
  type Manuscript,
  normalizeMarks,
  reconcileMentions,
} from "../../modules/manuscript";
import type { FigureState } from "../../modules/story-world";
import type { StoryboardState } from "../../modules/storyboard";

export type LoadedWorldDocuments = {
  manuscript: Manuscript;
  figures: FigureState;
  storyboards: StoryboardState;
  orphanedMentions: number;
};

/** The stored documents as the page shows them: mentions and marks brought in line with them. */
export function linkedDocuments(
  manuscript: Manuscript,
  figures: FigureState,
  storyboards: StoryboardState,
): LoadedWorldDocuments {
  const reconciled = reconcileMentions(manuscript, figures.nodes);
  return {
    manuscript: {
      ...reconciled.manuscript,
      chapters: reconciled.manuscript.chapters.map((chapter) => ({
        ...chapter,
        mentions: addDeterministicMentions(chapter.body, chapter.mentions || [], figures.nodes),
        ...(chapter.marks ? { marks: normalizeMarks(chapter.marks, chapter.body.length) } : {}),
      })),
    },
    figures,
    storyboards,
    orphanedMentions: reconciled.orphanedCount,
  };
}
