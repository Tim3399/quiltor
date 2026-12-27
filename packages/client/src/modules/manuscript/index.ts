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
export { WritingGoalsDialog } from "./WritingGoalsDialog";
export { standardPages, wordCount } from "./wordCount";
export { duePlan } from "./dueDate";
export { wordsWrittenOn } from "./writingDays";
export { bookWordCount } from "./writingGoals";
export type { ManuscriptEditorSessionState } from "./workspaceTypes";

export const loadTextWorkspace = () =>
  import("./TextWorkspace").then(({ TextWorkspace }) => ({ default: TextWorkspace }));
