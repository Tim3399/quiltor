import type { Manuscript } from "../../modules/manuscript";
import type { FigureState } from "../../modules/story-world";
import type { StoryboardState } from "../../modules/storyboard";
import { quiltorClient, type StoredRevisions, type VersionedDocument } from "../../platform";

const ATTEMPTS = 3;

export interface StoredDocuments {
  manuscript: VersionedDocument<Manuscript>;
  figures: VersionedDocument<FigureState>;
  storyboards: VersionedDocument<StoryboardState>;
}

const same = (a: StoredRevisions, b: StoredRevisions) =>
  a.manuscript === b.manuscript && a.figures === b.figures && a.storyboards === b.storyboards;

/**
 * The three documents of one moment. Each is read on its own, so a restore may come in between;
 * every write raises a revision, so the same three numbers before and after mean nothing did.
 * Null where the stored state did not hold still (plan 3.3, counterexample A).
 */
export async function readStoredDocuments(): Promise<StoredDocuments | null> {
  const { documents, manuscript, storyWorld, storyboards } = quiltorClient.application;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const before = await documents.storedRevisions();
    const [text, figures, boards] = await Promise.all([
      manuscript.peek(),
      storyWorld.peek(),
      storyboards.peek(),
    ]);
    const after = await documents.storedRevisions();
    const read = {
      manuscript: text.revision,
      figures: figures.revision,
      storyboards: boards.revision,
    };
    if (same(before, after) && same(read, after))
      return { manuscript: text, figures, storyboards: boards };
  }
  return null;
}
