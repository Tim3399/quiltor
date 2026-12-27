import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import {
  quiltorClient,
  type WritingAssistanceLookupResult,
  type WritingAssistanceStatus,
} from "../../platform";
import { useLatest } from "../../shared/hooks/useLatest";
import { randomId } from "../../shared/id";
import type { FigureNode, FigureState } from "../story-world";
import { writingVocabulary } from "./autocomplete";
import { type ManuscriptEditorHandle, NO_ISSUES } from "./ManuscriptEditor";
import { addDeterministicMentions, scanEntityMentions } from "./mentions";
import type { Chapter, EntityMention, Manuscript, TextMark, WritingIssue } from "./model";
import { useStyleCheck } from "./useStyleCheck";
import type { HelperMode, WorkspaceSelection, WritingTool } from "./workspaceTypes";
import {
  isRateLimited,
  isSuperseded,
  retryAfterMs,
  writingAssistanceErrorMessage,
} from "./writingAssistanceErrors";

interface WritingAssistanceOptions {
  selectionKey: string;
  current?: Chapter;
  manuscript: Manuscript;
  figures: FigureState;
  onChange: (manuscript: Manuscript) => void;
  onUpdateCurrent: (patch: Partial<Chapter>, again?: boolean) => void;
  onInspectorOpen: (open: boolean) => void;
  /**
   * Show the writing aid -- not merely open the control column.
   *
   * Since the inspector has two sections, `onInspectorOpen(true)` is no longer enough: it
   * came up with the chapter section, and the lookup landed behind a tab nobody had
   * switched. One call that means both keeps the gap from coming back.
   */
  onShowWritingAid: () => void;
  /** The writing aid lies over the text when it is open. */
  coversText?: boolean;
  /** The writing aid stands beside the text, or may be called up over it. */
  writingAidShown?: boolean;
  onError: (message: string) => void;
}

/** The text a check was asked about. */
interface CheckedText {
  chapterId: string;
  body: string;
}

export function useWritingAssistance({
  selectionKey,
  current,
  manuscript,
  figures,
  onUpdateCurrent,
  onShowWritingAid,
  coversText = false,
  writingAidShown = true,
  onError,
}: WritingAssistanceOptions) {
  const { t } = useI18n();
  const editor = useRef<ManuscriptEditorHandle | null>(null);
  const lookupRequest = useRef<AbortController | null>(null);
  const grammarRequest = useRef<AbortController | null>(null);
  // Until when the server asked for quiet; the automatic check of a new text waits for it too.
  const quietUntil = useRef(0);
  // Read only, by the grammar request's callback, which resolves after later renders.
  const currentRef = useLatest(current);
  const [symbolPicker, setSymbolPicker] = useState(false);
  const [selection, setSelection] = useState<WorkspaceSelection | null>(null);
  const [selectionMenuOpen, setSelectionMenuOpen] = useState(false);
  const [writingSelection, setWritingSelection] = useState<WorkspaceSelection | null>(null);
  const [helperMode, setHelperMode] = useState<HelperMode>("lookup");
  const [selectionTool, setSelectionTool] = useState<WritingTool>("lookup");
  const [termsOpen, setTermsOpen] = useState(false);
  const [elementsOpen, setElementsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [locale, setLocale] = useState<"de-DE" | "en-GB">("de-DE");
  const [status, setStatus] = useState<WritingAssistanceStatus | null>(null);
  const [results, setResults] = useState<WritingAssistanceLookupResult[]>([]);
  const [phase, setPhase] = useState<"idle" | "loading" | "installing" | "error">("idle");
  // The text shown while `phase` is "error"; it names what failed instead of one
  // sentence for every cause.
  const [lookupError, setLookupError] = useState("");
  const [statusFailed, setStatusFailed] = useState(false);
  // What a check says holds for the text it was asked about and for no other. The text travels
  // with it, so nothing that changes the chapter -- typing, undo, redo, a renaming, another tab --
  // has to know that there is a list to drop.
  const [grammarFound, setGrammarFound] = useState<
    ({ issues: WritingIssue[] } & CheckedText) | null
  >(null);
  const [chosenIssue, setSelectedIssue] = useState<WritingIssue | null>(null);
  const [grammarPhase, setGrammarPhase] = useState<
    "idle" | "checking" | "installing" | "unavailable" | "error"
  >("idle");
  const [grammarError, setGrammarError] = useState("");
  // The pause a `429 writing_assistance.rate_limited` asked for, after which the text is
  // checked once more. A newer check, an edit or a switched item drops it for good, so one pause
  // never yields two retries. A fresh object per 429, so a second pause restarts the timer.
  const [grammarPause, setGrammarPause] = useState<({ ms: number } & CheckedText) | null>(null);
  const ofThisText = <Checked extends CheckedText>(checked: Checked | null) =>
    checked && checked.chapterId === current?.id && checked.body === current.body ? checked : null;
  const foundHere = ofThisText(grammarFound);
  const grammarIssues = foundHere?.issues ?? NO_ISSUES;
  const selectedIssue = grammarIssues.find((issue) => issue.id === chosenIssue?.id) ?? null;
  // Dropped, not only hidden: a text that comes back must not start a check by itself.
  if (grammarPause && !ofThisText(grammarPause)) setGrammarPause(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the vocabulary only reads `manuscript.words`; depending on the whole manuscript would rebuild it on every keystroke
  const vocabulary = useMemo(
    () => writingVocabulary(manuscript, figures),
    [manuscript.words, figures.nodes],
  );
  const ambiguousMentions = useMemo(
    () =>
      current
        ? scanEntityMentions(current.body, figures.nodes, () => "").ambiguous.filter(
            (candidate) =>
              !(current.mentions || []).some(
                (mention) => candidate.from < mention.to && candidate.to > mention.from,
              ),
          )
        : [],
    [current, figures.nodes],
  );

  // Switching the edited item resets all selection-bound state. Adjusted during render, so the
  // new item never paints the previous item's selection or query; only the outward part, the
  // grammar request that belongs to the old item, is aborted in an effect.
  const [seenSelectionKey, setSeenSelectionKey] = useState(selectionKey);
  if (seenSelectionKey !== selectionKey) {
    setSeenSelectionKey(selectionKey);
    setSelection(null);
    setSelectionMenuOpen(false);
    setWritingSelection(null);
    setQuery("");
    setResults([]);
    setGrammarFound(null);
    setSelectedIssue(null);
    setGrammarPause(null);
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: the item and its text are triggers: a change of either aborts the grammar request of the old one
  useEffect(() => {
    grammarRequest.current?.abort();
  }, [selectionKey, current?.body]);

  // Without a status the panels cannot tell installed from missing, so a failed
  // request is shown with a way to ask again rather than left as an empty panel.
  const loadStatus = useCallback(() => {
    void quiltorClient.application.writingAssistance
      .status()
      .then((next) => {
        setStatus(next);
        setStatusFailed(false);
      })
      .catch(() => setStatusFailed(true));
  }, []);
  const retryStatus = () => {
    setStatusFailed(false);
    loadStatus();
  };

  useEffect(() => {
    loadStatus();
    return () => lookupRequest.current?.abort();
  }, [loadStatus]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the selection fields are triggers: a changed writing selection aborts the lookup that belongs to the old one
  useEffect(
    () => () => lookupRequest.current?.abort(),
    [
      writingSelection?.chapterId,
      writingSelection?.from,
      writingSelection?.to,
      writingSelection?.revision,
    ],
  );

  const insert = (text: string) => {
    if (current) editor.current?.insert(text);
  };
  const insertEntity = (entity: FigureNode) => editor.current?.insertEntity(entity);
  const resolveAmbiguous = (candidate: (typeof ambiguousMentions)[number], entity: FigureNode) => {
    if (!current) return;
    const mention = {
      id: randomId(),
      elementId: entity.id,
      from: candidate.from,
      to: candidate.to,
      surface: candidate.surface,
      source: "helper" as const,
      confidence: 1,
    };
    onUpdateCurrent({
      mentions: [...(current.mentions || []), mention].sort((a, b) => a.from - b.from),
    });
  };
  const copyToClipboard = async (text: string): Promise<boolean> => {
    try {
      await quiltorClient.platform.clipboard.writeText(text);
      onError("");
      return true;
    } catch {
      onError(t("clipboardRefused"));
      return false;
    }
  };
  const lookupMode = (tool: WritingTool) =>
    tool === "lookup" ? "dictionary" : tool === "synonyms" ? "synonyms" : "translation";
  const runLookup = (tool = selectionTool, value = query, writingLocale = locale) => {
    const normalized = value.trim();
    if (!normalized || !status?.installed) return;
    lookupRequest.current?.abort();
    const request = new AbortController();
    lookupRequest.current = request;
    setPhase("loading");
    setResults([]);
    void quiltorClient.application.writingAssistance
      .lookup(
        tool === "translate" ? writingLocale : "de-DE",
        lookupMode(tool),
        normalized,
        request.signal,
      )
      .then((result) => {
        if (lookupRequest.current === request) {
          setResults(result.results);
          setPhase("idle");
        }
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setLookupError(writingAssistanceErrorMessage(error, "lookup", t));
        setPhase("error");
      });
  };
  const liveSelection =
    selection &&
    current &&
    selection.chapterId === current.id &&
    selection.revision === current.body
      ? selection
      : null;
  const heldSelection =
    writingSelection &&
    current &&
    writingSelection.chapterId === current.id &&
    writingSelection.revision === current.body
      ? writingSelection
      : null;
  const replaceTarget = heldSelection || liveSelection;
  const openTool = (tool: WritingTool) => {
    if (!liveSelection) return;
    const selectedText = liveSelection;
    setSelectionMenuOpen(false);
    setWritingSelection(selectedText);
    setSelectionTool(tool);
    setQuery(selectedText.text);
    setHelperMode("lookup");
    onShowWritingAid();
    requestAnimationFrame(() => runLookup(tool, selectedText.text, locale));
  };
  const chooseTool = (tool: WritingTool) => {
    setSelectionTool(tool);
    if (liveSelection) setWritingSelection(liveSelection);
    const value = liveSelection?.text ?? query;
    setQuery(value);
    runLookup(tool, value, locale);
  };
  const changeLocale = (value: "de-DE" | "en-GB") => {
    setLocale(value);
    runLookup(selectionTool, query, value);
  };
  const installData = () => {
    setPhase("installing");
    void quiltorClient.application.writingAssistance
      .installData()
      .then(() => quiltorClient.application.writingAssistance.status())
      .then((nextStatus) => {
        setStatus(nextStatus);
        setPhase("idle");
      })
      .catch((error) => {
        setLookupError(writingAssistanceErrorMessage(error, "lookup", t));
        setPhase("error");
      });
  };
  const applyValue = (text: string) => {
    if (!replaceTarget) return insert(text);
    if (
      editor.current?.replaceSelection(
        replaceTarget.from,
        replaceTarget.to,
        replaceTarget.text,
        text,
      )
    ) {
      setSelection(null);
      setWritingSelection(null);
    }
  };
  const grammarErrorMessage = (error: unknown) =>
    writingAssistanceErrorMessage(error, "grammar", t, status?.grammar?.javaRequired);
  const projectWords = () => [
    ...(manuscript.words || []).map((item) => (typeof item === "string" ? item : item.w)),
    ...figures.nodes.map((node) => node.name),
  ];
  const checkGrammar = () => {
    if (!current || !status?.grammar?.available) {
      setGrammarPhase("unavailable");
      return;
    }
    grammarRequest.current?.abort();
    setGrammarPause(null);
    const request = new AbortController();
    grammarRequest.current = request;
    const chapterId = current.id;
    const revision = current.body;
    setGrammarPhase("checking");
    setSelectedIssue(null);
    void quiltorClient.application.writingAssistance
      .checkGrammar(revision, projectWords(), manuscript.grammarGroupsOff ?? [], request.signal)
      .then((result) => {
        if (grammarRequest.current !== request) return;
        // Also when its text is gone: without this the button waits for good.
        setGrammarPhase("idle");
        if (currentRef.current?.id === chapterId && currentRef.current.body === revision) {
          const issues = result.issues.map((issue) => ({
            ...issue,
            words: revision.slice(issue.from, issue.to),
          }));
          setGrammarFound({ chapterId, body: revision, issues });
        }
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") {
          // Its text is gone and no newer check runs: without this the button waits for good.
          if (grammarRequest.current === request) setGrammarPhase("idle");
          return;
        }
        if (isSuperseded(error)) {
          // A newer check of this tab replaced this one; it brings the answer, so no retry.
          if (grammarRequest.current === request) setGrammarPhase("idle");
          return;
        }
        if (isRateLimited(error)) {
          // Not a failure the author has to read: the server only asks for a pause. The last
          // issues stay, and the newest text is checked once the pause is over.
          if (grammarRequest.current !== request) return;
          setGrammarPhase("idle");
          const ms = retryAfterMs(error);
          quietUntil.current = Date.now() + ms;
          setGrammarPause({ ms, chapterId, body: revision });
          return;
        }
        setGrammarError(grammarErrorMessage(error));
        setGrammarPhase("error");
      });
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: `grammarPause` is the trigger; `checkGrammar` is recreated every render, and an edit drops the pause anyway
  useEffect(() => {
    if (!grammarPause) return;
    const timeout = window.setTimeout(checkGrammar, grammarPause.ms);
    return () => window.clearTimeout(timeout);
  }, [grammarPause]);
  const installGrammar = () => {
    setGrammarPhase("installing");
    void quiltorClient.application.writingAssistance
      .installGrammar()
      .then(() => quiltorClient.application.writingAssistance.status())
      .then((nextStatus) => {
        setStatus(nextStatus);
        setGrammarPhase("idle");
      })
      .catch((error) => {
        setGrammarError(grammarErrorMessage(error));
        setGrammarPhase("error");
      });
  };
  const applyIssue = (issue: WritingIssue, replacement: string) => {
    if (!current || !issue.words) return;
    if (current.body.slice(issue.from, issue.to) !== issue.words) {
      setGrammarFound(
        (found) =>
          found && { ...found, issues: found.issues.filter((other) => other.id !== issue.id) },
      );
      return;
    }
    if (!editor.current?.replaceSelection(issue.from, issue.to, issue.words, replacement)) return;
    setGrammarFound(null);
    setSelectedIssue(null);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: `checkGrammar` is recreated every render; the debounced check must restart only when the text, chapter, mode, rule groups or availability changes
  useEffect(() => {
    // The print page of an export shows no issues, and its session may not ask (T-555).
    if (new URLSearchParams(window.location.search).get("bookRender") === "1") return;
    if (manuscript.grammarMode !== "automatic" || !current?.body || !status?.grammar?.available)
      return;
    const quiet = quietUntil.current - Date.now();
    const timeout = window.setTimeout(checkGrammar, Math.max(900, quiet));
    return () => {
      window.clearTimeout(timeout);
      grammarRequest.current?.abort();
    };
  }, [
    current?.id,
    current?.body,
    manuscript.grammarMode,
    manuscript.grammarGroupsOff?.join("\n"),
    status?.grammar?.available,
  ]);

  // A live selection fills the query, also when the same text is selected somewhere else, so the
  // key carries the position. Handled during render: the query is part of the commit that shows
  // the selection.
  const liveSelectionKey = liveSelection?.text
    ? `${liveSelection.from}\u0000${liveSelection.text}`
    : "";
  const [seenLiveSelectionKey, setSeenLiveSelectionKey] = useState("");
  if (liveSelectionKey !== seenLiveSelectionKey) {
    setSeenLiveSelectionKey(liveSelectionKey);
    if (liveSelection?.text) setQuery(liveSelection.text);
  }

  const style = useStyleCheck(current, manuscript, status);
  const grammarSupported = status?.grammar?.supported !== false;
  const helperModes: HelperMode[] = grammarSupported
    ? ["lookup", "check", "style", "insert"]
    : ["lookup", "style", "insert"];
  const activeMode: HelperMode = helperModes.includes(helperMode) ? helperMode : "lookup";

  const onEditorChange = (
    body: string,
    mentions: EntityMention[],
    marks: TextMark[],
    again = false,
  ) => {
    if (current && body !== current.body) setWritingSelection(null);
    const patch = {
      body,
      mentions: addDeterministicMentions(body, mentions, figures.nodes),
      marks,
    };
    if (again) onUpdateCurrent(patch, true);
    else onUpdateCurrent(patch);
  };

  // "No open issues" must not be said about a text whose check is still to come (F-268-29).
  const grammarDue =
    grammarPause !== null ||
    (manuscript.grammarMode === "automatic" &&
      !!current?.body &&
      !!status?.grammar?.available &&
      foundHere === null);

  return {
    editor,
    selection,
    selectionMenuOpen,
    setSelectionMenuOpen,
    writingSelection,
    liveSelection,
    heldSelection,
    selectionTool,
    helperModes,
    activeMode,
    setHelperMode,
    termsOpen,
    elementsOpen,
    setElementsOpen,
    setTermsOpen,
    symbolPicker,
    setSymbolPicker,
    query,
    setQuery,
    locale,
    status,
    results,
    phase,
    lookupError,
    statusFailed,
    retryStatus,
    grammarIssues,
    // One set of marks at a time, that of the open section: a mark is never both. Style marks
    // whole sentences, so they go with the writing aid, and the grammar marks stand again.
    // Where the column covers the text, the closed sheet leaves the style section chosen: an
    // empty style run must not take the grammar marks away with it.
    markedIssues:
      activeMode === "style" && writingAidShown && (style.issues.length > 0 || !coversText)
        ? style.issues
        : grammarIssues,
    style,
    grammarChecked: foundHere !== null,
    selectedIssue,
    setSelectedIssue,
    grammarPhase: grammarPhase === "idle" && grammarDue ? ("pending" as const) : grammarPhase,
    grammarError,
    vocabulary,
    ambiguousMentions,
    insert,
    insertEntity,
    resolveAmbiguous,
    copyToClipboard,
    runLookup,
    chooseTool,
    changeLocale,
    installData,
    applyValue,
    checkGrammar,
    installGrammar,
    applyIssue,
    openTool,
    onEditorChange,
    onSelection: (next: WorkspaceSelection | null) => {
      setSelection(next);
      if (!next) setSelectionMenuOpen(false);
    },
    onSelectionMenu: (next: WorkspaceSelection) => {
      setSelection(next);
      setSelectionMenuOpen(true);
    },
    onIssue: (issue: WritingIssue) => {
      if (issue.style) style.select(issue);
      else setSelectedIssue(issue);
      setHelperMode(issue.style ? "style" : "check");
      // A style mark is a whole sentence the author came to revise: a tap into it must not
      // cover it. The finding is open once the writing aid is.
      if (!issue.style || !coversText) onShowWritingAid();
    },
  };
}
