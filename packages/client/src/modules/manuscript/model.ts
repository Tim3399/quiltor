import type { NoteMark, NoteReference } from "../../shared";
import type { BookLayoutSettings } from "./bookLayout";

type WritingLocale = "de-DE";

type ManuscriptImportWarningCode =
  | "images"
  | "hyperlinks"
  | "headers_footers"
  | "footnotes_endnotes"
  | "comments"
  | "numbering"
  | "fields"
  | "formatting";

interface ManuscriptImportSourceProvenanceBase {
  fileName: string;
  sourceSha256: string;
  importedAt: string;
  counts: {
    sourceWords: number;
    sourceParagraphs: number;
    importedWords: number;
    importedParagraphs: number;
    [key: string]: unknown;
  };
  warnings: Array<{
    code: ManuscriptImportWarningCode;
    count: number;
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

/** @public Named by declaration emit for exported return types (TS4058). */
export type ManuscriptImportSourceProvenance = ManuscriptImportSourceProvenanceBase &
  ({ version: 1; format: "docx" } | { version: 2; format: "docx" | "markdown" | "txt" });

export interface EntityMention {
  id: string;
  elementId: string;
  from: number;
  to: number;
  surface: string;
  source: "completion" | "helper" | "deterministic" | "llm-assisted";
  confidence: number;
}

export type TextMarkKind = "bold" | "italic";

export interface TextMark {
  from: number;
  to: number;
  kind: TextMarkKind;
}

export interface ChapterStoryTime {
  startMomentId: string;
  endMomentId?: string;
  [key: string]: unknown;
}

export interface Chapter {
  id: string;
  inBook?: boolean;
  title: string;
  body: string;
  note: string;
  noteReferences?: NoteReference[];
  noteMarks?: NoteMark[];
  storyTime?: ChapterStoryTime;
  mentions?: EntityMention[];
  marks?: TextMark[];
  /** How many words the author wants this chapter to have. */
  wordTarget?: number;
  [key: string]: unknown;
}

export interface ChapterFolder {
  id: string;
  title: string;
  [key: string]: unknown;
}

export type ManuscriptTreeItem =
  | {
      id: string;
      kind: "chapter";
      chapterId: string;
      parentFolderId?: string;
      position: number;
      [key: string]: unknown;
    }
  | {
      id: string;
      kind: "folder";
      folderId: string;
      parentFolderId?: string;
      position: number;
      [key: string]: unknown;
    };

export interface ManuscriptStructure {
  folders: ChapterFolder[];
  items: ManuscriptTreeItem[];
  [key: string]: unknown;
}

export interface ChapterTrashEntry {
  chapter: Chapter;
  deletedAt: string;
  originalFolderPath: ChapterFolder[];
  treeItem: Extract<ManuscriptTreeItem, { kind: "chapter" }>;
  [key: string]: unknown;
}

type GrammarMode = "manual" | "automatic";

export type WritingIssue = {
  id: string;
  from: number;
  to: number;
  ruleId: string;
  category: string;
  message: string;
  replacements: string[];
  /** Found by the style run; its marks and its list are not those of the grammar check. */
  style?: boolean;
  /** The words the issue was found with; the check that asked for it adds them. */
  words?: string;
};

/** What the author wants to reach with the whole book (T-204).
 * @public Named by declaration emit for exported return types (TS4058). */
export interface WritingGoal {
  wordTarget?: number;
  dailyWords?: number;
  /** A day of the calendar, YYYY-MM-DD, without a time zone. */
  dueDate?: string;
  [key: string]: unknown;
}

/** What the writing garden cannot derive from the writing days (T-489). */
export interface WritingGarden {
  /** The words a day needs to count, each from its day on; ascending. */
  minimums?: { from: string; words: number; [key: string]: unknown }[];
  /** Days that have counted and stay, though the two others do not say so; ascending. */
  keptDays?: string[];
  [key: string]: unknown;
}

export interface Manuscript {
  chapters: Chapter[];
  importSource?: ManuscriptImportSourceProvenance;
  trash?: ChapterTrashEntry[];
  bookLayout?: BookLayoutSettings;
  structure?: ManuscriptStructure;
  language?: WritingLocale;
  grammarMode?: GrammarMode;
  words?: Array<string | { w: string; d?: string }>;
  /** Special characters the writer keeps in the insert panel. */
  activeSymbols?: string[];
  /** World elements the insert panel does not offer. */
  hiddenElements?: string[];
  /** Rule groups of the grammar check the author switched off. */
  grammarGroupsOff?: string[];
  /** Rule groups of the style run the author switched off. */
  styleGroupsOff?: string[];
  /** The author's thresholds of the style run, by rule group. */
  styleThresholds?: Record<string, number>;
  /** Words the author wants the style tab to report, and words it leaves alone. */
  styleWords?: string[];
  styleIgnoredWords?: string[];
  writingGoal?: WritingGoal;
  /** Words added minus words removed, by local calendar day (YYYY-MM-DD); 0 says it was written on. */
  writingDays?: Record<string, number>;
  writingGarden?: WritingGarden;
  [key: string]: unknown;
}
