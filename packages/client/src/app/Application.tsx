import {
  Suspense,
  useCallback,
  useEffect,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { BrandMark } from "../config/BrandMark";
import { PageState, StatusBarItem } from "../design";
import { useI18n } from "../i18n";
import { GettingStartedDialog } from "../modules/getting-started";
import { loginUrl } from "../modules/identity";
import {
  bookWordCount,
  chaptersInBook,
  type Manuscript,
  standardPages,
} from "../modules/manuscript";
import {
  type ElementNoteTarget,
  NoteReferenceProvider,
  withChapterNote,
  withFigureNote,
} from "../modules/notes";
import { ProjectExportDialog } from "../modules/project-transfer";
import {
  type PersistedRecoveryDocuments,
  RecoveryDialog,
  type RecoveryDocuments,
} from "../modules/recovery";
import {
  countBoardElements,
  ExamplePreviewNotice,
  type FigureState,
  kindLabel,
  WorldDamagedNotice,
  type WorldInfo,
} from "../modules/story-world";
import type { StoryboardState } from "../modules/storyboard";
import {
  buildWorldReferenceBacklinks,
  buildWorldReferenceCandidates,
  resolveWorldReferenceCandidate,
  type WorldReferenceBacklink,
  type WorldReferenceBacklinkIndex,
  workspaceTargetForBacklink,
  workspaceTargetForReference,
} from "../modules/world-references";
import {
  ApplicationGatewayError,
  type ExpectedSaveResult,
  type IdentityLogoutResult,
  NetworkFailure,
  quiltorClient,
} from "../platform";
import type { NoteMark, NoteReference } from "../shared";
import { CapabilitiesProvider } from "../shared/capabilities";
import { useLatest } from "../shared/hooks/useLatest";
import { AppShell } from "./AppShell";
import { GardenSlot } from "./garden/GardenSlot";
import { useGarden } from "./garden/useGarden";
import { useOutcome } from "./outcome/useOutcome";
import { OverlayHost, type PendingEntityRename } from "./overlays/OverlayHost";
import { useOverlayController, versionsOptionsForCommand } from "./overlays/useOverlayController";
import { type BlockedAction, ShellNotice } from "./shell/ShellNotice";
import { sessionEndedKey } from "./shell/sessionEndedKey";
import { useCapabilities } from "./shell/useCapabilities";
import { useShellStatus } from "./shell/useShellStatus";
import { useTheme } from "./shell/useTheme";
import { useApplicationShortcuts } from "./shortcuts/useApplicationShortcuts";
import { DraftListDialog } from "./workspace/DraftListDialog";
import { DraftOfferDialog } from "./workspace/DraftOfferDialog";
import { DraftsNotice } from "./workspace/DraftsNotice";
import {
  type DocumentFamily,
  draftChanges,
  forgetAccountOnDevice,
  type SaveMark,
} from "./workspace/draftStore";
import { isSaveInvalid, isSessionEnded, useAutosave } from "./workspace/useAutosave";
import { allSaved, useConnectionLost } from "./workspace/useConnectionLost";
import { type DraftOffer, type ServerVersions, useDrafts } from "./workspace/useDrafts";
import { type HistoryChangeOptions, useHistoryState } from "./workspace/useHistoryState";
import { useSaveRetry } from "./workspace/useSaveRetry";
import { isSaveTimeout, useSlowSave } from "./workspace/useSlowSave";
import { useTodayWords } from "./workspace/useTodayWords";
import { useWorkspaceController } from "./workspace/useWorkspaceController";
import { WorkspaceSurface } from "./workspace/WorkspaceSurface";
import { linkedDocuments } from "./world/linkedDocuments";
import { purgeWorldWith } from "./world/purgeWorld";
import {
  type LoadedWorldDocuments,
  useWorldSession,
  type WorldBinding,
} from "./world/useWorldSession";
import { WorldSessionBoundary } from "./world/WorldSessionBoundary";

type DocumentsLoad = { worldId: string; generation: number; state: "pending" | "loaded" };

function documentsBindingLoad({ worldId, generation }: WorldBinding) {
  return { worldId, generation };
}

// The author's own version is on the screen and saved: the page goes on from it, in the same
// step, before `resolve` saves what was typed meanwhile (F-427-10).
function goingOn<R extends ExpectedSaveResult>(result: R): R {
  result.goOn?.();
  return result;
}

/** How long a takeover may go unanswered before its offer can be closed (T-427-3). */
const ADOPT_WAIT_MS = 30_000;

export function App() {
  const { t, locale } = useI18n();
  const { theme, preference, setPreference, toggleTheme } = useTheme();
  const manuscriptHistory = useHistoryState<Manuscript>();
  const figureHistory = useHistoryState<FigureState>();
  const storyboardHistory = useHistoryState<StoryboardState>();
  const manuscript = manuscriptHistory.value;
  const figures = figureHistory.value;
  const storyboards = storyboardHistory.value;
  // The note of an element has one home, its own document; a Storyboard reference card
  // writes there too (T-177). From the latest state, not the render's: two edits in one
  // batch must both land (T-180).
  const latestManuscriptRef = useLatest(manuscript);
  const latestFiguresRef = useLatest(figures);
  const latestStoryboardsRef = useLatest(storyboards);
  const updateManuscriptHistory = manuscriptHistory.update;
  const changeFigureHistory = figureHistory.change;
  const updateElementNote = useCallback(
    (
      target: ElementNoteTarget,
      text: string,
      noteReferences: NoteReference[],
      noteMarks: NoteMark[],
    ) => {
      const note = { text, noteReferences, noteMarks };
      if (target.kind === "chapter") {
        updateManuscriptHistory(
          (manuscript) => withChapterNote(manuscript, target.id, note) ?? manuscript,
        );
        return;
      }
      const current = latestFiguresRef.current;
      const next = current && withFigureNote(current, target, note);
      if (!next) return;
      latestFiguresRef.current = next;
      changeFigureHistory(next);
    },
    [changeFigureHistory, updateManuscriptHistory],
  );
  // Writes chapter texts from outside the editor, which must show them (T-454).
  const replaceManuscriptText = useCallback(
    (next: (manuscript: Manuscript) => Manuscript) =>
      updateManuscriptHistory(next, { replacesText: true }),
    [updateManuscriptHistory],
  );
  const [orphanedMentions, setOrphanedMentions] = useState(0);
  const [pendingRename, setPendingRename] = useState<PendingEntityRename | null>(null);
  const [currentChapterId, setCurrentChapterId] = useState("");
  const [recoveryFamily, setRecoveryFamily] = useState<DocumentFamily | null>(null);
  const [chapterFilter, setChapterFilter] = useState<"all" | "in-book" | "set-aside">("all");
  // Asked for by the palette or the shortcut; both are 0 again once the manuscript has taken it.
  const [openChapterTrashToken, setOpenChapterTrashToken] = useState(0);
  const chapterTrashOpened = useCallback(() => setOpenChapterTrashToken(0), []);
  const [replaceRequest, setReplaceRequest] = useState(0);
  const openReplace = useCallback(() => setReplaceRequest((request) => request + 1), []);
  const replaceRequestTaken = useCallback(() => setReplaceRequest(0), []);
  const [projectExportOpen, setProjectExportOpen] = useState(false);
  const [gettingStartedOpen, setGettingStartedOpen] = useState(false);
  const [mirrorWarnings, setMirrorWarnings] = useState<Record<DocumentFamily, boolean>>({
    manuscript: false,
    figures: false,
    storyboards: false,
  });
  // The world selection the documents in the histories belong to; null once they were released.
  const documentsBinding = useRef<WorldBinding | null>(null);
  // Which load the workspace shows; the editor stays unmounted until it is "loaded".
  const [documentsLoad, setDocumentsLoad] = useState<DocumentsLoad | null>(null);
  // Latest commit's state for the identity-stable loadDocuments; filled by the insertion effect
  // after the save hooks below.
  const liveRef = useRef<{
    saves: {
      manuscript: ReturnType<typeof useAutosave<Manuscript>>;
      figures: ReturnType<typeof useAutosave<FigureState>>;
      storyboards: ReturnType<typeof useAutosave<StoryboardState>>;
    };
    recoveryHasConflict: boolean;
    recoveryFamily: DocumentFamily | null;
    currentChapterId: string;
  } | null>(null);
  const [worldDamaged, setWorldDamaged] = useState(false);
  const [worldTextOpen, setWorldTextOpen] = useState(false);
  // The families whose load rule 2 held back because they had unsaved changes, in the order
  // the author decides them.
  const [pendingLoads, setPendingLoadsState] = useState<readonly DocumentFamily[]>([]);
  // Read synchronously by the dialog's close, which may run in the same tick as the decision.
  const pendingLoadsRef = useRef<readonly DocumentFamily[]>([]);
  const setPendingLoads = useCallback((families: readonly DocumentFamily[]) => {
    pendingLoadsRef.current = families;
    setPendingLoadsState(families);
  }, []);

  // What the server confirmed last, per family.
  const [serverVersions] = useState((): ServerVersions => {
    const versions = new Map<DocumentFamily, unknown>();
    return {
      get: (family) => versions.get(family),
      set: (family, value) => {
        versions.set(family, value);
      },
    };
  });
  // A draft whose takeover was given up arrived on the server after all.
  const [adoptedLate, setAdoptedLate] = useState<DocumentFamily | null>(null);
  const loadDocuments = useCallback(
    (
      {
        manuscript: loadedManuscript,
        figures: loadedFigures,
        storyboards: loadedStoryboards,
        orphanedMentions: count,
      }: LoadedWorldDocuments,
      binding: WorldBinding,
      /** The same world's documents in a newer state: the author stays in the open chapter. */
      keepChapter = false,
    ) => {
      const latest = liveRef.current;
      const saves = latest?.saves;
      // Rule 2: a load over unsaved changes of the same world never replaces them, in any
      // family; the author decides in the recovery dialog. The order matters (F-69-10): compare
      // with the old binding first, then bind the new load in every branch.
      const sameWorld = documentsBinding.current?.worldId === binding.worldId;
      const held = (["manuscript", "figures", "storyboards"] as const).filter(
        (family) => sameWorld && (saves?.[family].isDirty() ?? false),
      );
      documentsBinding.current = binding;
      setWorldDamaged(false);
      // Said of the documents that were shown; these may well hold the draft (F-427-15).
      setAdoptedLate(null);
      // Also where rule 2 holds it back: it is what the server has.
      serverVersions.set("manuscript", loadedManuscript);
      serverVersions.set("figures", loadedFigures);
      serverVersions.set("storyboards", loadedStoryboards);
      // A load is not an edit; the autosave compares by identity, so hand it the same objects.
      if (!held.includes("figures")) {
        saves?.figures.accept(loadedFigures);
        figureHistory.load(loadedFigures);
      }
      if (!held.includes("storyboards")) {
        saves?.storyboards.accept(loadedStoryboards);
        storyboardHistory.load(loadedStoryboards);
      }
      if (!held.includes("manuscript")) {
        saves?.manuscript.accept(loadedManuscript);
        manuscriptHistory.load(loadedManuscript);
        setOrphanedMentions(count);
        const open = keepChapter ? latest?.currentChapterId : undefined;
        if (!open || !loadedManuscript.chapters.some((chapter) => chapter.id === open))
          setCurrentChapterId(loadedManuscript.chapters[0]?.id || "");
      }
      setMirrorWarnings((current) => ({
        manuscript: held.includes("manuscript") && current.manuscript,
        figures: held.includes("figures") && current.figures,
        storyboards: held.includes("storyboards") && current.storyboards,
      }));
      pendingLoadsRef.current = held;
      setPendingLoadsState(held);
      if (held.length > 0) {
        if (!latest?.recoveryHasConflict && !latest?.recoveryFamily) {
          console.warn("[quiltor] load over unsaved changes", {
            chapterId: latest?.currentChapterId ?? null,
            worldId: binding.worldId,
            source: binding.source,
            generation: binding.generation,
            families: held,
            at: new Date().toISOString(),
          });
        }
        setDocumentsLoad({ ...documentsBindingLoad(binding), state: "pending" });
        setRecoveryFamily(held[0]);
        return;
      }
      setDocumentsLoad({ ...documentsBindingLoad(binding), state: "loaded" });
    },
    [figureHistory.load, manuscriptHistory.load, serverVersions, storyboardHistory.load],
  );
  // A preview with a change that is unsaved or on its way must not be discarded (T-430).
  const savesUnderway = useRef(0);
  const session = useWorldSession(loadDocuments, () => {
    const saves = Object.values(liveRef.current?.saves ?? {});
    return savesUnderway.current > 0 || saves.some((save) => save.isDirty());
  });
  const documentsReady =
    documentsLoad?.state === "loaded" && documentsLoad.worldId === session.world?.id;
  const workspace = useWorkspaceController();
  const overlays = useOverlayController();
  // What this server lets the client offer (T-102); null until known, so nothing
  // sync-only or sign-out flashes up before the answer. The user flags are read again only
  // on an action of the author, such as opening the assistant drawer (D-722).
  const serverCapabilities = useCapabilities(overlays.assistantOpen);
  const { instance: capabilities, user: userCapabilities } = serverCapabilities;
  const shell = useShellStatus(serverCapabilities);
  // Whose the conversations with the assistant are; null while that is not known.
  const conversationSub = !shell.holder
    ? null
    : shell.holder.kind === "user"
      ? shell.holder.sub
      : undefined;
  const signOutOffered = serverCapabilities.known ? capabilities?.signOut : shell.account !== null;
  // Whether a newer version of a family waits for the author's decision (rule 2).
  const isHeld = useCallback(
    (family: DocumentFamily) => pendingLoadsRef.current.includes(family),
    [],
  );
  // Which families hold unsaved work, as the drafts need it before the save hooks below exist.
  const [unsavedFamilies, setUnsavedFamilies] = useState({
    manuscript: false,
    figures: false,
    storyboards: false,
  });
  const drafts = useDrafts({
    holder: shell.holder ?? null,
    worldId: session.world?.id,
    worldTitle: session.world?.title,
    appVersion: shell.version,
    ready: documentsReady && !recoveryFamily,
    isHeld,
    unsaved: unsavedFamilies,
    serverVersion: serverVersions,
    onConfirmed: shell.askAgain,
    keeps: capabilities?.windowStoreKept !== false,
  });
  const noteReferenceCandidates = useMemo(
    () =>
      manuscript && figures && storyboards
        ? buildWorldReferenceCandidates({
            manuscript,
            figures,
            storyboards: storyboards.boards,
            labels: {
              untitled: t("untitled"),
              moment: t("moment"),
              figureKind: (kind) => kindLabel(kind, t),
            },
          })
        : [],
    [figures, manuscript, storyboards, t],
  );
  const noteReferenceBacklinks = useMemo(
    (): WorldReferenceBacklinkIndex =>
      manuscript && figures && storyboards
        ? buildWorldReferenceBacklinks({
            manuscript,
            figures,
            storyboards,
            untitled: t("untitled"),
          })
        : new Map(),
    [figures, manuscript, storyboards, t],
  );
  const openNoteReference = useCallback(
    (target: Parameters<typeof workspaceTargetForReference>[0]) => {
      const currentTarget =
        resolveWorldReferenceCandidate(noteReferenceCandidates, target)?.target ?? target;
      const next = workspaceTargetForReference(currentTarget);
      if (next) workspace.navigate(next);
    },
    [noteReferenceCandidates, workspace.navigate],
  );
  const openNoteBacklink = useCallback(
    (backlink: WorldReferenceBacklink) => {
      const next = workspaceTargetForBacklink(backlink);
      if (next) workspace.navigate(next);
    },
    [workspace.navigate],
  );

  const rememberMirrorWarning = useCallback(
    (
      family: DocumentFamily,
      result: { warnings?: readonly string[]; world?: WorldInfo; health?: "ok" | "damaged" },
    ) => {
      // Said only by a save that made a backup; silence keeps what was last said (T-439).
      if (result.health) setWorldDamaged(result.health === "damaged");
      const failed = result.warnings?.includes("backup.mirror_failed") ?? false;
      setMirrorWarnings((current) =>
        current[family] === failed ? current : { ...current, [family]: failed },
      );
      // The save that made a preview of the example world real: new title, bar gone.
      if (result.world) session.adoptWorld(result.world);
      return result;
    },
    [session.adoptWorld],
  );
  // A save into a preview that no longer exists (left in another tab, or expired): say so
  // instead of a bare "not found", and offer a fresh one.
  const openPreviewRef = useLatest(session.world?.preview === true);
  const noteVanishedPreview = useCallback(
    (error: unknown): never => {
      if (error instanceof ApplicationGatewayError && error.code === "world.damaged")
        setWorldDamaged(true);
      if (
        openPreviewRef.current &&
        error instanceof ApplicationGatewayError &&
        error.category === "not_found"
      ) {
        session.markPreviewExpired();
      }
      throw error;
    },
    [session.markPreviewExpired],
  );
  // No request leaves for documents that are not bound to the world the gateway points at.
  // The check and the request start in the same synchronous step, so no select can slip between.
  const bound = useCallback(
    <R,>(family: DocumentFamily, run: () => Promise<R>, decision = false): Promise<R> => {
      const binding = documentsBinding.current;
      if (!binding || !session.isSelected(binding)) {
        console.warn("[quiltor] save refused: documents are not bound to the selected world", {
          family,
          documentsWorldId: binding?.worldId ?? null,
          at: new Date().toISOString(),
        });
        return Promise.reject(new Error(t("saveUnboundWorld")));
      }
      // Rule 2: while a newer load waits for the author's decision, only that decision may
      // save. An autosave now would write the draft over the version that just arrived.
      if (!decision && pendingLoadsRef.current.includes(family)) {
        console.warn("[quiltor] save held: a newer load awaits a decision", {
          family,
          worldId: binding.worldId,
          at: new Date().toISOString(),
        });
        return Promise.reject(new Error(t("saveFailed")));
      }
      savesUnderway.current += 1;
      return run().finally(() => {
        savesUnderway.current -= 1;
      });
    },
    [session.isSelected, t],
  );
  const { begin: beginSave, send: sendSave } = drafts;
  const saveDocument = useCallback(
    async <R extends { warnings?: readonly string[]; world?: WorldInfo }>(
      family: DocumentFamily,
      save: () => Promise<R>,
    ) => {
      beginSave(family);
      return rememberMirrorWarning(
        family,
        await bound(family, () => sendSave(family, save)).catch(noteVanishedPreview),
      );
    },
    [beginSave, bound, noteVanishedPreview, rememberMirrorWarning, sendSave],
  );
  // The manuscript save that is out now: the hint after SAVE_SLOW_HINT_MS times this one request,
  // not the phase, which stays "saving" over saves one after the other (F-R2-5-4).
  const [manuscriptRequest, setManuscriptRequest] = useState<number | null>(null);
  const manuscriptRequests = useRef(0);
  const saveManuscript = useCallback(
    (value: Manuscript) => {
      const request = ++manuscriptRequests.current;
      setManuscriptRequest(request);
      return saveDocument("manuscript", () =>
        quiltorClient.application.manuscript.save(value),
      ).finally(() => setManuscriptRequest((out) => (out === request ? null : out)));
    },
    [saveDocument],
  );
  const saveFigures = useCallback(
    (value: FigureState) =>
      saveDocument("figures", () => quiltorClient.application.storyWorld.save(value)),
    [saveDocument],
  );
  const saveStoryboards = useCallback(
    (value: StoryboardState) =>
      saveDocument("storyboards", () => quiltorClient.application.storyboards.save(value)),
    [saveDocument],
  );
  const manuscriptSave = useAutosave(
    manuscript,
    saveManuscript,
    undefined,
    drafts.options.manuscript,
  );
  const figureSave = useAutosave(figures, saveFigures, undefined, drafts.options.figures);
  const storyboardSave = useAutosave(
    storyboards,
    saveStoryboards,
    undefined,
    drafts.options.storyboards,
  );
  const saveDecision = useCallback(
    async <R extends { warnings?: readonly string[]; world?: WorldInfo }>(
      family: DocumentFamily,
      save: () => Promise<R>,
    ) => {
      beginSave(family);
      return rememberMirrorWarning(
        family,
        await bound(family, () => sendSave(family, save, true), true),
      );
    },
    [beginSave, bound, rememberMirrorWarning, sendSave],
  );
  const { isDirty: isManuscriptDirty, discard: discardManuscript } = manuscriptSave;
  const { isDirty: isFiguresDirty, discard: discardFigures } = figureSave;
  const { isDirty: isStoryboardsDirty, discard: discardStoryboards } = storyboardSave;
  const saveByFamily = {
    manuscript: manuscriptSave,
    figures: figureSave,
    storyboards: storyboardSave,
  };
  const saves = [manuscriptSave, figureSave, storyboardSave];
  const connectionLost = useConnectionLost(saves);
  // Only the manuscript save has a limit and a hint (D-F-R2-5).
  const slowSave = useSlowSave(manuscriptRequest, manuscriptSave.phase, manuscriptSave.failure);
  // Leaving the world or signing out that did not happen, until it is dismissed, tried again,
  // or no longer true because everything got saved.
  const [blockedAction, setBlockedAction] = useState<BlockedAction | null>(null);
  if (blockedAction && blockedAction !== "logoutFailed" && allSaved(saves)) setBlockedAction(null);
  // The server has ended the session, but text typed meanwhile is still unsaved here (F-425-1).
  const [endedSession, setEndedSession] = useState<IdentityLogoutResult | null>(null);
  if (endedSession && allSaved(saves)) setEndedSession(null);
  const workspaceSave =
    workspace.workspace === "text"
      ? manuscriptSave
      : workspace.workspace === "storyboard"
        ? storyboardSave
        : figureSave;
  const activeSaveEntry =
    (Object.entries(saveByFamily) as [DocumentFamily, typeof manuscriptSave][]).find(
      ([, save]) => save.phase === "error",
    ) ??
    ([
      workspace.workspace === "text"
        ? "manuscript"
        : workspace.workspace === "storyboard"
          ? "storyboards"
          : "figures",
      workspaceSave,
    ] as const);
  const [activeSaveFamily, activeSave] = activeSaveEntry;
  const recoverySave = recoveryFamily ? saveByFamily[recoveryFamily] : null;
  const recoveryHasConflict =
    recoverySave?.failure instanceof ApplicationGatewayError &&
    recoverySave.failure.category === "conflict";
  // A held-back load is a conflict as well: the server has another version than the draft.
  const recoveryInConflictMode =
    recoveryHasConflict || (recoveryFamily !== null && pendingLoads.includes(recoveryFamily));
  // The latest commit's state for the identity-stable loadDocuments, assigned the way useLatest
  // does it: in an insertion effect, before any layout effect of the same commit, so no load
  // path started from a child's layout effect sees an older save state, and never during
  // render. useLatest itself cannot be called here: loadDocuments must exist before
  // useWorldSession, and the save states it reads come from hooks that depend on that session,
  // so the ref is declared above it and only filled here.
  useInsertionEffect(() => {
    liveRef.current = {
      saves: { manuscript: manuscriptSave, figures: figureSave, storyboards: storyboardSave },
      recoveryHasConflict,
      recoveryFamily,
      currentChapterId,
    };
  });
  // Once the author has chosen for every held-back family, the workspace shows the chosen
  // versions again.
  const settlePendingLoad = useCallback(
    (family: DocumentFamily) => {
      const rest = pendingLoadsRef.current.filter((pending) => pending !== family);
      setPendingLoads(rest);
      if (rest.length === 0) setDocumentsLoad((load) => load && { ...load, state: "loaded" });
    },
    [setPendingLoads],
  );
  const comparePersisted = useCallback(async (): Promise<PersistedRecoveryDocuments> => {
    const [persistedManuscript, persistedFigures, persistedStoryboards] = await Promise.all([
      quiltorClient.application.manuscript.peek(),
      quiltorClient.application.storyWorld.peek(),
      quiltorClient.application.storyboards.peek(),
    ]);
    return {
      manuscript: persistedManuscript,
      figures: persistedFigures,
      storyboards: persistedStoryboards,
    };
  }, []);
  const keepLocalDraft = useCallback(
    async (local: RecoveryDocuments, persisted: PersistedRecoveryDocuments) => {
      if (recoveryFamily === "manuscript") {
        await manuscriptSave.resolve(local.manuscript, (snapshot) =>
          saveDecision("manuscript", () =>
            quiltorClient.application.manuscript
              .saveExpected(snapshot, persisted.manuscript.revision)
              .then(goingOn),
          ),
        );
      } else if (recoveryFamily === "figures") {
        await figureSave.resolve(local.figures, (snapshot) =>
          saveDecision("figures", () =>
            quiltorClient.application.storyWorld
              .saveExpected(snapshot, persisted.figures.revision)
              .then(goingOn),
          ),
        );
      } else if (recoveryFamily === "storyboards") {
        await storyboardSave.resolve(local.storyboards, (snapshot) =>
          saveDecision("storyboards", () =>
            quiltorClient.application.storyboards
              .saveExpected(snapshot, persisted.storyboards.revision)
              .then(goingOn),
          ),
        );
      }
      if (recoveryFamily) settlePendingLoad(recoveryFamily);
    },
    [
      settlePendingLoad,
      figureSave.resolve,
      manuscriptSave.resolve,
      recoveryFamily,
      saveDecision,
      storyboardSave.resolve,
    ],
  );
  const loadPersistedDraft = useCallback(
    async (local: RecoveryDocuments, persisted: PersistedRecoveryDocuments) => {
      let replaced = false;
      if (recoveryFamily === "manuscript") {
        replaced = manuscriptSave.replace(local.manuscript, persisted.manuscript.document);
        if (replaced) {
          manuscriptHistory.load(
            quiltorClient.application.manuscript.adoptPersisted(persisted.manuscript),
          );
        }
      } else if (recoveryFamily === "figures") {
        replaced = figureSave.replace(local.figures, persisted.figures.document);
        if (replaced) {
          figureHistory.load(
            quiltorClient.application.storyWorld.adoptPersisted(persisted.figures),
          );
        }
      } else if (recoveryFamily === "storyboards") {
        replaced = storyboardSave.replace(local.storyboards, persisted.storyboards.document);
        if (replaced) {
          storyboardHistory.load(
            quiltorClient.application.storyboards.adoptPersisted(persisted.storyboards),
          );
        }
      }
      if (!replaced) throw new Error(t("recoveryDraftChanged"));
      // Loading the server's version is discarding the local one, a kept draft included.
      if (recoveryFamily) drafts.release(recoveryFamily, persisted[recoveryFamily].document);
      if (recoveryFamily) settlePendingLoad(recoveryFamily);
    },
    [
      drafts.release,
      settlePendingLoad,
      figureHistory.load,
      figureSave.replace,
      manuscriptHistory.load,
      manuscriptSave.replace,
      recoveryFamily,
      storyboardHistory.load,
      storyboardSave.replace,
      t,
    ],
  );
  // A draft kept on this device (T-58 P7b, T-427) is offered once the same person opens the same
  // world again. Closing the offer decides nothing; it returns next time.
  const draftOffer = drafts.offer;
  const [draftOfferStatus, setDraftOfferStatus] = useState({
    busy: false,
    overdue: false,
    error: "",
  });
  // The takeover under way: answered, given up by closing the offer, or neither (T-427-3).
  const adoptionRef = useRef<{ abandoned: boolean; binding: WorldBinding | null } | null>(null);
  // The family whose draft is being taken over, until the answer, giving up, or 30 s: no save of
  // it is tried again on its own meanwhile (F-427-11).
  const [adopting, setAdopting] = useState<DocumentFamily | null>(null);
  const liveRecoveryRef = useLatest(recoveryFamily);
  const adoptingRef = useLatest(adopting);
  // A save that failed for want of a server is tried again on its own (T-427, plan 2.7) -- not
  // while a comparison is open, which it always is while a newer version waits for the author
  // (it cannot be closed then), and not while a draft of the family is being taken over. After
  // the session was left nothing is tried either: `bound` refuses every save then, which is no
  // failure to try again.
  useSaveRetry(
    saveByFamily,
    (family) => liveRecoveryRef.current === null && adoptingRef.current !== family,
  );

  const busyPhases = new Set(["dirty", "saving", "error"]);
  const unsavedNow = {
    manuscript: busyPhases.has(manuscriptSave.phase),
    figures: busyPhases.has(figureSave.phase),
    storyboards: busyPhases.has(storyboardSave.phase),
  };
  if (
    unsavedNow.manuscript !== unsavedFamilies.manuscript ||
    unsavedNow.figures !== unsavedFamilies.figures ||
    unsavedNow.storyboards !== unsavedFamilies.storyboards
  )
    setUnsavedFamilies(unsavedNow);
  const unsavedList = (["manuscript", "figures", "storyboards"] as const).filter(
    (family) => unsavedNow[family],
  );
  // Nothing less may be promised: one family that is nowhere else is text that can be lost.
  const draftKept =
    unsavedList.length > 0 && unsavedList.every((family) => drafts.states[family] === "kept");
  const noSpaceFamily = unsavedList.find((family) => drafts.states[family] === "no-space");
  const [draftListOpen, setDraftListOpen] = useState(false);
  const [roomMade, setRoomMade] = useState(false);
  if (roomMade && !draftKept) setRoomMade(false);
  const draftGateway = (family: DocumentFamily) =>
    (family === "manuscript"
      ? quiltorClient.application.manuscript
      : family === "figures"
        ? quiltorClient.application.storyWorld
        : quiltorClient.application.storyboards) as unknown as {
      saveExpected: (
        data: unknown,
        expectedRevision: number,
        continues?: readonly SaveMark[],
        onSent?: (mark: SaveMark) => void,
      ) => Promise<ExpectedSaveResult>;
      leaveLine: () => void;
    };
  const draftHistory = (family: DocumentFamily) =>
    (family === "manuscript"
      ? manuscriptHistory
      : family === "figures"
        ? figureHistory
        : storyboardHistory) as unknown as {
      load: (value: unknown) => void;
      change: (value: unknown, options?: HistoryChangeOptions) => void;
    };
  const adoptDraft = async ({ found, unreadable }: DraftOffer) => {
    if (unreadable) return;
    const { family, draft } = found;
    const history = draftHistory(family);
    // The offer covers the page while it is being taken over, but not every way to change it.
    const typedMeanwhile = saveByFamily[family].isDirty;
    const status = (next: Partial<typeof draftOfferStatus> = {}) =>
      setDraftOfferStatus({ busy: false, overdue: false, error: "", ...next });
    // The server holds another version than the one the draft was written on, or it cannot
    // be told which that was: the draft stands as the unsaved local version and the recovery
    // dialog compares -- the existing conflict path, never a silent overwrite.
    const holdForDecision = () => {
      drafts.goOnWith(found);
      setPendingLoads([...pendingLoadsRef.current, family]);
      setDocumentsLoad((load) => load && { ...load, state: "pending" });
      history.change(draft.value, { replacesText: true });
      setRecoveryFamily(family);
      status();
    };
    if (draft.baseRevision === undefined) {
      holdForDecision();
      return;
    }
    const baseRevision = draft.baseRevision;
    const attempt = { abandoned: false, binding: documentsBinding.current };
    adoptionRef.current = attempt;
    // The answer still belongs to what is on the screen: not given up, the same documents.
    const sameDocuments = () =>
      attempt.binding !== null &&
      documentsBinding.current === attempt.binding &&
      session.isSelected(attempt.binding);
    const stillHere = () =>
      adoptionRef.current === attempt && !attempt.abandoned && sameDocuments();
    // An answer that decides nothing here still ends the wait of its offer, unless another
    // takeover has begun since (F-427-14).
    const endWait = () => {
      if (adoptionRef.current === attempt) status();
    };
    status({ busy: true });
    setAdopting(family);
    let overdue: number | undefined;
    try {
      const saving = bound(
        family,
        () =>
          draftGateway(family).saveExpected(draft.value, baseRevision, draft.saves, (mark) => {
            drafts.takenOver(found, mark);
            overdue = window.setTimeout(() => {
              setAdopting((current) => (current === family ? null : current));
              if (stillHere()) status({ busy: true, overdue: true });
            }, ADOPT_WAIT_MS);
          }),
        true,
      );
      const result = await saving;
      if (!stillHere()) {
        // Given up: the page stands on a line of its own and decides nothing here. Saved after
        // all, the author is told so -- unless the documents changed in the meantime.
        if (attempt.abandoned && sameDocuments()) setAdoptedLate(family);
        endWait();
        return;
      }
      rememberMirrorWarning(family, result);
      if (typedMeanwhile()) {
        // The server has the draft, the page has other text: both stand until the author has
        // compared them.
        drafts.loaded(family, draft.value);
        drafts.discard(found);
        setPendingLoads([...pendingLoadsRef.current, family]);
        setDocumentsLoad((load) => load && { ...load, state: "pending" });
        setRecoveryFamily(family);
        status();
        return;
      }
      // The page goes on from the draft; where it cannot, it is given up (F-427-10).
      if (!(result.goOn?.() ?? true)) {
        status();
        return;
      }
      // Saved: shown as the persisted state, not counted as an edit to save again.
      saveByFamily[family].accept(draft.value as never);
      history.load(draft.value);
      drafts.loaded(family, draft.value);
      drafts.discard(found);
    } catch (reason) {
      if (!stillHere()) {
        endWait();
        return;
      }
      // Text typed meanwhile is not put aside for the draft, which is offered again after it.
      if (
        reason instanceof ApplicationGatewayError &&
        reason.category === "conflict" &&
        !typedMeanwhile()
      ) {
        holdForDecision();
        return;
      }
      status({
        error: isSessionEnded(reason)
          ? t(sessionEndedKey(true, quiltorClient.platform.session.reopensInPlace()))
          : reason instanceof Error
            ? reason.message
            : t("saveFailed"),
      });
      return;
    } finally {
      clearTimeout(overdue);
      setAdopting((current) => (current === family ? null : current));
      if (adoptionRef.current === attempt) adoptionRef.current = null;
    }
    status();
  };
  const discardDraft = ({ found }: DraftOffer) => {
    drafts.discard(found);
    setDraftOfferStatus({ busy: false, overdue: false, error: "" });
  };
  const postponeDraft = (closed: DraftOffer) => {
    const { found } = closed;
    // Closed while the takeover is not answered: given up. What the page saves from now on goes
    // on a line of its own, and the draft stays for the next visit.
    const attempt = adoptionRef.current;
    if (attempt) {
      attempt.abandoned = true;
      draftGateway(found.family).leaveLine();
    }
    // An expired draft goes with this answer, unless its taking over is still unanswered.
    drafts.postpone(closed, !attempt);
    setDraftOfferStatus({ busy: false, overdue: false, error: "" });
  };
  // The hint goes once the comparison it announces has come.
  if (adoptedLate && saveByFamily[adoptedLate].failure instanceof ApplicationGatewayError) {
    const failure = saveByFamily[adoptedLate].failure as ApplicationGatewayError;
    if (failure.category === "conflict") setAdoptedLate(null);
  }
  // What is open belongs in the status line. The numbers are here anyway; every workspace
  // counts the thing it can give an account of.
  const { today, ...todayWords } = useTodayWords(manuscript, session.world?.id);
  const garden = useGarden(manuscript, today);
  const { target: dailyTarget, words: wordsToday, shown: showsToday } = todayWords;
  const summary = useMemo(() => {
    if (workspace.workspace === "text") {
      const bookChapters = manuscript ? chaptersInBook(manuscript) : [];
      const words = manuscript ? bookWordCount(manuscript) : 0;
      const target = manuscript?.writingGoal?.wordTarget;
      const todayEntry = showsToday && (
        <StatusBarItem essential={dailyTarget !== undefined}>
          {dailyTarget === undefined
            ? t(wordsToday === 1 ? "todayWordsOne" : "todayWords", {
                words: wordsToday.toLocaleString(locale),
              })
            : t(dailyTarget === 1 ? "todayWordsOfOne" : "todayWordsOfTarget", {
                words: wordsToday.toLocaleString(locale),
                target: dailyTarget.toLocaleString(locale),
              })}
        </StatusBarItem>
      );
      return (
        <>
          {dailyTarget !== undefined && todayEntry}
          <StatusBarItem>{t("nChapters", { n: bookChapters.length })}</StatusBarItem>
          <StatusBarItem>
            {t("nStandardPages", {
              n: standardPages(words, locale),
            })}
          </StatusBarItem>
          <StatusBarItem>
            {target
              ? t(target === 1 ? "wordsOfOne" : "wordsOfTarget", {
                  words: words.toLocaleString(locale),
                  target: target.toLocaleString(locale),
                })
              : t("nWordsTotal", { n: words.toLocaleString(locale) })}
          </StatusBarItem>
          {/* Without a goal it stands last, so nothing moves when it appears. */}
          {dailyTarget === undefined && todayEntry}
        </>
      );
    }
    if (workspace.workspace === "storyboard") {
      return (
        <StatusBarItem>
          {t("storyboardNodeCount", { count: storyboards?.nodes.length ?? 0 })}
        </StatusBarItem>
      );
    }
    return (
      <>
        <StatusBarItem>
          {t("nElements", { n: countBoardElements(figures?.nodes ?? []) })}
        </StatusBarItem>
        <StatusBarItem>{t("nRelationships", { n: figures?.edges.length ?? 0 })}</StatusBarItem>
      </>
    );
  }, [
    workspace.workspace,
    manuscript,
    figures,
    storyboards,
    dailyTarget,
    wordsToday,
    showsToday,
    t,
    locale,
  ]);
  const flushAll = useCallback(async () => {
    do {
      await Promise.all([manuscriptSave.flush(), figureSave.flush(), storyboardSave.flush()]);
      // A stream that finished first may have changed while another one was still saving.
    } while (manuscriptSave.isDirty() || figureSave.isDirty() || storyboardSave.isDirty());
  }, [
    manuscriptSave.flush,
    manuscriptSave.isDirty,
    figureSave.flush,
    figureSave.isDirty,
    storyboardSave.flush,
    storyboardSave.isDirty,
  ]);
  // Unbind the documents from their world, so nothing that happens to them later is saved.
  // `force` is for a world the server has just replaced; the documents stay on screen then.
  const releaseDocuments = useCallback(
    ({ clear, force = false }: { clear: boolean; force?: boolean }): boolean => {
      const worldId = documentsBinding.current?.worldId ?? null;
      if (force) {
        // The server already holds other documents; unbind before anything else can run.
        documentsBinding.current = null;
        discardManuscript({ onScreen: true });
        discardFigures({ onScreen: true });
        discardStoryboards({ onScreen: true });
        return true;
      }
      if (isManuscriptDirty() || isFiguresDirty() || isStoryboardsDirty()) {
        console.warn("[quiltor] release refused: unsaved changes", {
          worldId,
          at: new Date().toISOString(),
        });
        return false;
      }
      if (!(discardManuscript() && discardFigures() && discardStoryboards())) {
        console.warn("[quiltor] release refused: a save is still running", {
          worldId,
          at: new Date().toISOString(),
        });
        return false;
      }
      documentsBinding.current = null;
      setDocumentsLoad(null);
      setPendingLoads([]);
      if (clear) {
        manuscriptHistory.clear();
        figureHistory.clear();
        storyboardHistory.clear();
      }
      return true;
    },
    [
      discardFigures,
      discardManuscript,
      discardStoryboards,
      figureHistory.clear,
      isFiguresDirty,
      isManuscriptDirty,
      isStoryboardsDirty,
      manuscriptHistory.clear,
      setPendingLoads,
      storyboardHistory.clear,
    ],
  );
  // After a restore or sync without a confirmation (T-447).
  const outcome = useOutcome({
    worldId: session.world?.id,
    unsaved: unsavedList.length > 0,
    saving: () => savesUnderway.current > 0,
    saves: saveByFamily,
    shown: () => [
      documentsBinding.current,
      latestManuscriptRef.current,
      latestFiguresRef.current,
      latestStoryboardsRef.current,
    ],
    onConflict: (family) => {
      // The comparison would open behind the versions dialog and could not be used there
      // (F-447-9). No restore or sync is cut off by this: each saves first, and that save ends
      // in the same conflict.
      overlays.close();
      setRecoveryFamily(family);
    },
    adopt: (stored) => {
      const binding = documentsBinding.current;
      if (!binding || !session.isSelected(binding)) return;
      const { manuscript, storyWorld, storyboards } = quiltorClient.application;
      loadDocuments(
        linkedDocuments(
          manuscript.adoptPersisted(stored.manuscript),
          storyWorld.adoptPersisted(stored.figures),
          storyboards.adoptPersisted(stored.storyboards),
        ),
        // A binding of its own: an answer still awaited belongs to the documents before.
        { ...binding },
        true,
      );
      drafts.offerAgain();
    },
  });
  const { replaced: endOutcome } = outcome;
  // A restore replaced the world on the server; the documents on screen must never save over it.
  const releaseReplacedDocuments = useCallback(() => {
    endOutcome();
    releaseDocuments({ clear: false, force: true });
  }, [endOutcome, releaseDocuments]);
  const returnToWorldSelection = useCallback(async () => {
    setBlockedAction(null);
    try {
      await flushAll();
    } catch {
      // Keep the drafts and their histories open; SaveStatus exposes the failed stream.
      setBlockedAction("exitWorldSaveFailed");
      return;
    }
    if (!releaseDocuments({ clear: true })) {
      setBlockedAction("exitWorldUnsaved");
      return;
    }
    setRecoveryFamily(null);
    overlays.close();
    overlays.closeAssistant();
    session.close();
  }, [flushAll, overlays.close, overlays.closeAssistant, releaseDocuments, session.close]);
  // The preview is gone, so there is nothing to save: release it and open a fresh one.
  const openFreshExample = useCallback(async () => {
    setBlockedAction(null);
    if (!releaseDocuments({ clear: true })) {
      // No preview is left to save into: trying again cannot help, rescuing the text can.
      setBlockedAction(session.previewExpired ? "examplePreviewUnsaved" : "exitWorldSaveFailed");
      return;
    }
    setRecoveryFamily(null);
    overlays.close();
    overlays.closeAssistant();
    session.close();
    await session.openExample(locale);
  }, [
    locale,
    overlays.close,
    overlays.closeAssistant,
    releaseDocuments,
    session.close,
    session.openExample,
    session.previewExpired,
  ]);
  const unsavedDocuments = useCallback(
    () =>
      (
        [
          ["manuscript", isManuscriptDirty, latestManuscriptRef],
          ["figures", isFiguresDirty, latestFiguresRef],
          ["storyboards", isStoryboardsDirty, latestStoryboardsRef],
        ] as const
      )
        .filter(([, isDirty]) => isDirty())
        .map(([family, , latest]) => [family, latest.current] as const),
    [isFiguresDirty, isManuscriptDirty, isStoryboardsDirty],
  );
  // The author deleted a draft, or another tab let go of one: there may be room now (F-427-1).
  const { retry: retryKeeping } = drafts;
  const retryDrafts = useCallback(
    () => setRoomMade(retryKeeping(unsavedDocuments())),
    [retryKeeping, unsavedDocuments],
  );
  const noSpace = noSpaceFamily !== undefined;
  useEffect(() => {
    if (!noSpace) return;
    const onStorage = (event: StorageEvent) => {
      if (event.newValue === null) retryDrafts();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [noSpace, retryDrafts]);
  // Signing out once more after that: the author was told the text is unsaved, so this goes on
  // to the provider, whose session is still open. Nothing more is sent on the ended session.
  // The draft of the unsaved text is the only copy that outlives the page, so it alone stays on
  // this device, for this account (D-102). It is put down before anything is forgotten: where
  // the device refuses it, nothing is. The browser asks before the page is left either way.
  const leaveEndedSession = useCallback(
    (result: IdentityLogoutResult) => {
      const unsaved = unsavedDocuments();
      documentsBinding.current = null;
      const kept = drafts.keepForLeaving(unsaved);
      if (kept) forgetAccountOnDevice(shell.account?.sub, kept);
      shell.leave(result);
    },
    [drafts.keepForLeaving, shell.account?.sub, shell.leave, unsavedDocuments],
  );
  const signingOut = useRef(false);
  const logout = useCallback(async () => {
    if (signingOut.current) return;
    signingOut.current = true;
    setBlockedAction(null);
    try {
      await flushAll();
    } catch (reason) {
      signingOut.current = false;
      if (!endedSession) setBlockedAction("logoutSaveFailed");
      else if (isSessionEnded(reason)) leaveEndedSession(endedSession);
      else setBlockedAction("loggedOutUnsaved");
      return;
    }
    // The session first: until the server has ended it, the author is signed in, the documents
    // stay bound to their world, and what this device keeps for the account stays (T-425).
    let result: IdentityLogoutResult;
    try {
      result = await shell.logout();
    } catch {
      setBlockedAction("logoutFailed");
      return;
    } finally {
      signingOut.current = false;
    }
    try {
      // What was typed while the request was out. The session is gone by now, so this fails
      // where an edit is left over: the save status then offers to sign in again and the text
      // stays, rather than being dropped with the page.
      await flushAll();
    } catch {
      setEndedSession(result);
      setBlockedAction("loggedOutUnsaved");
      return;
    }
    if (!releaseDocuments({ clear: false })) {
      setEndedSession(result);
      setBlockedAction("loggedOutUnsaved");
      return;
    }
    // Drafts and assistant history belong to the person signed in on this device;
    // signing out leaves none behind.
    forgetAccountOnDevice(shell.account?.sub);
    shell.leave(result);
  }, [
    endedSession,
    flushAll,
    leaveEndedSession,
    releaseDocuments,
    shell.account?.sub,
    shell.logout,
    shell.leave,
  ]);

  const changeFigures = useCallback(
    (next: FigureState) => {
      const renamed =
        figures &&
        next.nodes.find((node) =>
          figures.nodes.some((previous) => previous.id === node.id && previous.name !== node.name),
        );
      if (renamed) {
        const previous = figures.nodes.find((node) => node.id === renamed.id);
        if (previous) setPendingRename({ id: renamed.id, from: previous.name, to: renamed.name });
      }
      figureHistory.change(next);
    },
    [figureHistory.change, figures],
  );

  const purgeWorld = useMemo(
    () => purgeWorldWith(session.purge, drafts.forgetWorld),
    [drafts.forgetWorld, session.purge],
  );

  const executeCommand = useCallback(
    (command: string) => {
      overlays.close();
      if (workspace.execute(command)) return;
      if (command === "writing-goals") return overlays.open("goals");
      if (command === "writing-garden") return overlays.open("garden");
      if (command === "replace") {
        // Not when it is open already: that would leave the focus mode.
        if (workspace.workspace !== "text") workspace.selectWorkspace("text");
        return openReplace();
      }
      // The palette ids stay what they were; each now names a way into the versions dialog.
      const versions = versionsOptionsForCommand(command);
      if (versions) overlays.open("versions", versions);
    },
    [
      openReplace,
      overlays.close,
      overlays.open,
      workspace.execute,
      workspace.selectWorkspace,
      workspace.workspace,
    ],
  );

  // A preview is neither synced nor versioned (§11.4.3): menu, palette and shortcut all follow this.
  const versionsAvailable = session.world?.preview !== true;
  // The dialog shows the message itself while it is open.
  const outcomeInDialog = overlays.overlay === "versions";
  const outcomeNotice = outcomeInDialog ? null : outcome.notice;
  useApplicationShortcuts({
    focus: workspace.focus,
    setFocus: workspace.setFocus,
    openOverlay: overlays.open,
    flushAll,
    workspace: workspace.workspace,
    undoManuscript: manuscriptHistory.undo,
    redoManuscript: manuscriptHistory.redo,
    undoFigures: figureHistory.undo,
    redoFigures: figureHistory.redo,
    undoStoryboards: storyboardHistory.undo,
    redoStoryboards: storyboardHistory.redo,
    openReplace,
    versionsAvailable,
  });

  return (
    <CapabilitiesProvider value={capabilities} user={userCapabilities}>
      <WorldSessionBoundary
        worlds={session.worlds}
        world={session.world}
        needsSignIn={session.needsSignIn}
        authError={session.authError}
        opening={session.opening}
        onLeaveOpening={session.close}
        loadError={session.loadError}
        ready={Boolean(session.world && manuscript && figures && storyboards)}
        theme={preference}
        onTheme={setPreference}
        onOpen={session.open}
        onOpenExample={session.openExample}
        onCreate={session.create}
        onDelete={session.remove}
        trash={session.trash}
        trashError={session.trashError}
        onLoadTrash={session.loadTrash}
        onRestore={session.restore}
        onPurge={purgeWorld}
        onProjectImported={session.projectImported}
        syncAvailable={capabilities?.deviceSync === true}
        damagedWorld={session.damagedWorld}
        notice={
          shell.holder && session.worlds ? (
            <DraftsNotice holder={shell.holder} page={drafts.page} worlds={session.worlds} />
          ) : undefined
        }
      >
        {session.world && manuscript && figures && storyboards && (
          <Suspense
            fallback={
              <PageState kind="loading" mark={<BrandMark />}>
                <p>{t("openingWorkshop")}</p>
              </PageState>
            }
          >
            <AppShell
              title={session.world.title}
              workspace={workspace.workspace}
              onWorkspace={workspace.selectWorkspace}
              phase={activeSave.phase}
              savedAt={activeSave.savedAt}
              error={
                activeSave.failure instanceof NetworkFailure
                  ? t(draftKept ? "saveUnreachable" : "saveUnreachableNotKept")
                  : isSaveTimeout(activeSave.failure)
                    ? t(draftKept ? "saveSlow" : "saveSlowNotKept")
                    : isSaveInvalid(activeSave.failure)
                      ? t(draftKept ? "saveInvalidKept" : "saveInvalidNotKept")
                      : activeSave.error
              }
              errorId={activeSave.errorId}
              warning={mirrorWarnings[activeSaveFamily] ? t("backupMirrorFailed") : undefined}
              retry={activeSave.retry}
              signInRequired={activeSave.signInRequired}
              signInInPlace={quiltorClient.platform.session.reopensInPlace()}
              draftKept={draftKept}
              onSignIn={() => {
                // The desktop window signs itself in again and goes on writing; anywhere else
                // the provider's page opens in a new tab (T-460).
                void (async () => {
                  const code = await quiltorClient.platform.session.openCode();
                  if (code) {
                    try {
                      await quiltorClient.application.identity.reopen(code);
                      activeSave.retry();
                      return;
                    } catch {
                      // The code was not accepted: the page below is the way left.
                    }
                  }
                  void quiltorClient.platform.externalNavigation.open(loginUrl(locale));
                })();
              }}
              onRecover={() => setRecoveryFamily(activeSaveFamily)}
              theme={theme}
              onTheme={toggleTheme}
              onSearch={() => overlays.open("palette")}
              onVersions={
                versionsAvailable ? () => overlays.open("versions", { tab: "versions" }) : undefined
              }
              onExportProject={() => setProjectExportOpen(true)}
              onGettingStarted={() => setGettingStartedOpen(true)}
              onAssistant={overlays.toggleAssistant}
              onExitWorld={returnToWorldSelection}
              whoami={shell.account}
              onLogout={signOutOffered ? logout : undefined}
              version={shell.version}
              summary={summary}
              notice={
                worldDamaged ||
                session.world.preview ||
                blockedAction ||
                connectionLost ||
                slowSave ||
                noSpaceFamily ||
                roomMade ||
                adoptedLate ||
                outcomeNotice ? (
                  <>
                    {worldDamaged ? (
                      <WorldDamagedNotice
                        onDownload={documentsReady ? () => setWorldTextOpen(true) : undefined}
                      />
                    ) : (
                      session.world.preview && (
                        <ExamplePreviewNotice
                          expired={session.previewExpired}
                          onOpenNew={() => void openFreshExample()}
                        />
                      )
                    )}
                    <ShellNotice
                      blocked={blockedAction}
                      connectionLost={connectionLost}
                      slowSave={slowSave}
                      draftKept={draftKept}
                      noSpace={
                        noSpaceFamily
                          ? {
                              others: drafts.othersKept,
                              onManage: () => setDraftListOpen(true),
                              onRescue: () => setRecoveryFamily(noSpaceFamily),
                            }
                          : null
                      }
                      roomMade={roomMade}
                      adoptedLate={adoptedLate !== null}
                      outcome={outcomeNotice}
                      onDismiss={() => {
                        // Only the message shown: a blocked action stands in front of the hint,
                        // which is still to be read once it is closed (F-427-16).
                        if (blockedAction) setBlockedAction(null);
                        else setAdoptedLate(null);
                      }}
                    />
                  </>
                ) : undefined
              }
            >
              <NoteReferenceProvider
                candidates={noteReferenceCandidates}
                backlinks={noteReferenceBacklinks}
                onOpenReference={openNoteReference}
                onOpenBacklink={openNoteBacklink}
              >
                <WorkspaceSurface
                  key={session.world.id}
                  worldId={session.world.id}
                  worldTitle={session.world.title}
                  documentsReady={documentsReady}
                  workspace={workspace.workspace}
                  manuscript={manuscript}
                  figures={figures}
                  storyboards={storyboards}
                  orphanedMentions={orphanedMentions}
                  manuscriptHistory={manuscriptHistory}
                  figureHistory={figureHistory}
                  storyboardHistory={storyboardHistory}
                  referenceCandidates={noteReferenceCandidates}
                  onFiguresChange={changeFigures}
                  onElementNoteChange={updateElementNote}
                  target={workspace.target}
                  onNavigate={workspace.navigate}
                  focus={workspace.focus}
                  onFocus={workspace.setFocus}
                  onSave={flushAll}
                  onOpenWritingGoals={() => overlays.open("goals")}
                  onOpenGarden={() => overlays.open("garden")}
                  garden={
                    <GardenSlot
                      garden={garden}
                      textReady={documentsReady}
                      onOpen={() => overlays.open("garden")}
                    />
                  }
                  currentChapterId={currentChapterId}
                  onCurrentChapterId={setCurrentChapterId}
                  openChapterTrashToken={openChapterTrashToken}
                  onChapterTrashOpened={chapterTrashOpened}
                  replaceRequest={replaceRequest}
                  onReplaceRequestTaken={replaceRequestTaken}
                  chapterFilter={chapterFilter}
                  onChapterFilter={setChapterFilter}
                  versionsAvailable={versionsAvailable}
                />
              </NoteReferenceProvider>
            </AppShell>
            {!outcomeInDialog && outcome.announcement}
            {recoveryFamily && (
              <RecoveryDialog
                key={recoveryFamily}
                manuscript={manuscript}
                figures={figures}
                storyboards={storyboards}
                conflictFamily={recoveryInConflictMode ? recoveryFamily : undefined}
                onCompare={recoveryInConflictMode ? comparePersisted : undefined}
                onKeepLocal={recoveryInConflictMode ? keepLocalDraft : undefined}
                onLoadPersisted={recoveryInConflictMode ? loadPersistedDraft : undefined}
                onClose={() => {
                  // A held-back load needs a decision; closing would leave the workspace locked.
                  // Once it is made, the next held-back family asks for its own.
                  const pending = pendingLoadsRef.current;
                  if (pending.includes(recoveryFamily)) return;
                  setRecoveryFamily(pending[0] ?? null);
                }}
              />
            )}
            {worldTextOpen && !recoveryFamily && (
              <RecoveryDialog
                worldText
                manuscript={manuscript}
                figures={figures}
                storyboards={storyboards}
                onClose={() => setWorldTextOpen(false)}
              />
            )}
            {draftOffer && !recoveryFamily && (
              <DraftOfferDialog
                key={draftOffer.found.key}
                family={draftOffer.found.family}
                draft={draftOffer.found.draft}
                unreadable={draftOffer.unreadable}
                expired={draftOffer.expired}
                items={
                  draftOffer.unreadable
                    ? []
                    : draftChanges(
                        draftOffer.found.family,
                        draftOffer.found.draft.value,
                        { manuscript, figures, storyboards }[draftOffer.found.family],
                        t("untitled"),
                      )
                }
                busy={draftOfferStatus.busy}
                overdue={draftOfferStatus.overdue}
                error={draftOfferStatus.error}
                onAdopt={() => void adoptDraft(draftOffer)}
                onDiscard={() => discardDraft(draftOffer)}
                onClose={() => postponeDraft(draftOffer)}
                onSeen={() => drafts.offered(draftOffer.found)}
              />
            )}
            {draftListOpen && shell.holder && (
              <DraftListDialog
                holder={shell.holder}
                page={drafts.page}
                worlds={[session.world, ...(session.worlds ?? [])]}
                freed={roomMade}
                onDeleted={retryDrafts}
                onClose={() => setDraftListOpen(false)}
              />
            )}
            {projectExportOpen && (
              <ProjectExportDialog
                worldId={session.world.id}
                flush={flushAll}
                onClose={() => setProjectExportOpen(false)}
              />
            )}
            {gettingStartedOpen && (
              <GettingStartedDialog
                onWrite={() => workspace.selectWorkspace("text")}
                onImportText={() => workspace.selectWorkspace("text")}
                onSearch={() => overlays.open("palette")}
                onAssistant={overlays.toggleAssistant}
                onClose={() => setGettingStartedOpen(false)}
              />
            )}
            <OverlayHost
              overlay={overlays.overlay}
              versions={overlays.versions}
              onCloseOverlay={overlays.close}
              assistantOpen={overlays.assistantOpen}
              assistantEverOpened={overlays.assistantEverOpened}
              accountSub={conversationSub}
              onCloseAssistant={overlays.closeAssistant}
              worldId={session.world.id}
              manuscript={manuscript}
              currentChapterId={currentChapterId}
              figures={figures}
              storyboards={storyboards}
              onAssistantFiguresChange={figureHistory.change}
              onShowFigures={() => workspace.selectWorkspace("figures")}
              onNavigate={workspace.navigate}
              onWorkspace={workspace.setWorkspace}
              onTarget={workspace.setTarget}
              onCommand={executeCommand}
              flushAll={flushAll}
              onDocumentsReplaced={releaseReplacedDocuments}
              outcome={outcome}
              syncAvailable={capabilities?.deviceSync === true}
              versionsAvailable={versionsAvailable}
              pendingRename={pendingRename}
              onManuscriptReplace={replaceManuscriptText}
              onManuscriptUpdate={manuscriptHistory.update}
              today={today}
              garden={garden}
              onChangeGardenMinimum={() => overlays.open("gardenMinimum")}
              onCloseRename={() => setPendingRename(null)}
              onShowSetAside={() => {
                overlays.close();
                workspace.selectWorkspace("text");
                setChapterFilter("set-aside");
              }}
              onOpenChapterTrash={() => {
                overlays.close();
                workspace.selectWorkspace("text");
                setOpenChapterTrashToken((token) => token + 1);
              }}
            />
          </Suspense>
        )}
      </WorldSessionBoundary>
    </CapabilitiesProvider>
  );
}
