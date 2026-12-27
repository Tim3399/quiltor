export {
  chapterBreadcrumb,
  chaptersInBook,
  isChapterInBook,
  manuscriptStructure,
  orderedChapters,
} from "./binder/manuscriptTree";
export type { BookLayoutSettings } from "./bookLayout";
export { DEFAULT_BOOK_LAYOUT } from "./bookLayout";
export { duePlan } from "./dueDate";
export { markedSegments, normalizeMarks } from "./marks";
export {
  addDeterministicMentions,
  reconcileMentions,
  replaceEntityMentions,
} from "./mentions";
export type {
  Chapter,
  EntityMention,
  Manuscript,
  TextMark,
  TextMarkKind,
  WritingIssue,
} from "./model";
export { textSearchRanges } from "./search";
export { standardPages, wordCount } from "./wordCount";
export type { ManuscriptEditorSessionState } from "./workspaceTypes";
export { wordsWrittenOn } from "./writingDays";
export { gardenOf } from "./writingGarden";
export { bookWordCount } from "./writingGoals";

/** For `apps/design-gallery` only; loaded on demand so no part of it reaches the application. */
export const loadWritingStyleScene = () => import("./WritingStyleScene");

export const loadWritingGoalsDialog = () =>
  import("./WritingGoalsDialog").then(({ WritingGoalsDialog }) => ({
    default: WritingGoalsDialog,
  }));

export const loadTextWorkspace = () =>
  import("./TextWorkspace").then(({ TextWorkspace }) => ({ default: TextWorkspace }));
