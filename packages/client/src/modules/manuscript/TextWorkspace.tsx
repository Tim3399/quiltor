import { useEffect, useMemo, useRef, useState } from "react";
import { Button, ConfirmDialog, Toast, ToastRegion } from "../../design";
import { useI18n } from "../../i18n";
import {
  applicationErrorMessage,
  BOOK_PDF_TIMEOUT_CODE,
  type ManuscriptExportPreset,
  quiltorClient,
  saveTextFile,
} from "../../platform";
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
import type { Chapter } from "./model";
import { PrintPreviewWorkspace } from "./PrintPreviewWorkspace";
import { SelectionActions } from "./SelectionActions";
import { manuscriptShortcut } from "./shortcuts";
import { TermsSheet } from "./TermsSheet";
import { moveChapterToTrash, restoreTrashedChapter } from "./trash";
import { useChapterHistory } from "./useChapterHistory";
import { useManuscriptSearch } from "./useManuscriptSearch";
import { useWorkspaceSizing } from "./useWorkspaceSizing";
import { useWritingAssistance } from "./useWritingAssistance";
import { WorkspaceLayout } from "./WorkspaceLayout";
import { WritingAidInspector } from "./WritingAidInspector";
import type { TextWorkspaceProps } from "./workspaceTypes";
import "./TextWorkspace.css";

export function TextWorkspace({
  worldTitle,
  documentsReady = true,
  manuscript,
  figures,
  orphanedMentions = 0,
  onChange,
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
  openChapterTrashToken = 0,
  chapterFilter: controlledChapterFilter,
  onChapterFilter,
  onUndo,
  onRedo,
  canUndo = false,
  canRedo = false,
  onSave,
  viewportMode = window.innerWidth < 720
    ? "compact"
    : window.innerWidth < 1100
      ? "regular"
      : "wide",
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
  const { t, locale } = useI18n();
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
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [lastDeletedId, setLastDeletedId] = useState("");
  const [localChapterFilter, setLocalChapterFilter] = useState<"all" | "in-book" | "set-aside">(
    "all",
  );
  const [localBinderOpen, setLocalBinderOpen] = useState(() => window.innerWidth >= 720);
  const [localInspectorOpen, setLocalInspectorOpen] = useState(() => window.innerWidth >= 1100);
  const [pdfState, setPdfState] = useState<"idle" | "loading" | "error">("idle");
  const [pdfFailure, setPdfFailure] = useState<
    "bookPdfError" | "bookPdfSandboxError" | "bookPdfTimeoutError"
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
  useEffect(() => {
    onCurrentChapterId?.(current?.id || "");
  }, [current?.id, onCurrentChapterId]);
  // The navigation token is an event carried by a prop: each new value opens the trash once.
  // Handled during render, so the dialog is part of the same commit as the new token.
  const [seenTrashToken, setSeenTrashToken] = useState(0);
  if (seenTrashToken !== openChapterTrashToken) {
    setSeenTrashToken(openChapterTrashToken);
    if (openChapterTrashToken > 0) setTrashOpen(true);
  }
  // The undo notice goes once its chapter has left the trash (restored or emptied elsewhere).
  if (lastDeletedId && !manuscript.trash?.some((entry) => entry.chapter.id === lastDeletedId)) {
    setLastDeletedId("");
  }
  const commitManuscript = (nextChapters: Chapter[], nextStructure = structure) => {
    const byId = new Map(nextChapters.map((chapter) => [chapter.id, chapter]));
    const ordered = flattenChapterIds(nextStructure).map((id) => {
      const chapter = byId.get(id);
      if (!chapter) throw new Error(`Binder references missing chapter ${id}`);
      return chapter;
    });
    onChange({ ...manuscript, chapters: ordered, structure: nextStructure });
  };
  const setChapters = (nextChapters: Chapter[]) => commitManuscript(nextChapters);
  const patchCurrent = (patch: Partial<Chapter>) =>
    current &&
    setChapters(
      chapters.map((chapter) => (chapter.id === current.id ? { ...chapter, ...patch } : chapter)),
    );
  // While the versions panel is open the editor shows a historical text, so only the writing
  // paths (body, title, writing aid) are held back. The chapter's metadata -- note, story time,
  // "in the book" -- is not part of that comparison and stays editable; dropping it here would
  // lose what the author typed without a word (T-180).
  const updateCurrent = (patch: Partial<Chapter>) => !history.open && patchCurrent(patch);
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
      title: t("newChapterTitle").replace("{n}", String(chapters.length + 1)),
      body: "",
      note: "",
    };
    commitManuscript([...chapters, chapter], addChapterItem(structure, chapter.id, uid("tree")));
    setCurrentId(chapter.id);
  };
  const removeChapter = () => {
    if (!current) return;
    const index = chapters.indexOf(current);
    const nextChapters = chapters.filter((chapter) => chapter.id !== current.id);
    setCurrentId(nextChapters[Math.min(index, nextChapters.length - 1)]?.id ?? "");
    onChange(moveChapterToTrash(manuscript, current.id));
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
        `Quiltor-Manuskript-${new Date().toISOString().slice(0, 10)}.md`,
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
    try {
      await onSave?.();
      await quiltorClient.application.documents.bookPdf();
      setPdfState("idle");
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      setPdfFailure(
        code === "pdf.sandbox_unavailable"
          ? "bookPdfSandboxError"
          : code === BOOK_PDF_TIMEOUT_CODE ||
              (code === "pdf.render_failed" &&
                (error as { params?: { category?: unknown } }).params?.category === "timeout")
            ? "bookPdfTimeoutError"
            : "bookPdfError",
      );
      setPdfState("error");
    }
  };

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
          if (next) commitManuscript(chapters, next);
        },
        onMoveDown: () => {
          const next = placement.move(1);
          if (next) commitManuscript(chapters, next);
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
      onStructureChange={(nextStructure) => commitManuscript(chapters, nextStructure)}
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
      grammarError={writing.grammarError}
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
      onGrammarMode={(grammarMode) => onChange({ ...manuscript, language: "de-DE", grammarMode })}
      onInsertEntity={writing.insertEntity}
      onResolveAmbiguous={writing.resolveAmbiguous}
      onManageTerms={() => writing.setTermsOpen(true)}
      onManageElements={() => writing.setElementsOpen(true)}
      onInsert={writing.insert}
      onToggleSymbol={(symbol, active) =>
        onChange({
          ...manuscript,
          activeSymbols: active
            ? (manuscript.activeSymbols || []).filter((item) => item !== symbol)
            : [...(manuscript.activeSymbols || []), symbol],
        })
      }
    />
  ) : null;
  const inspector = preview ? (
    <BookLayoutInspector
      settings={resolveBookLayout(manuscript.bookLayout)}
      onChange={(bookLayout) => onChange({ ...manuscript, bookLayout })}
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
                grammarIssues={writing.grammarIssues}
                held={
                  writing.heldSelection
                    ? { from: writing.heldSelection.from, to: writing.heldSelection.to }
                    : writing.liveSelection
                      ? { from: writing.liveSelection.from, to: writing.liveSelection.to }
                      : null
                }
                searchQuery={search.query}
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
                previousChapter={
                  previousChapter
                    ? {
                        id: previousChapter.id,
                        number: currentPosition,
                        title: previousChapter.title,
                      }
                    : undefined
                }
                nextChapter={
                  nextChapter
                    ? {
                        id: nextChapter.id,
                        number: currentPosition + 2,
                        title: nextChapter.title,
                      }
                    : undefined
                }
                onCreateChapter={addChapter}
                onNavigateChapter={setCurrentId}
                onUpdateTitle={(title) => updateCurrent({ title })}
                onEditorChange={writing.onEditorChange}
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
          description={t("deleteChapterDescription").replace(
            "{title}",
            current.title || t("untitled"),
          )}
          confirmLabel={t("deleteChapter")}
          supportingText={t("undoHint", { shortcut: manuscriptShortcut("Z", locale) })}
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
      {exportPreset && (
        <ManuscriptExportDialog
          key={exportPreset}
          preset={exportPreset}
          onSave={onSave}
          onClose={() => setExportPreset(null)}
        />
      )}
      {(pdfState === "error" || exportError || lastDeletedId) && (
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
