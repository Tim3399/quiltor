import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, ConfirmDialog, Toast, ToastRegion } from "../../design";
import { useI18n } from "../../i18n";
import {
  applicationErrorMessage,
  BOOK_PDF_TIMEOUT_CODE,
  FileSaveError,
  type ManuscriptExportPreset,
  quiltorClient,
  saveTextFile,
} from "../../platform";
import { currentViewportMode, shortcut } from "../../shared";
import { useLatest } from "../../shared/hooks/useLatest";
import { lookAtToday } from "../../shared/hooks/useToday";
import { uid } from "../../shared/id";
import { BookDocument } from "./BookDocument";
import { BookLayoutInspector } from "./BookLayoutInspector";
import {
  addChapterItem,
  chaptersInBook,
  flattenChapterIds,
  isChapterInBook,
  manuscriptStructure,
  orderedChapters,
} from "./binder/manuscriptTree";
import { resolveBookLayout } from "./bookLayout";
import { ChapterBinder } from "./ChapterBinder";
import { ChapterInspector } from "./ChapterInspector";
import { ChapterTrashDialog } from "./ChapterTrashDialog";
import { chapterPlacement } from "./chapterPlacement";
import { EditorSurface } from "./EditorSurface";
import { ElementsSheet } from "./ElementsSheet";
import { FocusPanels } from "./FocusPanels";
import type { ManuscriptEditorPosition } from "./ManuscriptEditor";
import { ManuscriptExportDialog } from "./ManuscriptExportDialog";
import { ManuscriptInspector, type ManuscriptInspectorRegister } from "./ManuscriptInspector";
import { ManuscriptToolbar } from "./ManuscriptToolbar";
import { markdownBody } from "./marks";
import type { Chapter, ManuscriptStructure } from "./model";
import { PrintPreviewWorkspace } from "./PrintPreviewWorkspace";
import { ReplaceInBookDialog } from "./ReplaceInBookDialog";
import { type ChapterReplacement, splitLinkedHits } from "./replace";
import { SearchReplaceBar } from "./SearchReplaceBar";
import { SelectionActions } from "./SelectionActions";
import { TermsSheet } from "./TermsSheet";
import { moveChapterToTrash, restoreTrashedChapter } from "./trash";
import { useCaretThroughReplace } from "./useCaretThroughReplace";
import { useChapterHistory } from "./useChapterHistory";
import { useManuscriptReplace } from "./useManuscriptReplace";
import { useManuscriptSearch } from "./useManuscriptSearch";
import { usePassageTarget } from "./usePassageTarget";
import { useWorkspaceSizing } from "./useWorkspaceSizing";
import { useWritingAssistance } from "./useWritingAssistance";
import { WorkspaceLayout } from "./WorkspaceLayout";
import { WritingAidInspector } from "./WritingAidInspector";
import type { ManuscriptUpdate, TextWorkspaceProps } from "./workspaceTypes";
import { withWordsWritten } from "./writingDays";
import "./TextWorkspace.css";

/** Whether the chapter already holds everything the patch would set. */
function samePatch(chapter: Chapter, patch: Partial<Chapter>) {
  return (Object.keys(patch) as Array<keyof Chapter>).every(
    (key) =>
      chapter[key] === patch[key] || JSON.stringify(chapter[key]) === JSON.stringify(patch[key]),
  );
}

export function TextWorkspace({
  worldTitle,
  documentsReady = true,
  manuscript,
  figures,
  orphanedMentions = 0,
  onChange,
  onUpdate,
  epoch = 0,
  onOpenEntity,
  currentChapterId,
  onCurrentChapterId,
  sessionState,
  onSessionStateChange,
  focus,
  onFocus,
  targetId,
  targetRequestId,
  textSearch,
  passage,
  openChapterTrashToken = 0,
  onChapterTrashOpened,
  replaceRequest = 0,
  onReplaceRequestTaken,
  chapterFilter: controlledChapterFilter,
  onChapterFilter,
  onUndo,
  onRedo,
  canUndo = false,
  canRedo = false,
  onSave,
  onOpenWritingGoals,
  onOpenGarden,
  garden,
  viewportMode = currentViewportMode(),
  binderOpen: controlledBinderOpen,
  onBinderOpen,
  inspectorOpen: controlledInspectorOpen,
  onInspectorOpen,
  sidebarWidth = 246,
  onSidebarWidth,
  inspectorWidth = 294,
  onInspectorWidth,
  versionsAvailable = true,
}: TextWorkspaceProps) {
  const { t } = useI18n();
  const [localCurrentId, setLocalCurrentId] = useState(
    () => targetId ?? currentChapterId ?? sessionState?.chapterId ?? "",
  );
  // Application owns the chapter in the app; standalone workspaces keep their local fallback.
  const currentId = currentChapterId ?? localCurrentId;
  const setCurrentId = (id: string) => {
    if (currentChapterId === undefined) setLocalCurrentId(id);
    else onCurrentChapterId?.(id);
  };
  const [initialSessionState] = useState(() =>
    targetId || textSearch ? null : (sessionState ?? null),
  );
  const [titleFocusChapterId, setTitleFocusChapterId] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [lastDeletedId, setLastDeletedId] = useState("");
  const [localChapterFilter, setLocalChapterFilter] = useState<"all" | "in-book" | "set-aside">(
    "all",
  );
  const [localBinderOpen, setLocalBinderOpen] = useState(() => currentViewportMode() !== "compact");
  const [localInspectorOpen, setLocalInspectorOpen] = useState(
    () => currentViewportMode() === "wide",
  );
  const [pdfState, setPdfState] = useState<"idle" | "loading" | "error">("idle");
  const [pdfFailure, setPdfFailure] = useState<
    "bookPdfError" | "bookPdfSandboxError" | "bookPdfTimeoutError" | "bookPdfBusyError"
  >("bookPdfError");
  const [exportError, setExportError] = useState("");
  const [exportPreset, setExportPreset] = useState<ManuscriptExportPreset | null>(null);
  const [preview, setPreview] = useState(false);
  const [previewChapterId, setPreviewChapterId] = useState("");
  const [previewTargetChapterId, setPreviewTargetChapterId] = useState("");
  const [previewTargetRequestId, setPreviewTargetRequestId] = useState(0);
  const editorRestoreRef = useRef<{
    position?: ManuscriptEditorPosition;
    scrollTop: number;
  } | null>(null);
  const binderOpen = controlledBinderOpen ?? localBinderOpen;
  const inspectorOpen = controlledInspectorOpen ?? localInspectorOpen;
  const setBinderOpen = onBinderOpen ?? setLocalBinderOpen;
  const setInspectorOpen = onInspectorOpen ?? setLocalInspectorOpen;
  const chapterFilter = controlledChapterFilter ?? localChapterFilter;
  const setChapterFilter = onChapterFilter ?? setLocalChapterFilter;
  const structure = useMemo(() => manuscriptStructure(manuscript), [manuscript]);
  const [inspectorRegister, setInspectorRegister] =
    useState<ManuscriptInspectorRegister>("chapter");
  const chapters = useMemo(() => orderedChapters(manuscript), [manuscript]);
  const current = chapters.find((chapter) => chapter.id === currentId) ?? chapters[0];
  const history = useChapterHistory(current);
  const bookChapters = useMemo(() => chaptersInBook(manuscript), [manuscript]);
  const currentPosition = current ? bookChapters.indexOf(current) : -1;
  const previousChapter = currentPosition > 0 ? bookChapters[currentPosition - 1] : undefined;
  const nextChapter =
    currentPosition >= 0 && currentPosition < bookChapters.length - 1
      ? bookChapters[currentPosition + 1]
      : undefined;
  // Before the author can click: a passive effect may still wait on a slow machine, and would
  // then put the chapter shown at first over the one just chosen (T-714).
  useLayoutEffect(() => {
    onCurrentChapterId?.(current?.id || "");
  }, [current?.id, onCurrentChapterId]);
  // The navigation token is an event carried by a prop: each new value opens the trash once.
  // Handled during render, so the dialog is part of the same commit as the new token.
  const [seenTrashToken, setSeenTrashToken] = useState(0);
  if (seenTrashToken !== openChapterTrashToken) {
    setSeenTrashToken(openChapterTrashToken);
    if (openChapterTrashToken > 0) setTrashOpen(true);
  }
  // Given back: a manuscript that is shown again later must not open the trash once more.
  useEffect(() => {
    if (openChapterTrashToken) onChapterTrashOpened?.();
  }, [openChapterTrashToken, onChapterTrashOpened]);
  // The undo notice goes once its chapter has left the trash (restored or emptied elsewhere).
  if (lastDeletedId && !manuscript.trash?.some((entry) => entry.chapter.id === lastDeletedId)) {
    setLastDeletedId("");
  }
  // Every change is made from the state as it is, not as it was rendered: a text typed since
  // the last render must survive a note or a chapter moved in the same moment (T-454).
  const update: ManuscriptUpdate = (next, options) =>
    onUpdate ? onUpdate(next, options) : onChange(next(manuscript));
  const commitStructure = (nextStructure: ManuscriptStructure, added: Chapter[] = []) =>
    update((latest) => {
      const byId = new Map(
        [...latest.chapters, ...added].map((chapter) => [chapter.id, chapter] as const),
      );
      const ordered: Chapter[] = [];
      for (const id of flattenChapterIds(nextStructure)) {
        const chapter = byId.get(id);
        // The chapter left meanwhile; a structure that still names it is out of date.
        if (!chapter) return latest;
        ordered.push(chapter);
      }
      return { ...latest, chapters: ordered, structure: nextStructure };
    });
  // `again` repeats a report the editor has not got back. It changes nothing when it did arrive,
  // and is void once another text was loaded.
  const patchCurrent = (patch: Partial<Chapter>, again = false) => {
    if (!current) return;
    const { id } = current;
    const day = lookAtToday();
    update(
      (latest) => {
        const chapter = latest.chapters.find((candidate) => candidate.id === id);
        if (!chapter || (again && samePatch(chapter, patch))) return latest;
        const patched = { ...chapter, ...patch };
        const next = {
          ...latest,
          // As before: in the order of the structure, which names every chapter.
          structure: manuscriptStructure(latest),
          chapters: orderedChapters(latest).map((candidate) =>
            candidate.id === id ? patched : candidate,
          ),
        };
        // A body comes from the editor only: this is what the author writes.
        return withWordsWritten(next, chapter, patched, day);
      },
      again ? { onlyInEpoch: epoch } : undefined,
    );
  };
  // While the versions panel is open the editor shows a historical text, so only the writing
  // paths (body, title, writing aid) are held back. The chapter's metadata -- note, story time,
  // "in the book" -- is not part of that comparison and stays editable; dropping it here would
  // lose what the author typed without a word (T-180).
  const updateCurrent = (patch: Partial<Chapter>, again = false) =>
    !history.open && patchCurrent(patch, again);
  const writingAidShown =
    !focus && inspectorRegister === "writingAid" && (viewportMode === "compact" || inspectorOpen);
  const writing = useWritingAssistance({
    selectionKey: currentId,
    current,
    manuscript,
    figures,
    onChange,
    onUpdateCurrent: updateCurrent,
    onInspectorOpen: setInspectorOpen,
    onShowWritingAid: () => {
      setInspectorOpen(true);
      setInspectorRegister("writingAid");
    },
    // On a small screen the control column would lie over the text.
    coversText: viewportMode === "compact",
    // On a small screen the sheet may be closed with the marks standing; "Kapitel" takes them
    // away there too, or a tapped finding would not be what the sheet opens with.
    writingAidShown,
    onError: setExportError,
  });
  const search = useManuscriptSearch({
    chapters,
    current,
    targetId,
    targetRequestId,
    textSearch,
    editor: writing.editor,
    onCurrentId: setCurrentId,
    epoch,
  });
  const replacing = useManuscriptReplace({
    manuscript,
    nodes: figures.nodes,
    onUpdate: update,
    onUndo,
    onRedo,
  });
  useCaretThroughReplace({ editor: writing.editor, current, step: replacing.step });
  // The bar stands in the editor: not in the print preview, not beside an old version, and not
  // without a chapter.
  const canReplace = documentsReady && !preview && !history.open && Boolean(current);
  const openReplace = () => {
    if (canReplace) search.openReplace(writing.editor.current?.selectedText());
  };
  // A request of the application, taken once and then given back: the next mount of the workspace
  // must not take it again. In an effect, because the editor is asked for its selection.
  const openReplaceRef = useLatest(openReplace);
  const seenReplaceRequest = useRef(0);
  useEffect(() => {
    if (seenReplaceRequest.current === replaceRequest) return;
    seenReplaceRequest.current = replaceRequest;
    if (!replaceRequest) return;
    openReplaceRef.current();
    onReplaceRequestTaken?.();
  }, [replaceRequest, onReplaceRequestTaken]);
  if (search.replacing && history.open) search.reset();
  /** The new words, while the dialog with the hits of all chapters is open. */
  const [bookReplacement, setBookReplacement] = useState<string | null>(null);
  // After the dialog has given the focus back to its button: the text is what the author wants
  // to see now.
  const [bookReplaced, setBookReplaced] = useState(0);
  const { editor } = writing;
  useEffect(() => {
    if (bookReplaced) editor.current?.focus();
  }, [bookReplaced, editor]);
  const chapterHits = useMemo(
    () => splitLinkedHits(search.currentMatches, current?.mentions),
    [search.currentMatches, current?.mentions],
  );
  const { passageMissing, dismissPassageMissing } = usePassageTarget({
    passage,
    targetId,
    targetRequestId,
    targetExists: chapters.some((chapter) => chapter.id === targetId),
    current,
    editor: writing.editor,
  });
  const { layoutRef, editorBalance } = useWorkspaceSizing({
    viewportMode,
    focus,
    historyOpen: history.open,
    binderOpen,
    inspectorOpen,
    hasCurrent: Boolean(current),
    sidebarWidth,
    inspectorWidth,
  });

  useEffect(() => {
    if (!history.open) return;
    const blockHistoryMutation = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", blockHistoryMutation, true);
    return () => window.removeEventListener("keydown", blockHistoryMutation, true);
  }, [history.open]);
  if (new URLSearchParams(window.location.search).get("bookRender") === "1") {
    return <BookDocument worldTitle={worldTitle} manuscript={manuscript} />;
  }

  const setPrintPreview = (next: boolean) => {
    if (next) {
      const scroller = layoutRef.current?.querySelector<HTMLElement>(".editor-scroll");
      editorRestoreRef.current = {
        position: writing.editor.current
          ? { ...writing.editor.current.getPosition(), focused: true }
          : undefined,
        scrollTop: scroller?.scrollTop ?? 0,
      };
      setPreviewChapterId(current?.id ?? "");
      setPreviewTargetChapterId(current?.id ?? "");
      setPreviewTargetRequestId((requestId) => requestId + 1);
      if (focus) onFocus(false);
      writing.setSelectionMenuOpen(false);
      setPreview(true);
      return;
    }
    setPreview(false);
    requestAnimationFrame(() => {
      const restore = editorRestoreRef.current;
      if (!restore) return;
      if (restore.position) writing.editor.current?.restorePosition(restore.position);
      requestAnimationFrame(() => {
        const scroller = layoutRef.current?.querySelector<HTMLElement>(".editor-scroll");
        if (scroller) scroller.scrollTop = restore.scrollTop;
        editorRestoreRef.current = null;
      });
    });
  };

  const addChapter = () => {
    const chapter = {
      id: uid("c"),
      title: "",
      body: "",
      note: "",
    };
    commitStructure(addChapterItem(structure, chapter.id, uid("tree")), [chapter]);
    setCurrentId(chapter.id);
    setTitleFocusChapterId(chapter.id);
  };
  const removeChapter = () => {
    if (!current) return;
    const deletedAt = new Date().toISOString();
    const index = chapters.indexOf(current);
    const nextChapters = chapters.filter((chapter) => chapter.id !== current.id);
    setCurrentId(nextChapters[Math.min(index, nextChapters.length - 1)]?.id ?? "");
    const { id } = current;
    update((latest) =>
      latest.chapters.some((chapter) => chapter.id === id)
        ? moveChapterToTrash(latest, id, deletedAt)
        : latest,
    );
    setLastDeletedId(current.id);
    setDeleteOpen(false);
  };
  const runExport = (task: Promise<void>) => {
    void task
      .then(() => setExportError(""))
      .catch((error) => setExportError(applicationErrorMessage(error)));
  };
  const exportAll = () =>
    runExport(
      saveTextFile(
        quiltorClient.platform,
        `${t("fileManuscript")}-${new Date().toISOString().slice(0, 10)}.md`,
        bookChapters
          .map(
            (chapter) =>
              `# ${chapter.title || t("untitled")}\n\n${markdownBody(chapter.body, chapter.marks).trim()}\n`,
          )
          .join("\n"),
        t("exportFailed"),
      ),
    );
  const printBook = async () => {
    setPdfState("loading");
    setExportError("");
    try {
      await onSave?.();
      await quiltorClient.application.documents.bookPdf();
      setPdfState("idle");
    } catch (error) {
      // The PDF was made and only its file failed: that reason is already worded.
      if (error instanceof FileSaveError) {
        setExportError(error.message);
        setPdfState("idle");
        return;
      }
      const code = (error as { code?: unknown } | null)?.code;
      setPdfFailure(
        code === "pdf.sandbox_unavailable"
          ? "bookPdfSandboxError"
          : // Another PDF is being rendered (T-550) or every one-shot token is taken (D-667).
            code === "pdf.render_busy"
            ? "bookPdfBusyError"
            : code === BOOK_PDF_TIMEOUT_CODE ||
                (code === "pdf.render_failed" &&
                  (error as { params?: { category?: unknown } }).params?.category === "timeout")
              ? "bookPdfTimeoutError"
              : "bookPdfError",
      );
      setPdfState("error");
    }
  };

  const replaceMatches = (matches: typeof search.currentMatches, replacement: string) => {
    if (!current || !canReplace) return;
    const { body } = current;
    const hits = matches.map(({ from, to }) => ({ from, to, text: body.slice(from, to) }));
    replacing.replace([{ chapterId: current.id, hits }], replacement);
  };
  // The version to go back to once the undo steps are gone.
  const keepBeforeReplace = async (name: string) => {
    await onSave?.();
    const { created } = await quiltorClient.application.backup.saveSnapshot(name);
    return created;
  };
  const replaceInBook = (
    places: ChapterReplacement[],
    replacement: string,
    heldBefore: boolean,
  ) => {
    replacing.replace(places, replacement, heldBefore);
    search.changeQuery(search.query);
    setBookReplacement(null);
    setBookReplaced((count) => count + 1);
  };
  // The first press only goes to a hit: the author sees what the next one replaces.
  const replaceActive = (replacement: string) => {
    const match = search.activeMatch;
    if (
      !match ||
      match.chapterId !== current?.id ||
      current.body.slice(match.from, match.to) === replacement
    )
      return search.navigate(1);
    replaceMatches([match], replacement);
    search.replaced(match, replacement);
  };
  const replaceBar = search.replacing ? (
    <SearchReplaceBar
      query={search.query}
      chapterId={current?.id}
      options={search.options}
      opened={search.opened}
      current={search.activeMatch ? search.activeIndex + 1 : 0}
      total={search.matches.length}
      activeLinked={Boolean(search.activeMatch && chapterHits.linked.includes(search.activeMatch))}
      freeCount={chapterHits.free.length}
      linkedCount={chapterHits.linked.length}
      outcome={replacing.outcome}
      onQuery={search.changeQuery}
      onOptions={search.changeOptions}
      onNavigate={search.navigate}
      onReplace={replaceActive}
      onReplaceAll={(replacement, includeLinked) => {
        replaceMatches(includeLinked ? search.currentMatches : chapterHits.free, replacement);
        search.changeQuery(search.query);
      }}
      onReplaceInBook={setBookReplacement}
      onUndo={replacing.undo}
      onRedo={replacing.redo}
      onClose={search.close}
    />
  ) : undefined;

  // Binder and inspector show the same commands; the answer lives in one place.
  const placement = chapterPlacement(structure, current);
  const exportCurrent = () => {
    if (!current) return;
    runExport(
      saveTextFile(
        quiltorClient.platform,
        `${current.title || t("chapter")}.md`,
        `# ${current.title}

${markdownBody(current.body, current.marks)}
`,
        t("exportFailed"),
      ),
    );
  };
  const chapterActions = current
    ? {
        title: current.title || t("untitled"),
        canMoveUp: placement.canMoveUp,
        canMoveDown: placement.canMoveDown,
        onMoveUp: () => {
          const next = placement.move(-1);
          if (next) commitStructure(next);
        },
        onMoveDown: () => {
          const next = placement.move(1);
          if (next) commitStructure(next);
        },
        onExport: exportCurrent,
        inBook: isChapterInBook(current),
        onToggleInBook: () => patchCurrent({ inBook: !isChapterInBook(current) }),
        onDelete: () => setDeleteOpen(true),
      }
    : undefined;

  const previewCurrent = chapters.find((chapter) => chapter.id === previewChapterId) ?? current;
  const binder = (
    <ChapterBinder
      manuscript={manuscript}
      current={preview ? previewCurrent : current}
      timeline={figures.timeline}
      timeSystem={figures.timeSystem}
      viewportMode={viewportMode}
      chapterActions={preview ? undefined : chapterActions}
      onClose={() => setBinderOpen(false)}
      onSelect={
        preview
          ? (chapterId) => {
              setPreviewChapterId(chapterId);
              setPreviewTargetChapterId(chapterId);
              setPreviewTargetRequestId((requestId) => requestId + 1);
            }
          : setCurrentId
      }
      onStructureChange={(nextStructure) => commitStructure(nextStructure)}
      garden={garden}
      onOpenTrash={() => setTrashOpen(true)}
      chapterFilter={chapterFilter}
      onChapterFilter={setChapterFilter}
    />
  );
  const writingAid = current ? (
    <WritingAidInspector
      current={current}
      manuscript={manuscript}
      figures={figures}
      orphanedMentions={orphanedMentions}
      helperModes={writing.helperModes}
      activeMode={writing.activeMode}
      onMode={writing.setHelperMode}
      selectionTool={writing.selectionTool}
      writingLocale={writing.locale}
      writingQuery={writing.query}
      onWritingQuery={writing.setQuery}
      status={writing.status}
      results={writing.results}
      assistancePhase={writing.phase}
      lookupError={writing.lookupError}
      statusFailed={writing.statusFailed}
      onRetryStatus={writing.retryStatus}
      replaceTarget={Boolean(writing.heldSelection || writing.liveSelection)}
      grammarIssues={writing.grammarIssues}
      selectedIssue={writing.selectedIssue}
      grammarPhase={writing.grammarPhase}
      grammarChecked={writing.grammarChecked}
      grammarError={writing.grammarError}
      style={writing.style}
      onRevealIssue={
        // An old version is shown in place of the text the findings belong to.
        history.open
          ? undefined
          : ({ from, to }, enter) => {
              // On a small screen the control column lies over the text, so it is left only on
              // request: the message of the finding stands in it.
              if (viewportMode === "compact") {
                if (!enter) return;
                setInspectorOpen(false);
              }
              requestAnimationFrame(() => writing.editor.current?.reveal(from, to, enter));
            }
      }
      onStyleSettings={(patch) => update((latest) => ({ ...latest, ...patch }))}
      ambiguousMentions={writing.ambiguousMentions}
      symbolPicker={writing.symbolPicker}
      onSymbolPicker={writing.setSymbolPicker}
      onRunLookup={() => writing.runLookup()}
      onChooseTool={writing.chooseTool}
      onLocale={writing.changeLocale}
      onInstallData={writing.installData}
      onApplyValue={writing.applyValue}
      onCheckGrammar={writing.checkGrammar}
      onInstallGrammar={writing.installGrammar}
      onSelectIssue={writing.setSelectedIssue}
      onApplyIssue={writing.applyIssue}
      onGrammarMode={(grammarMode) =>
        update((latest) => ({ ...latest, language: "de-DE", grammarMode }))
      }
      onGrammarGroupsOff={(grammarGroupsOff) =>
        update((latest) => ({ ...latest, grammarGroupsOff }))
      }
      onInsertEntity={writing.insertEntity}
      onResolveAmbiguous={writing.resolveAmbiguous}
      onManageTerms={() => writing.setTermsOpen(true)}
      onManageElements={() => writing.setElementsOpen(true)}
      onInsert={writing.insert}
      onToggleSymbol={(symbol, active) =>
        update((latest) => ({
          ...latest,
          activeSymbols: active
            ? (latest.activeSymbols || []).filter((item) => item !== symbol)
            : [...(latest.activeSymbols || []), symbol],
        }))
      }
    />
  ) : null;
  const inspector = preview ? (
    <BookLayoutInspector
      settings={resolveBookLayout(manuscript.bookLayout)}
      onChange={(bookLayout) => update((latest) => ({ ...latest, bookLayout }))}
      onClose={() => setInspectorOpen(false)}
    />
  ) : current && chapterActions ? (
    <ManuscriptInspector
      title={current.title || t("chapter")}
      register={inspectorRegister}
      onRegisterChange={setInspectorRegister}
      onClose={() => setInspectorOpen(false)}
      chapter={
        <ChapterInspector
          current={current}
          timeline={figures.timeline}
          timeSystem={figures.timeSystem}
          actions={chapterActions}
          onUpdateCurrent={patchCurrent}
          onOpenWritingGoals={onOpenWritingGoals}
        />
      }
      writingAid={writingAid}
    />
  ) : null;

  return (
    <section className={`text-workspace ${focus ? "is-focus" : ""}`} aria-label={t("manuscript")}>
      <ManuscriptToolbar
        current={current}
        focus={focus}
        binderOpen={binderOpen}
        inspectorOpen={inspectorOpen}
        historyOpen={history.open}
        versionsAvailable={versionsAvailable}
        canUndo={!history.open && canUndo}
        canRedo={!history.open && canRedo}
        pdfState={pdfState}
        preview={preview}
        onAddChapter={addChapter}
        onBinderOpen={setBinderOpen}
        onInspectorOpen={setInspectorOpen}
        onUndo={history.open ? undefined : onUndo}
        onRedo={history.open ? undefined : onRedo}
        onFocus={onFocus}
        onHistoryOpen={history.setOpen}
        onExport={exportAll}
        onExportDocx={setExportPreset}
        onExportEpub={() => setExportPreset("epub")}
        onPrint={() => void printBook()}
        onPreview={setPrintPreview}
        onInsertSceneBreak={() => writing.insert("\n\n⁂\n\n")}
        onOpenWritingGoals={onOpenWritingGoals}
        onOpenGarden={onOpenGarden}
        canReplace={canReplace}
        onOpenReplace={openReplace}
      />
      <WorkspaceLayout
        layoutRef={layoutRef}
        viewportMode={viewportMode}
        focus={focus && !preview}
        binderOpen={binderOpen}
        inspectorOpen={inspectorOpen}
        hasCurrent={preview || Boolean(current)}
        sidebarWidth={sidebarWidth}
        inspectorWidth={inspectorWidth}
        editorBalance={editorBalance}
        binder={binder}
        inspector={inspector}
        onBinderOpen={setBinderOpen}
        onInspectorOpen={setInspectorOpen}
        onSidebarWidth={onSidebarWidth}
        onInspectorWidth={onInspectorWidth}
        editor={
          <>
            <div
              className={`text-editor-preserved ${preview ? "is-preview-hidden" : ""}`}
              aria-hidden={preview || undefined}
              inert={preview || undefined}
            >
              <EditorSurface
                current={current}
                initialSessionState={initialSessionState}
                allowSessionRestore={!targetId && !textSearch}
                onSessionStateChange={onSessionStateChange}
                editorRef={writing.editor}
                figures={figures}
                vocabulary={writing.vocabulary}
                issues={writing.markedIssues}
                readabilityShown={writingAidShown && writing.activeMode === "style"}
                held={
                  writing.heldSelection
                    ? { from: writing.heldSelection.from, to: writing.heldSelection.to }
                    : writing.liveSelection
                      ? { from: writing.liveSelection.from, to: writing.liveSelection.to }
                      : null
                }
                searchQuery={search.query}
                replaceBar={replaceBar}
                searchMatches={search.matches}
                currentSearchMatches={search.currentMatches}
                activeSearchIndex={search.activeIndex}
                activeSearchMatch={search.activeMatch}
                historyOpen={history.open}
                documentsReady={documentsReady}
                historyCommits={history.commits}
                historyRef={history.selectedRef}
                historicalChapter={history.selected}
                previousHistoricalChapter={history.previous}
                historyProjection={history.projection}
                historySnapshotReady={history.snapshotReady}
                historyState={history.state}
                onHistoryRetry={history.retry}
                previousChapter={
                  previousChapter
                    ? {
                        id: previousChapter.id,
                        title: previousChapter.title,
                      }
                    : undefined
                }
                nextChapter={
                  nextChapter
                    ? {
                        id: nextChapter.id,
                        title: nextChapter.title,
                      }
                    : undefined
                }
                titleFocusChapterId={titleFocusChapterId}
                onTitleFocused={() => setTitleFocusChapterId("")}
                onCreateChapter={addChapter}
                onNavigateChapter={setCurrentId}
                onUpdateTitle={(title) => updateCurrent({ title })}
                onEditorChange={writing.onEditorChange}
                epoch={epoch}
                onSelection={writing.onSelection}
                onSelectionMenu={writing.onSelectionMenu}
                onIssue={writing.onIssue}
                onOpenEntity={onOpenEntity}
                onNavigateSearch={search.navigate}
                onCloseSearch={search.close}
                onCloseHistory={() => history.setOpen(false)}
                onHistoryRef={history.setSelectedRef}
              />
            </div>
            {preview && (
              <PrintPreviewWorkspace
                manuscript={manuscript}
                worldTitle={worldTitle}
                requestedChapterId={previewTargetChapterId}
                requestedChapterRequestId={previewTargetRequestId}
                onCurrentChapterId={setPreviewChapterId}
              />
            )}
          </>
        }
      />
      <SelectionActions
        editorRef={writing.editor}
        selection={writing.selection}
        liveSelection={writing.liveSelection}
        open={!preview && writing.selectionMenuOpen}
        selectionTool={writing.selectionTool}
        onClose={() => writing.setSelectionMenuOpen(false)}
        onCopy={writing.copyToClipboard}
        onOpenWritingTool={writing.openTool}
      />
      <FocusPanels
        focus={focus && !preview}
        manuscript={manuscript}
        figures={figures}
        current={current}
        onSelectChapter={setCurrentId}
        onInsertEntity={writing.insertEntity}
        onInsert={writing.insert}
        onFocusEditor={() => writing.editor.current?.focus()}
        onLeave={() => onFocus(false)}
      />
      <ElementsSheet
        open={writing.elementsOpen}
        manuscript={manuscript}
        figures={figures}
        onChange={onChange}
        onClose={() => writing.setElementsOpen(false)}
      />
      <TermsSheet
        open={writing.termsOpen}
        manuscript={manuscript}
        onChange={onChange}
        onInsert={writing.insert}
        onClose={() => writing.setTermsOpen(false)}
      />
      {deleteOpen && current && (
        <ConfirmDialog
          title={t("deleteChapter")}
          description={t("deleteChapterDescription", { title: current.title || t("untitled") })}
          confirmLabel={t("deleteChapter")}
          supportingText={t("undoHint", { shortcut: shortcut("Z", t) })}
          closeLabel={t("closeDialog")}
          cancelLabel={t("cancel")}
          onConfirm={removeChapter}
          onClose={() => setDeleteOpen(false)}
        />
      )}
      {trashOpen && (
        <ChapterTrashDialog
          manuscript={manuscript}
          availableMomentIds={new Set((figures.timeline ?? []).map((moment) => moment.id))}
          onChange={onChange}
          onClose={() => setTrashOpen(false)}
        />
      )}
      {bookReplacement !== null && (
        <ReplaceInBookDialog
          manuscript={manuscript}
          nodes={figures.nodes}
          query={search.query}
          options={search.options}
          replacement={bookReplacement}
          onKeep={versionsAvailable ? keepBeforeReplace : undefined}
          onReplace={(places, heldBefore) => replaceInBook(places, bookReplacement, heldBefore)}
          onClose={() => setBookReplacement(null)}
        />
      )}
      {exportPreset && (
        <ManuscriptExportDialog
          key={exportPreset}
          preset={exportPreset}
          onSave={onSave}
          onClose={() => setExportPreset(null)}
        />
      )}
      {(pdfState === "error" || exportError || lastDeletedId || passageMissing) && (
        <ToastRegion label={t("manuscript")}>
          {!!lastDeletedId && (
            <Toast
              onDismiss={() => setLastDeletedId("")}
              dismissLabel={t("closeMessage")}
              action={
                <Button
                  appearance="secondary"
                  onClick={() => {
                    try {
                      const restored = restoreTrashedChapter(manuscript, lastDeletedId, {
                        availableMomentIds: new Set(
                          (figures.timeline ?? []).map((moment) => moment.id),
                        ),
                      });
                      onChange(restored.manuscript);
                      setCurrentId(lastDeletedId);
                      setLastDeletedId("");
                    } catch {
                      setExportError(t("trashRestoreError"));
                    }
                  }}
                >
                  {t("undoDeleteChapter")}
                </Button>
              }
            >
              {t("chapterMovedToTrash")}
            </Toast>
          )}
          {pdfState === "error" && (
            <Toast
              tone="danger"
              onDismiss={() => setPdfState("idle")}
              dismissLabel={t("closeMessage")}
            >
              {t(pdfFailure)}
            </Toast>
          )}
          {passageMissing && (
            <Toast onDismiss={dismissPassageMissing} dismissLabel={t("closeMessage")}>
              {t("passageGone")}
            </Toast>
          )}
          {!!exportError && (
            <Toast
              tone="danger"
              onDismiss={() => setExportError("")}
              dismissLabel={t("closeMessage")}
            >
              {exportError}
            </Toast>
          )}
        </ToastRegion>
      )}
    </section>
  );
}
