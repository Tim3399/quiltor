import type { WritingAssistanceLookupResult, WritingAssistanceStatus } from "../../platform";
import type { FigureNode, FigureState } from "../story-world";
import type { scanEntityMentions } from "./mentions";
import type { Chapter, Manuscript, WritingIssue } from "./model";
import type { StyleSettingsPatch } from "./StyleInspectorPanel";
import type { StyleCheck } from "./useStyleCheck";
import type { HelperMode, WritingTool } from "./workspaceTypes";

export type AmbiguousMention = ReturnType<typeof scanEntityMentions>["ambiguous"][number];
export type WritingLocale = "de-DE" | "en-GB";
export type AssistancePhase = "idle" | "loading" | "installing" | "error";
export type GrammarPhase =
  | "idle"
  /** A check of the text shown is still due: waiting for the pause after typing or a 429. */
  | "pending"
  | "checking"
  | "installing"
  | "unavailable"
  | "error";

export interface WritingAidInspectorProps {
  current: Chapter;
  manuscript: Manuscript;
  figures: FigureState;
  orphanedMentions: number;
  helperModes: HelperMode[];
  activeMode: HelperMode;
  onMode: (mode: HelperMode) => void;
  selectionTool: WritingTool;
  writingLocale: WritingLocale;
  writingQuery: string;
  onWritingQuery: (value: string) => void;
  status: WritingAssistanceStatus | null;
  results: WritingAssistanceLookupResult[];
  assistancePhase: AssistancePhase;
  /** What failed, shown while `assistancePhase` is "error". */
  lookupError: string;
  /** The status request failed: neither panel can tell installed from missing. */
  statusFailed: boolean;
  onRetryStatus: () => void;
  replaceTarget: boolean;
  grammarIssues: WritingIssue[];
  selectedIssue: WritingIssue | null;
  grammarPhase: GrammarPhase;
  /** Whether the shown text is the one the last check answered for. */
  grammarChecked: boolean;
  /** What failed, shown while `grammarPhase` is "error". */
  grammarError: string;
  style: StyleCheck;
  /** Shows the place of a style finding in the text. */
  onRevealIssue?: (issue: WritingIssue, enter: boolean) => void;
  onStyleSettings: (patch: StyleSettingsPatch) => void;
  ambiguousMentions: AmbiguousMention[];
  symbolPicker: boolean;
  onSymbolPicker: (open: boolean) => void;
  onRunLookup: () => void;
  onChooseTool: (tool: WritingTool) => void;
  onLocale: (locale: WritingLocale) => void;
  onInstallData: () => void;
  onApplyValue: (value: string) => void;
  onCheckGrammar: () => void;
  onInstallGrammar: () => void;
  onSelectIssue: (issue: WritingIssue | null) => void;
  onApplyIssue: (issue: WritingIssue, replacement: string) => void;
  onGrammarMode: (mode: Manuscript["grammarMode"]) => void;
  onGrammarGroupsOff: (groups: string[]) => void;
  onInsertEntity: (entity: FigureNode) => void;
  onResolveAmbiguous: (candidate: AmbiguousMention, entity: FigureNode) => void;
  onManageTerms: () => void;
  onManageElements: () => void;
  onInsert: (value: string) => void;
  onToggleSymbol: (symbol: string, active: boolean) => void;
}
