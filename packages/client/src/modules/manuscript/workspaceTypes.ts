import type { ReactNode } from "react";
import type { TextSearchTarget, ViewportMode, Workspace } from "../../shared";
import type { FigureState } from "../story-world";
import type {
  EditorScrollAnchor,
  EditorTextSelection,
  EditorViewSelection,
} from "./ManuscriptEditor";
import type { Manuscript } from "./model";

/** Volatile view data only; owned by the active world workspace, never persisted. */
export interface ManuscriptEditorSessionState {
  chapterId: string;
  selection: EditorViewSelection;
  scrollTop: number;
  /** The same position in document coordinates; preferred over `scrollTop` on restore. */
  scrollAnchor?: EditorScrollAnchor | null;
}

export type ManuscriptChapterFilter = "all" | "in-book" | "set-aside";

export type ManuscriptUpdate = (
  next: (manuscript: Manuscript) => Manuscript,
  options?: {
    /** Void once another text was loaded. */
    onlyInEpoch?: number;
    /** The change is not the author's typing: an open editor shows it. */
    replacesText?: boolean;
    /** The change gets an undo step of its own. */
    separateHistoryStep?: boolean;
  },
) => void;

export interface TextWorkspaceProps {
  worldTitle?: string;
  /** False while the application is still loading the world's documents. Defaults to true. */
  documentsReady?: boolean;
  manuscript: Manuscript;
  figures: FigureState;
  orphanedMentions?: number;
  onChange: (value: Manuscript) => void;
  /** Changes the manuscript as it is by then; void outside the given epoch. */
  onUpdate?: ManuscriptUpdate;
  /** Counts the texts that came from outside the editor; see `useHistoryState`. */
  epoch?: number;
  onOpenEntity?: (target: { workspace: Workspace; id: string }) => void;
  currentChapterId?: string;
  onCurrentChapterId?: (chapterId: string) => void;
  sessionState?: ManuscriptEditorSessionState | null;
  onSessionStateChange?: (state: ManuscriptEditorSessionState) => void;
  focus: boolean;
  onFocus: (value: boolean) => void;
  targetId?: string;
  targetRequestId?: number;
  textSearch?: TextSearchTarget;
  /** The text of a cited passage to open the chapter at (T-432). */
  passage?: string;
  /** Not 0: the palette asks for the trash. */
  openChapterTrashToken?: number;
  onChapterTrashOpened?: () => void;
  /** Not 0: the shortcut or the palette asks for the replace bar. */
  replaceRequest?: number;
  onReplaceRequestTaken?: () => void;
  chapterFilter?: ManuscriptChapterFilter;
  onChapterFilter?: (filter: ManuscriptChapterFilter) => void;
  onUndo?: () => void;
  onRedo?: () => void;
  canUndo?: boolean;
  canRedo?: boolean;
  onSave?: () => Promise<void>;
  /** Opens the goals of the book, a dialog of the application: the palette opens it too. */
  onOpenWritingGoals?: () => void;
  onOpenGarden?: () => void;
  /** The small writing garden, below the list of chapters. */
  garden?: ReactNode;
  viewportMode?: ViewportMode;
  binderOpen?: boolean;
  onBinderOpen?: (open: boolean) => void;
  inspectorOpen?: boolean;
  onInspectorOpen?: (open: boolean) => void;
  sidebarWidth?: number;
  onSidebarWidth?: (width: number) => void;
  inspectorWidth?: number;
  /** False in the example world's preview, which keeps no versions (T-214, T-86). */
  versionsAvailable?: boolean;
  onInspectorWidth?: (width: number) => void;
}

export type HelperMode = "lookup" | "check" | "style" | "insert";
export type WritingTool = "lookup" | "synonyms" | "translate";
export type WorkspaceSelection = EditorTextSelection & { chapterId: string; revision: string };
