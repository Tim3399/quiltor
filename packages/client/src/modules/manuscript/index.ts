export {
  chapterBreadcrumb,
  chaptersInBook,
  isChapterInBook,
  manuscriptStructure,
  orderedChapters,
} from "./binder/manuscriptTree";
export type { BookLayoutSettings } from "./bookLayout";
export { DEFAULT_BOOK_LAYOUT } from "./bookLayout";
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
export { duePlan } from "./dueDate";
export { wordsWrittenOn } from "./writingDays";
export { bookWordCount } from "./writingGoals";
export type { ManuscriptEditorSessionState } from "./workspaceTypes";

/** For `apps/design-gallery` only; loaded on demand so no part of it reaches the application. */
export const loadWritingStyleScene = () => import("./WritingStyleScene");

export const loadWritingGoalsDialog = () =>
  import("./WritingGoalsDialog").then(({ WritingGoalsDialog }) => ({
    default: WritingGoalsDialog,
  }));

export const loadTextWorkspace = () =>
  import("./TextWorkspace").then(({ TextWorkspace }) => ({ default: TextWorkspace }));
