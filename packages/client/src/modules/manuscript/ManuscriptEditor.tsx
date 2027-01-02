import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  type StateEffect,
} from "@codemirror/state";
import {
  EditorView,
  hoverTooltip,
  keymap,
  placeholder as placeholderExtension,
} from "@codemirror/view";
import { useEffect, useInsertionEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { EchoGuard, REPORT_AGAIN_MS } from "../../shared/echoGuard";
import { editorNavigationKeymap } from "../../shared/editorNavigationKeymap";
import { useLatest } from "../../shared/hooks/useLatest";
import { randomId } from "../../shared/id";
import { minimalChange, throughChange } from "../../shared/minimalChange";
import {
  nativeSelection,
  pendingSelection,
  withPendingSelection,
} from "../../shared/pendingSelection";
import type { VersionDiffProjection } from "../history";
import type { FigureNode } from "../story-world";
import { EntityMentionCard, type EntityMentionDescription } from "./EntityMentionCard";
import {
  createdMention,
  type EditorCompletion,
  suggestEditorCompletion,
} from "./editorCompletions";
import {
  editorDecorationExtensions,
  setHeldSelection,
  setIssueDecorations,
  setMarkDecorations,
  setMentionDecorations,
  setReadabilityBars,
  setSearchDecorations,
  setVersionDiffDecorations,
} from "./editorDecorations";
import { keepInSight } from "./keepInSight";
import { mapMarks, toggleMark } from "./marks";
import { mapMentions } from "./mentions";
import type { EntityMention, TextMark, TextMarkKind, WritingIssue } from "./model";
import type { ReadabilityStep } from "./readability";

const controlledUpdate = Annotation.define<boolean>();
// Stable stand-ins for absent decoration props. A fresh `[]` default differs on every render
// and made its effect dispatch a transaction each time. A transaction that redraws, or one
// that reaches a view whose observer has never read a selection, makes CodeMirror drop a DOM
// selection it has not read yet and write its own back, so one that landed between "select
// all" and typing put the typed text in front of the old text (T-159). Callers that have
// nothing to decorate pass these too instead of a fresh `[]`.
export const NO_MENTIONS: EntityMention[] = [];
const NO_MARKS: TextMark[] = [];
export const NO_ISSUES: WritingIssue[] = [];
const NO_ENTITIES: FigureNode[] = [];
export const NO_SEARCH_MATCHES: Array<{ from: number; to: number }> = [];

// Decoration props arrive from outside while the author may be mid-selection; each
// transaction carries a native selection the view has not read yet (T-161).
function decorate(instance: EditorView | null, effects: StateEffect<unknown>) {
  instance?.dispatch(withPendingSelection(instance, { effects }));
}

function sameRange(a: { anchor: number; head: number }, b: { anchor: number; head: number }) {
  return a.anchor === b.anchor && a.head === b.head;
}

export type EditorTextSelection = {
  from: number;
  to: number;
  text: string;
  rect: { left: number; top: number; width: number; height: number };
};

/**
 * The search bar is pinned to the top of the scrolling manuscript (`position: sticky`). A caret
 * that is scrolled into view has to stop below it, not behind it (T-457, F-457-3): the room the
 * bar takes while pinned is its offset from the top plus its own height, and a little air.
 */
function searchBarMargin(view: EditorView) {
  const bar = view.dom
    .closest(".editor-document")
    ?.querySelector<HTMLElement>(".text-search-navigation");
  if (!bar) return null;
  return { top: (Number.parseFloat(getComputedStyle(bar).top) || 0) + bar.offsetHeight + 4 };
}

/**
 * The part of the window in which the text can be read: below a pinned search bar and above the
 * keyboard of a phone, which covers the page without making it smaller.
 */
function readableSpan(view: EditorView) {
  const scroller = view.dom.closest(".editor-scroll")?.getBoundingClientRect();
  const { visualViewport } = window;
  const above = visualViewport ? visualViewport.offsetTop : 0;
  const below = above + (visualViewport?.height ?? window.innerHeight);
  return {
    top: Math.max(above, scroller?.top ?? 0) + (searchBarMargin(view)?.top ?? 0),
    bottom: Math.min(below, scroller?.bottom ?? below),
    /** Where a line scrolled to the center comes to stand. */
    center: scroller ? (scroller.top + scroller.bottom) / 2 : (above + below) / 2,
  };
}

function isReadable(view: EditorView, position: number) {
  const line = view.coordsAtPos(position);
  const { top, bottom } = readableSpan(view);
  return !!line && line.bottom > line.top && line.top >= top && line.bottom <= bottom;
}

/** Where the editor's document starts inside an enclosing scroller, in that scroller's offsets. */
function documentOffsetIn(view: EditorView, scroller: HTMLElement) {
  return view.documentTop - scroller.getBoundingClientRect().top + scroller.scrollTop;
}

/**
 * A scroll position in document coordinates: the line at the top of the viewport and how
 * far into it the viewport starts. Pixels alone do not survive a remount, because CodeMirror
 * estimates every line it has not measured yet (T-149b).
 */
export type EditorScrollAnchor = { pos: number; offset: number };

export type EditorViewSelection = {
  anchor: number;
  head: number;
};

export type ManuscriptEditorHandle = {
  focus: () => void;
  /** The caret the author sees; a native one CodeMirror has not read yet is taken over first. */
  getPosition: () => ManuscriptEditorPosition;
  /** The words selected at this moment; `onSelection` reports them a frame later. */
  selectedText: () => string;
  restorePosition: (position: ManuscriptEditorPosition) => void;
  /** Says where the caret stands in the text that comes from outside with this commit, and
   * whether its words are in sight now and have to stay so. */
  placeCaretInNextText: (position: number, inSight: boolean) => void;
  /** Run after CodeMirror has completed its pending geometry measurement and scroll anchoring. */
  afterMeasure?: (callback: (hasFocus: boolean) => void) => () => void;
  /** The document position at `scrollTop` of the given scroller; null above the text. */
  scrollAnchorAt?: (scroller: HTMLElement, scrollTop: number) => EditorScrollAnchor | null;
  /** The scroller offset that brings the anchor back to the top, from the current heights. */
  scrollTopForAnchor?: (scroller: HTMLElement, anchor: EditorScrollAnchor) => number | null;
  insert: (text: string) => void;
  insertEntity: (entity: FigureNode) => void;
  replaceSelection: (from: number, to: number, expected: string, text: string) => boolean;
  /** Bold or italic over a range -- the marked one by default. */
  toggleMark: (kind: TextMarkKind, range?: { from: number; to: number }) => boolean;
  cut: (from: number, to: number) => void;
  /** The last of the places that the author sees at this moment. */
  lastInView: <Place extends { from: number; to: number }>(places: Place[]) => Place | null;
  /** Scrolls to a range and puts the caret at its start; `focus` is false for a search bar. */
  reveal: (from: number, to: number, focus?: boolean) => void;
};

export type ManuscriptEditorPosition = {
  anchor: number;
  head: number;
  focused: boolean;
};

export function ManuscriptEditor({
  value,
  epoch = 0,
  label,
  placeholder,
  vocabulary,
  mentions = NO_MENTIONS,
  marks = NO_MARKS,
  issues = NO_ISSUES,
  entities = NO_ENTITIES,
  held = null,
  readabilityLabels = null,
  searchMatches = NO_SEARCH_MATCHES,
  activeSearchMatch = null,
  readOnly = false,
  versionDiff = null,
  versionDiffLabels,
  editorRef,
  initialSelection,
  onChange,
  onSelection,
  onViewSelectionChange,
  onSelectionMenu,
  onIssue,
  onOpenEntity,
  describeEntity = (entity) => entity.sub || entity.label || "",
  describeMention,
}: {
  value: string;
  /** A new number means `value` comes from outside the editor, whatever it says (T-454). */
  epoch?: number;
  label: string;
  placeholder: string;
  vocabulary: string[];
  mentions?: EntityMention[];
  marks?: TextMark[];
  issues?: WritingIssue[];
  entities?: FigureNode[];
  /** The passage the writing aid is holding, kept visible while focus is elsewhere. */
  held?: { from: number; to: number } | null;
  /** The words of the three readability steps; with them every paragraph carries its bar. */
  readabilityLabels?: Record<ReadabilityStep, string> | null;
  searchMatches?: Array<{ from: number; to: number }>;
  activeSearchMatch?: { from: number; to: number } | null;
  readOnly?: boolean;
  versionDiff?: VersionDiffProjection | null;
  versionDiffLabels?: {
    added: string;
    addedLineBreak: string;
    removed: string;
    formattingAdded: Record<"bold" | "italic", string>;
    formattingRemoved: Record<"bold" | "italic", string>;
  };
  editorRef: React.MutableRefObject<ManuscriptEditorHandle | null>;
  /**
   * Where the cursor starts when the view is created. A function is asked at that moment,
   * so an owner can hand over a one-time restore target it keeps in a ref without reading
   * the ref while rendering.
   */
  initialSelection?: EditorViewSelection | (() => EditorViewSelection | undefined);
  /** `again` repeats a report that has not come back as `value`. */
  onChange: (value: string, mentions: EntityMention[], marks: TextMark[], again?: boolean) => void;
  /** Every change of the marked range. Reports what is selected -- nothing more. */
  onSelection: (selection: EditorTextSelection | null) => void;
  onViewSelectionChange?: (selection: EditorViewSelection) => void;
  /** Only when the writer asks for the actions: right-click, or Shift+F10. */
  onSelectionMenu?: (selection: EditorTextSelection) => void;
  onIssue?: (issue: WritingIssue) => void;
  onOpenEntity?: (entity: FigureNode) => void;
  describeEntity?: (entity: FigureNode) => string;
  /** What the hover card says about a mention, composed where the words live. */
  describeMention?: (entity: FigureNode) => EntityMentionDescription;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  // Ranges of the document as the view holds it. The update listener and applyMark move them
  // ahead to what they hand to onChange; a commit puts the props in, but only once every report
  // has come back: until then the props belong to an older text (T-454).
  const mentionsRef = useRef(mentions || []);
  const marksRef = useRef(marks || []);
  // The same for the live text, while a historical version takes the editor.
  const liveMentionsRef = useRef<EntityMention[]>(NO_MENTIONS);
  const liveMarksRef = useRef<TextMark[]>(NO_MARKS);
  const guardRef = useRef(new EchoGuard());
  const renderedRef = useRef({ value, epoch, readOnly, outside: false });
  const changeRef = useRef(onChange);
  // The callback of the commit before, for the last report when a version opens.
  const previousChangeRef = useRef(onChange);
  const reportAgainTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Like useLatest, with what has come back since the last commit decided first.
  useInsertionEffect(() => {
    const before = renderedRef.current;
    previousChangeRef.current = changeRef.current;
    changeRef.current = onChange;
    let { outside } = before;
    if (before.readOnly !== readOnly) {
      liveMentionsRef.current = mentionsRef.current;
      liveMarksRef.current = marksRef.current;
    }
    if (before.epoch !== epoch || before.readOnly !== readOnly) {
      outside = true;
    } else if (before.value !== value) {
      outside = !guardRef.current.settle(value);
    }
    renderedRef.current = { value, epoch, readOnly, outside };
    if (outside || !guardRef.current.pending) {
      mentionsRef.current = mentions || [];
      marksRef.current = marks || [];
    }
  });
  // Latest-value refs, read by the listeners and commands the editor view is created with
  // once. They are current before any layout effect of the same commit, so the parent's
  // restore effects, which drive the view, already reach the new callbacks.
  const selectionRef = useLatest(onSelection);
  const viewSelectionRef = useLatest(onViewSelectionChange);
  const selectionMenuRef = useLatest(onSelectionMenu);
  const issueRef = useLatest(onIssue);
  const describeEntityRef = useLatest(describeEntity);
  const vocabularyRef = useLatest(vocabulary);
  const issuesRef = useLatest(issues);
  const entitiesRef = useLatest(entities || []);
  const readOnlyRef = useLatest(readOnly);
  // One Compartment for the whole life of the view: the readOnly effect reconfigures the one
  // the view was created with.
  const [editableCompartment] = useState(() => new Compartment());
  const savedLiveState = useRef<{
    anchor: number;
    head: number;
    scrollTop: number;
    scrollLeft: number;
  } | null>(null);
  /** Where the caret goes with the next text from outside, if somebody knows better. */
  const nextCaret = useRef<{ position: number; inSight: boolean } | null>(null);
  const wasReadOnly = useRef(readOnly);
  const [completion, setCompletion] = useState<EditorCompletion | null>(null);
  // The card is React's, rendered through the node CodeMirror hands over, so
  // the design system owns it the same way it owns every other surface.
  const [mentionCard, setMentionCard] = useState<{
    host: HTMLElement;
    entity: FigureNode;
  } | null>(null);
  // Turning read-only (a historical version opens) closes what belongs to live writing.
  // Adjusted during render, so the version never paints with the live completion or card.
  const [readOnlySeen, setReadOnlySeen] = useState(readOnly);
  if (readOnlySeen !== readOnly) {
    setReadOnlySeen(readOnly);
    if (readOnly) {
      setCompletion(null);
      setMentionCard(null);
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: The editor view is created once; controlled document updates are synchronized by the value effect below.
  useLayoutEffect(() => {
    if (!host.current) return;
    // `asked` separates the two things a selection can mean. Marking text only ever
    // reports what is marked; the actions menu belongs to the writer's explicit
    // request for it (right-click, Shift+F10) -- macOS behaviour, and the reason the
    // panel no longer springs up on an ordinary double-click.
    const reportSelection = (instance: EditorView, asked = false) => {
      const range = instance.state.selection.main;
      if (range.empty) {
        selectionRef.current(null);
        return;
      }
      const start = instance.coordsAtPos(range.from),
        end = instance.coordsAtPos(range.to);
      if (!start || !end) {
        selectionRef.current(null);
        return;
      }
      const selection = {
        from: range.from,
        to: range.to,
        text: instance.state.sliceDoc(range.from, range.to),
        rect: {
          left: Math.min(start.left, end.left),
          top: Math.min(start.top, end.top),
          width: Math.max(1, Math.abs(end.right - start.left)),
          height: Math.max(start.bottom, end.bottom) - Math.min(start.top, end.top),
        },
      };
      selectionRef.current(selection);
      if (asked) selectionMenuRef.current?.(selection);
    };
    const reportViewSelection = (instance: EditorView) => {
      // A historical snapshot reuses this editor, but its temporary cursor must never
      // replace the live chapter session that will be restored when history closes.
      if (readOnlyRef.current) return;
      const { anchor, head } = instance.state.selection.main;
      viewSelectionRef.current?.({ anchor, head });
    };
    // Toggling changes no character, so it is not a document change: the new ranges go
    // straight to whoever owns the text and come back as the `marks` prop. The decoration
    // effect is dispatched here as well so the passage changes weight under the cursor
    // rather than one React round-trip later.
    const applyMark = (
      instance: EditorView,
      kind: TextMarkKind,
      range?: { from: number; to: number },
    ) => {
      if (readOnlyRef.current) return false;
      const target = range ?? instance.state.selection.main;
      if (target.to <= target.from) return false;
      const next = toggleMark(marksRef.current, target.from, target.to, kind);
      marksRef.current = next;
      instance.dispatch({ effects: setMarkDecorations.of(next) });
      changeRef.current(instance.state.doc.toString(), mentionsRef.current, next);
      return true;
    };
    // Once per pause: the owner may have missed a report, or the text went there and back.
    // The second look only settles: a text reported twice can leave an entry open that the
    // repeated report came back for.
    const checkArrival = (current: EditorView, look: "first" | "second" | "last") => {
      if (!guardRef.current.pending || readOnlyRef.current) return;
      const text = current.state.doc.toString();
      if (text === renderedRef.current.value) {
        guardRef.current.clear();
        return;
      }
      if (look === "second") return;
      changeRef.current(text, mentionsRef.current, marksRef.current, true);
      if (look === "first")
        reportAgainTimer.current = setTimeout(
          () => checkArrival(current, "second"),
          REPORT_AGAIN_MS,
        );
    };
    const clampPosition = (position: number) => Math.max(0, Math.min(position, value.length));
    const startSelection =
      typeof initialSelection === "function" ? initialSelection() : initialSelection;
    const instance = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value,
        selection: startSelection
          ? EditorSelection.single(
              clampPosition(startSelection.anchor),
              clampPosition(startSelection.head),
            )
          : undefined,
        extensions: [
          pendingSelection,
          // Persisted offsets count every UTF-16 code unit. Treat only LF as CodeMirror's
          // structural separator so a CR in CRLF remains in the document and offsets stay exact.
          EditorState.lineSeparator.of("\n"),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({
            "aria-label": label,
            spellcheck: "true",
            role: "textbox",
            "aria-multiline": "true",
          }),
          editableCompartment.of([
            placeholderExtension(readOnlyRef.current ? "" : placeholder),
            EditorState.readOnly.of(readOnlyRef.current),
            EditorView.editable.of(!readOnlyRef.current),
            EditorView.contentAttributes.of({ tabindex: "0" }),
          ]),
          EditorState.transactionFilter.of((transaction) =>
            readOnlyRef.current &&
            transaction.docChanged &&
            !transaction.annotation(controlledUpdate)
              ? []
              : transaction,
          ),
          editorDecorationExtensions,
          hoverTooltip((_current, position) => {
            const mention = mentionsRef.current.find(
              (item) => position >= item.from && position <= item.to,
            );
            const entity =
              mention && entitiesRef.current.find((item) => item.id === mention.elementId);
            if (!mention || !entity) return null;
            return {
              pos: mention.from,
              end: mention.to,
              above: true,
              create: () => {
                const dom = document.createElement("div");
                dom.className = "entity-mention-host";
                setMentionCard({ host: dom, entity });
                return {
                  dom,
                  destroy: () =>
                    setMentionCard((current) => (current?.host === dom ? null : current)),
                };
              },
            };
          }),
          // Ctrl+End, Ctrl+Home, Page Up and Down work on the document, not on the drawn lines.
          keymap.of(editorNavigationKeymap),
          EditorView.scrollMargins.of(searchBarMargin),
          // Formatting belongs to the editor, not to the window: App.tsx's global handler
          // would fire in every field of the app, including ones where bold means nothing.
          keymap.of([
            {
              key: "Mod-a",
              run: (current) => {
                if (!readOnlyRef.current) return false;
                current.dispatch({
                  selection: EditorSelection.range(0, current.state.doc.length),
                });
                return true;
              },
            },
            { key: "Mod-b", preventDefault: true, run: (current) => applyMark(current, "bold") },
            { key: "Mod-i", preventDefault: true, run: (current) => applyMark(current, "italic") },
          ]),
          keymap.of([
            {
              key: "Tab",
              run: (current) => {
                if (readOnlyRef.current) return false;
                const range = current.state.selection.main;
                if (!range.empty) return false;
                const next = suggestEditorCompletion(
                  current.state.doc.toString(),
                  range.head,
                  entitiesRef.current,
                  vocabularyRef.current,
                  describeEntityRef.current,
                );
                if (!next) return false;
                const mention = next.entity
                  ? {
                      id: randomId(),
                      elementId: next.entity.id,
                      from: next.start,
                      to: next.start + next.word.length,
                      surface: next.word,
                      source: "completion" as const,
                      confidence: 1,
                    }
                  : undefined;
                current.dispatch({
                  changes: { from: next.start, to: next.end, insert: next.word },
                  selection: { anchor: next.start + next.word.length },
                  annotations: mention ? createdMention.of(mention) : undefined,
                  userEvent: "input.complete",
                });
                return true;
              },
            },
          ]),
          EditorView.domEventHandlers({
            click: (event) => {
              const id = (event.target as HTMLElement).closest<HTMLElement>("[data-writing-issue]")
                ?.dataset.writingIssue;
              const issue = id && issuesRef.current.find((item) => item.id === id);
              if (issue) {
                issueRef.current?.(issue);
                return true;
              }
              return false;
            },
            contextmenu: (event, current) => {
              if (readOnlyRef.current) {
                event.preventDefault();
                return true;
              }
              if (current.state.selection.main.empty) {
                const position = current.posAtCoords({ x: event.clientX, y: event.clientY });
                const word = position === null ? null : current.state.wordAt(position);
                if (word)
                  current.dispatch({ selection: EditorSelection.range(word.from, word.to) });
              }
              requestAnimationFrame(() => reportSelection(current, true));
              // Without this the browser adds its own menu on top of the one we just
              // opened -- on macOS a WebKit panel offering "Automatisch ausfüllen" and
              // "Dienste", covering ours. Returning false alone is not enough: CodeMirror
              // reads it as "not handled" and lets the event through. Same shape as the
              // Shift+F10 branch below, which has always got this right.
              event.preventDefault();
              return true;
            },
            keydown: (event, current) => {
              if (readOnlyRef.current && event.shiftKey && event.key === "F10") {
                event.preventDefault();
                return true;
              }
              if (!(event.shiftKey && event.key === "F10")) return false;
              event.preventDefault();
              const range = current.state.selection.main,
                word = range.empty ? current.state.wordAt(range.head) : null;
              if (word) current.dispatch({ selection: EditorSelection.range(word.from, word.to) });
              requestAnimationFrame(() => reportSelection(current, true));
              return true;
            },
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged || update.selectionSet) {
              reportViewSelection(update.view);
            }
            if (update.docChanged) {
              const range = update.state.selection.main;
              setCompletion(
                range.empty
                  ? suggestEditorCompletion(
                      update.state.doc.toString(),
                      range.head,
                      entitiesRef.current,
                      vocabularyRef.current,
                      describeEntityRef.current,
                    )
                  : null,
              );
              selectionRef.current(null);
              if (
                !update.transactions.some((transaction) => transaction.annotation(controlledUpdate))
              ) {
                let nextMentions = mentionsRef.current,
                  nextMarks = marksRef.current;
                for (const transaction of update.transactions) {
                  nextMentions = mapMentions(
                    nextMentions,
                    transaction.changes,
                    transaction.newDoc.toString(),
                  );
                  nextMarks = mapMarks(nextMarks, transaction.changes, transaction.newDoc.length);
                  const mention = transaction.annotation(createdMention);
                  if (mention)
                    nextMentions = [
                      ...nextMentions.filter(
                        (item) => item.to <= mention.from || item.from >= mention.to,
                      ),
                      mention,
                    ].sort((a, b) => a.from - b.from);
                }
                mentionsRef.current = nextMentions;
                marksRef.current = nextMarks;
                const text = update.state.doc.toString();
                guardRef.current.report(text);
                changeRef.current(text, nextMentions, nextMarks);
                clearTimeout(reportAgainTimer.current);
                reportAgainTimer.current = setTimeout(
                  () => checkArrival(update.view, "first"),
                  REPORT_AGAIN_MS,
                );
              }
            } else if (update.selectionSet) {
              const range = update.state.selection.main;
              setCompletion(
                range.empty
                  ? suggestEditorCompletion(
                      update.state.doc.toString(),
                      range.head,
                      entitiesRef.current,
                      vocabularyRef.current,
                      describeEntityRef.current,
                    )
                  : null,
              );
              requestAnimationFrame(() => reportSelection(update.view));
            }
          }),
        ],
      }),
    });
    view.current = instance;
    // An arrow key moves the browser's caret at once; CodeMirror takes it over on a later
    // selectionchange, key or measure, and drops a selectionchange that arrives after focus
    // has left the editor (T-570). The native selection is the author's only while the editor
    // has focus, and at the moment it loses it: without focus, a redraw (a writing hint) moves
    // that selection and CodeMirror does not write it back.
    const takeUnreadSelection = () => {
      const native = nativeSelection(instance);
      if (!native || sameRange(native, instance.state.selection.main)) return;
      // A composition or a held Android key is still CodeMirror's to finish.
      if (instance.compositionStarted || instance.plugin(pendingSelection)?.held) return;
      instance.dispatch({
        selection: EditorSelection.single(native.anchor, native.head),
        userEvent: "select",
      });
    };
    // Leaving the editor is the last such moment: the click that opens another view or a menu
    // takes focus first, and the session saved from the state is what the return restores.
    instance.contentDOM.addEventListener("blur", takeUnreadSelection);
    // When a script gives the text the focus back, as a closing dialog does, the native selection
    // is not the author's: the browser puts the caret at the start of the text, and a redraw
    // without focus moves one end of the selected word there. CodeMirror sets that right with the
    // next selectionchange; until then every reader of the native selection would take it for the
    // author's (F-204s15-4). The state holds what the author selected, so it is drawn at once.
    const content = instance.contentDOM;
    const focusContent = content.focus.bind(content);
    content.focus = (options) => {
      const already = instance.root.activeElement === content;
      focusContent(options);
      if (!already && instance.root.activeElement === content) instance.focus();
    };
    editorRef.current = {
      focus: () => instance.focus(),
      getPosition: () => {
        if (instance.hasFocus) takeUnreadSelection();
        const { anchor, head } = instance.state.selection.main;
        return { anchor, head, focused: instance.hasFocus };
      },
      selectedText: () => {
        if (instance.hasFocus) takeUnreadSelection();
        const { from, to } = instance.state.selection.main;
        return instance.state.sliceDoc(from, to);
      },
      restorePosition: ({ anchor, head, focused }) => {
        const length = instance.state.doc.length;
        const safeAnchor = Math.max(0, Math.min(anchor, length));
        const safeHead = Math.max(0, Math.min(head, length));
        instance.dispatch({ selection: EditorSelection.range(safeAnchor, safeHead) });
        if (focused) instance.focus();
      },
      placeCaretInNextText: (position, inSight) => {
        nextCaret.current = { position, inSight };
      },
      scrollAnchorAt: (scroller, scrollTop) => {
        const height = scrollTop - documentOffsetIn(instance, scroller);
        if (height <= 0) return null;
        const block = instance.lineBlockAtHeight(height);
        return { pos: block.from, offset: height - block.top };
      },
      scrollTopForAnchor: (scroller, anchor) => {
        if (anchor.pos > instance.state.doc.length) return null;
        return (
          documentOffsetIn(instance, scroller) +
          instance.lineBlockAt(anchor.pos).top +
          anchor.offset
        );
      },
      afterMeasure: (callback) => {
        let cancelled = false;
        let frame: number | null = null;
        instance.requestMeasure({
          read: () => undefined,
          write: () => {
            if (cancelled) return;
            const editorWindow = instance.dom.ownerDocument.defaultView ?? window;
            // Chromium may queue another virtual-layout measurement after this measure frame.
            // Wait through that settlement frame before declaring scroll anchoring complete.
            frame = editorWindow.requestAnimationFrame(() => {
              if (cancelled) return;
              frame = editorWindow.requestAnimationFrame(() => {
                frame = null;
                if (!cancelled) callback(instance.hasFocus);
              });
            });
          },
        });
        return () => {
          cancelled = true;
          if (frame !== null) {
            (instance.dom.ownerDocument.defaultView ?? window).cancelAnimationFrame(frame);
          }
        };
      },
      insert: (text) => {
        if (readOnlyRef.current) return;
        const range = instance.state.selection.main;
        instance.dispatch({
          changes: { from: range.from, to: range.to, insert: text },
          selection: { anchor: range.from + text.length },
          userEvent: "input",
        });
        instance.focus();
      },
      insertEntity: (entity) => {
        if (readOnlyRef.current) return;
        const range = instance.state.selection.main;
        const mention = {
          id: randomId(),
          elementId: entity.id,
          from: range.from,
          to: range.from + entity.name.length,
          surface: entity.name,
          source: "helper" as const,
          confidence: 1,
        };
        instance.dispatch({
          changes: { from: range.from, to: range.to, insert: entity.name },
          selection: { anchor: mention.to },
          annotations: createdMention.of(mention),
          userEvent: "input",
        });
        instance.focus();
      },
      replaceSelection: (from, to, expected, text) => {
        if (readOnlyRef.current) return false;
        if (instance.state.sliceDoc(from, to) !== expected) return false;
        instance.dispatch({
          changes: { from, to, insert: text },
          selection: { anchor: from + text.length },
          userEvent: "input",
        });
        instance.focus();
        return true;
      },
      toggleMark: (kind, range) => {
        if (readOnlyRef.current) return false;
        const applied = applyMark(instance, kind, range);
        instance.focus();
        return applied;
      },
      cut: (from, to) => {
        if (readOnlyRef.current) return;
        instance.dispatch({
          changes: { from, to, insert: "" },
          selection: { anchor: from },
          userEvent: "delete.cut",
        });
        instance.focus();
      },
      lastInView: (places) => {
        const { from: first, to: last } = instance.viewport;
        for (const place of [...places].reverse()) {
          if (place.from < first || place.to > last) continue;
          if (isReadable(instance, place.from)) return place;
        }
        return null;
      },
      reveal: (from, to, focus = true) => {
        const safeFrom = Math.max(0, Math.min(from, instance.state.doc.length)),
          safeTo = Math.max(safeFrom, Math.min(to, instance.state.doc.length));
        // On a small screen the bar or the keyboard may cover the center: then right below the bar.
        const { top, bottom, center } = readableSpan(instance);
        const covered = center - instance.defaultLineHeight < top;
        const hidden = center + instance.defaultLineHeight > bottom;
        instance.dispatch({
          selection: EditorSelection.cursor(safeFrom),
          effects: EditorView.scrollIntoView(EditorSelection.range(safeFrom, safeTo), {
            y: covered || hidden ? "start" : "center",
          }),
        });
        if (focus) instance.focus();
      },
    };
    reportViewSelection(instance);
    return () => {
      clearTimeout(reportAgainTimer.current);
      checkArrival(instance, "last");
      selectionRef.current(null);
      editorRef.current = null;
      view.current = null;
      // destroy() blurs a focused view; nothing is left then to report to.
      instance.contentDOM.removeEventListener("blur", takeUnreadSelection);
      instance.destroy();
    };
  }, [editorRef, label, placeholder]);

  useLayoutEffect(() => {
    const instance = view.current;
    if (!instance || wasReadOnly.current === readOnly) return;
    if (readOnly) {
      // The document still holds the live text; from here on the owner takes no reports.
      clearTimeout(reportAgainTimer.current);
      if (guardRef.current.pending)
        previousChangeRef.current(
          instance.state.doc.toString(),
          liveMentionsRef.current,
          liveMarksRef.current,
          true,
        );
      savedLiveState.current = {
        anchor: instance.state.selection.main.anchor,
        head: instance.state.selection.main.head,
        scrollTop: instance.scrollDOM.scrollTop,
        scrollLeft: instance.scrollDOM.scrollLeft,
      };
      selectionRef.current(null);
    }
    wasReadOnly.current = readOnly;
    instance.dispatch({
      effects: editableCompartment.reconfigure([
        placeholderExtension(readOnly ? "" : placeholder),
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
        EditorView.contentAttributes.of({ tabindex: "0" }),
      ]),
    });
  }, [editableCompartment, placeholder, readOnly]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: epoch is a trigger: a text from outside may be the one rendered before
  useEffect(() => {
    const instance = view.current;
    if (!instance) return;
    const restored = !readOnly ? savedLiveState.current : null;
    const clampPosition = (position: number) => Math.max(0, Math.min(position, value.length));
    const anchor = clampPosition(restored?.anchor ?? instance.state.selection.main.anchor);
    const head = clampPosition(restored?.head ?? instance.state.selection.main.head);
    const { outside } = renderedRef.current;
    renderedRef.current.outside = false;
    // While a report is on its way, `value` is an older text of the author's own: the document
    // is ahead and stays. A value from outside replaces it, and what was typed since with it.
    if (outside) guardRef.current.clear();
    const given = nextCaret.current;
    nextCaret.current = null;
    const shown = guardRef.current.pending ? value : instance.state.doc.toString();
    if (shown === value) {
      if (restored) instance.dispatch({ selection: EditorSelection.single(anchor, head) });
    } else if (!restored && !readOnly) {
      // An undo, or another writer: the caret stays at its words, and in sight if it was (T-455).
      const { main } = instance.state.selection;
      const change = minimalChange(shown, value, main.head);
      const seen = given?.inSight || isReadable(instance, main.head);
      const atChange = main.head === change.from || main.head === change.to;
      const { anchor: start, head: end } = given
        ? { anchor: given.position, head: given.position }
        : throughChange(main, change, shown, value);
      const selection = EditorSelection.range(start, end);
      // An undo whose change lies at the caret shows it, wherever the page stands.
      const show = seen || (atChange && given === null);
      instance.dispatch({
        changes: change,
        // Set during a composition it would break it off (T-161); CodeMirror maps it as well.
        ...(!instance.compositionStarted && { selection }),
        // Not the effect of the same name: CodeMirror clips its place to the text from before.
        scrollIntoView: show,
        annotations: controlledUpdate.of(true),
      });
      if (show) {
        const caret = () => instance.state.selection.main.head;
        keepInSight(
          instance,
          () => isReadable(instance, caret()),
          () => EditorView.scrollIntoView(caret()),
        );
      }
    } else {
      instance.dispatch({
        changes: { from: 0, to: instance.state.doc.length, insert: value },
        selection: EditorSelection.single(anchor, head),
        annotations: controlledUpdate.of(true),
      });
    }
    if (restored) {
      instance.scrollDOM.scrollTop = restored.scrollTop;
      instance.scrollDOM.scrollLeft = restored.scrollLeft;
      savedLiveState.current = null;
    }
  }, [epoch, readOnly, value]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: mentions are the trigger; the ref holds them for the document as it is
  useEffect(() => {
    decorate(view.current, setMentionDecorations.of(mentionsRef.current));
  }, [mentions]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: marks are the trigger; the ref holds them for the document as it is
  useEffect(() => {
    decorate(view.current, setMarkDecorations.of(marksRef.current));
  }, [marks]);
  useEffect(() => {
    decorate(view.current, setIssueDecorations.of(issues));
  }, [issues]);
  useEffect(() => {
    decorate(view.current, setHeldSelection.of(held));
  }, [held]);
  useEffect(() => {
    decorate(view.current, setReadabilityBars.of(readabilityLabels));
  }, [readabilityLabels]);
  useEffect(() => {
    decorate(
      view.current,
      setSearchDecorations.of({ matches: searchMatches, active: activeSearchMatch }),
    );
  }, [searchMatches, activeSearchMatch]);
  // The labels arrive as a fresh object on every render; only their text decides whether the
  // decorations need a transaction (T-159).
  const versionDiffLabelsKey = JSON.stringify(versionDiffLabels ?? null);
  useEffect(() => {
    const labels = JSON.parse(versionDiffLabelsKey) as typeof versionDiffLabels | null;
    decorate(
      view.current,
      setVersionDiffDecorations.of({
        projection: versionDiff,
        addedLabel: labels?.added ?? "",
        addedLineBreakLabel: labels?.addedLineBreak ?? "",
        removedLabel: labels?.removed ?? "",
        formattingAddedLabels: labels?.formattingAdded ?? { bold: "", italic: "" },
        formattingRemovedLabels: labels?.formattingRemoved ?? { bold: "", italic: "" },
      }),
    );
  }, [versionDiff, versionDiffLabelsKey]);

  return (
    <div className="prose-editor" ref={host} data-readonly={readOnly || undefined}>
      {!readOnly && completion && (
        <div className="word-completion" role="status" aria-live="polite">
          <kbd>Tab</kbd>
          <span>
            {completion.word}
            {completion.detail && <small className="completion-detail">{completion.detail}</small>}
          </span>
        </div>
      )}
      {mentionCard &&
        describeMention &&
        createPortal(
          <EntityMentionCard
            entity={mentionCard.entity}
            description={describeMention(mentionCard.entity)}
            onOpen={() => onOpenEntity?.(mentionCard.entity)}
          />,
          mentionCard.host,
        )}
    </div>
  );
}
