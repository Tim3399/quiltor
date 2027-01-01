import { Handle, type NodeProps, NodeResizer, Position } from "@xyflow/react";
import { ExternalLink, Frame, LayoutDashboard, Scaling, StickyNote } from "lucide-react";
import { type MouseEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { IconButton, ScrollArea, TextField } from "../../design";
import { useI18n } from "../../i18n";
import { cardKindClassName, GRAPH_CONNECTION_HANDLES } from "../graph";
import { NoteEditor, titleHeadingLines } from "../notes";
import type { StoryboardBoardNode, StoryboardReferenceNode } from "./model";
import {
  isGrowingCard,
  STORYBOARD_NODE_SIZES,
  type StoryboardFlowNode,
  type StoryboardFlowNodeData,
} from "./storyboardCanvasModel";
import "./StoryboardNode.css";

export const storyboardNodeTypes = { storyboard: StoryboardCanvasNode };

/**
 * The card's own scroller, and only then.
 *
 * `nowheel` hands the wheel to this body instead of the canvas -- necessary while there is
 * something to scroll here, wrong the rest of the time: a board full of short cards would
 * swallow every zoom, because the pointer is almost always over one of them. So the class
 * is worn only while the content actually overflows.
 */
function StoryboardNodeBody({ children }: { children: ReactNode }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [scrollable, setScrollable] = useState(false);

  const measure = useCallback(() => {
    const body = bodyRef.current;
    if (!body) return;
    const overflows = (element: HTMLElement) => element.scrollHeight - element.clientHeight > 1;
    // A note brings its own scroller along, inside CodeMirror. The body then reports no
    // overflow at all while forty lines sit inside it -- the card wore no `nowheel`, and
    // the wheel zoomed the canvas instead of scrolling the note.
    //
    // The class goes on that scroller, not on the body around it. The body reaches further
    // than its content: a note's format bar hangs out over the card's edge, and there is
    // nothing to scroll above it -- a `nowheel` on the body would have swallowed the
    // canvas zoom there.
    // Only what was marked here: the written note holds the wheel by its own class.
    for (const element of body.querySelectorAll<HTMLElement>("[data-scrolls]")) {
      element.classList.remove("nowheel");
      delete element.dataset.scrolls;
    }
    for (const element of body.querySelectorAll<HTMLElement>("*")) {
      if (!overflows(element)) continue;
      const overflowY = getComputedStyle(element).overflowY;
      if (overflowY !== "auto" && overflowY !== "scroll") continue;
      element.classList.add("nowheel");
      element.dataset.scrolls = "";
    }
    setScrollable(overflows(body));
  }, []);

  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    measure();
    const observers: { disconnect: () => void }[] = [];
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(measure);
      observer.observe(body);
      for (const child of body.children) observer.observe(child);
      observers.push(observer);
    }
    // A foreign scroller grows without any size changing: typed lines only raise its
    // scrollHeight. A ResizeObserver does not see that.
    if (typeof MutationObserver === "function") {
      const observer = new MutationObserver(measure);
      observer.observe(body, { subtree: true, childList: true, characterData: true });
      observers.push(observer);
    }
    return () => {
      for (const observer of observers) observer.disconnect();
    };
  }, [measure]);

  return (
    <ScrollArea
      ref={bodyRef}
      className={`storyboard-node__body${scrollable ? " nowheel" : ""}`}
      axis="y"
      gutter="auto"
      overscroll="contain"
      scrollbar="thin"
      surface="transparent"
    >
      {children}
    </ScrollArea>
  );
}

function ConnectionHandles({
  directedLabel,
  undirectedLabel,
}: {
  directedLabel: string;
  undirectedLabel: string;
}) {
  return (
    <>
      <Handle
        id={GRAPH_CONNECTION_HANDLES.incoming}
        className="directed-handle incoming-handle"
        type="target"
        position={Position.Left}
        title={directedLabel}
      />
      <Handle
        id={GRAPH_CONNECTION_HANDLES.neutralTop}
        className="neutral-handle"
        type="source"
        position={Position.Top}
        title={undirectedLabel}
      />
      <Handle
        id={GRAPH_CONNECTION_HANDLES.outgoing}
        className="directed-handle outgoing-handle"
        type="source"
        position={Position.Right}
        title={directedLabel}
      />
      <Handle
        id={GRAPH_CONNECTION_HANDLES.neutralBottom}
        className="neutral-handle"
        type="source"
        position={Position.Bottom}
        title={undirectedLabel}
      />
    </>
  );
}

function StoryboardConnectionHandles() {
  const { t } = useI18n();
  return (
    <ConnectionHandles
      directedLabel={t("storyboardConnectDirectedHint")}
      undirectedLabel={t("storyboardConnectUndirectedHint")}
    />
  );
}

function ResizeControls({
  data,
  selected,
  drawnHeight,
}: {
  data: StoryboardFlowNodeData;
  selected: boolean;
  /** What React Flow measured: a card grown with its note is higher than stored. */
  drawnHeight?: number;
}) {
  const { t } = useI18n();
  const { item } = data;
  const fallback = STORYBOARD_NODE_SIZES[item.kind];
  const growing = isGrowingCard(item);
  const renderedHeight = growing
    ? Math.max(drawnHeight ?? 0, item.height ?? fallback.height, fallback.height)
    : (item.height ?? fallback.height);
  const heightAtStart = useRef<number | undefined>(undefined);
  return (
    <>
      <NodeResizer
        isVisible={selected}
        minWidth={item.kind === "group" ? STORYBOARD_NODE_SIZES.reference.width : 200}
        minHeight={
          item.kind === "group"
            ? 180
            : item.kind === "reference" || item.kind === "storyboard"
              ? fallback.height
              : 120
        }
        handleClassName="storyboard-node__resize-handle"
        lineClassName="storyboard-node__resize-line"
        onResizeStart={(_, size) => {
          heightAtStart.current = size.height;
        }}
        onResizeEnd={(_, size) => {
          // A grown card dragged only wider or narrower keeps its floor: storing the drawn
          // height would stop it from shrinking with its note again (T-373).
          const kept =
            growing &&
            heightAtStart.current !== undefined &&
            Math.abs(size.height - heightAtStart.current) < 1;
          data.onPatch(item.id, {
            x: size.x,
            y: size.y,
            width: size.width,
            height: kept ? (item.height ?? fallback.height) : size.height,
          });
        }}
      />
      {selected && (
        <IconButton
          className="storyboard-node__resize-action nodrag nopan"
          label={t("storyboardResizeNode")}
          icon={<Scaling />}
          onClick={() =>
            data.onPatch(item.id, {
              width: (item.width ?? fallback.width) + 40,
              height: renderedHeight + 30,
            })
          }
        />
      )}
    </>
  );
}

/**
 * Whether the note no longer fits its card. Only then does its last line fade out and the
 * whole text become the card's tooltip: a note that fits is shown whole and plain (T-373).
 */
function useOverflowing() {
  const ref = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const measure = () => setOverflowing(element.scrollHeight > element.clientHeight + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    measure();
    return () => observer.disconnect();
  }, []);
  return { ref, overflowing };
}

/**
 * Scrolls the written note under a finger. The canvas takes the browser's own touch scrolling
 * (`touch-action: none`), and its gestures stop the event before React hears of it.
 */
function useTouchScroll(written: HTMLElement | null) {
  useEffect(() => {
    if (!written) return undefined;
    let finger = 0;
    const start = (event: TouchEvent) => {
      finger = event.touches[0].clientY;
    };
    const move = (event: TouchEvent) => {
      const scroller = written.querySelector<HTMLElement>(".cm-scroller");
      if (!scroller || event.touches.length !== 1) return;
      const zoom = scroller.getBoundingClientRect().height / scroller.offsetHeight || 1;
      scroller.scrollTop += (finger - event.touches[0].clientY) / zoom;
      finger = event.touches[0].clientY;
    };
    written.addEventListener("touchstart", start, { passive: true });
    written.addEventListener("touchmove", move, { passive: true });
    return () => {
      written.removeEventListener("touchstart", start);
      written.removeEventListener("touchmove", move);
    };
  }, [written]);
}

function StoryboardNodeNoteEditor({ data }: { data: StoryboardFlowNodeData }) {
  const { t } = useI18n();
  const { item } = data;
  const isNoteCard = item.kind === "note";
  const { ref: noteRef, overflowing } = useOverflowing();
  // The note's wrapper while it is written in.
  const [written, setWritten] = useState<HTMLElement | null>(null);
  useTouchScroll(written);
  // A reference or storyboard card is called what its title line says (T-662).
  const name =
    item.kind === "reference" || item.kind === "storyboard"
      ? cardTitle(data, t("untitled"))
      : (item.label ??
        (item.kind === "group" ? t("storyboardGroupKind") : t("storyboardNoteKind")));
  const editorLabel = isNoteCard
    ? t("storyboardNoteEditorLabel")
    : t("storyboardNodeNoteEditorLabel", { name });
  const context = data.boardContext ?? data.boardTitle ?? t("storyboardTitle");
  const className =
    `storyboard-node__note ${isNoteCard ? "" : "storyboard-node__note--compact"}`.trim();
  // A reference card shows the one note of its element and writes into the element's own
  // document, so every view of the element and every board shows the same text (T-177).
  const element =
    item.kind === "reference" && data.elementNote !== undefined
      ? { target: item.target, note: data.elementNote }
      : null;
  if (element && element.note === null) {
    return (
      <div className={className}>
        <p className="storyboard-node__note-missing" role="note">
          {data.elementInTrash ? t("storyboardElementInTrash") : t("storyboardElementDeleted")}
        </p>
      </div>
    );
  }
  const note = element?.note ?? {
    text: item.text ?? "",
    noteReferences: item.noteReferences,
    noteMarks: item.noteMarks,
  };

  // A note that opens with the card's own title as a heading does not repeat it on the card.
  // Only while nobody writes: the card's CSS shows the line again once the editor has focus.
  const hiddenLines = element ? titleHeadingLines(note, name) : 0;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: no control of its own -- it notes that the editor inside has the focus
    <div
      ref={isNoteCard ? undefined : noteRef}
      // While the note is written in, the wheel scrolls its text and not the board.
      className={written ? `${className} nowheel` : className}
      onFocus={(event) => setWritten(event.currentTarget)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setWritten(null);
      }}
      data-title-heading-lines={hiddenLines || undefined}
      data-overflowing={(!isNoteCard && overflowing) || undefined}
      title={!isNoteCard && overflowing ? note.text : undefined}
    >
      <NoteEditor
        owner={element ? element.target : { kind: "storyboard", id: item.id }}
        label={editorLabel}
        value={note.text}
        references={note.noteReferences}
        marks={note.noteMarks}
        placeholder={
          isNoteCard ? t("storyboardNotePlaceholder") : t("storyboardNodeNotePlaceholder")
        }
        size="compact"
        // On a reference or storyboard card the note is still a note, not a single line: the
        // text takes whatever height the card has, rather than a fixed row count.
        fill
        labelHidden
        fieldClassName="storyboard-node-note-field nodrag nopan"
        formatActionClassName="storyboard-note-format nodrag nopan"
        className="storyboard-note-control nodrag nopan"
        focus={{
          openLabel: t("storyboardNoteFocusOpen"),
          title: isNoteCard
            ? t("storyboardNoteFocusTitle", { context })
            : t("storyboardNodeNoteFocusTitle", { name, context }),
          closeLabel: t("storyboardNoteFocusClose"),
          editorLabel,
        }}
        focusButtonClassName="nodrag nopan"
        onChange={(text, references, marks) =>
          element
            ? data.onElementNoteChange?.(element.target, text, references, marks)
            : data.onNoteChange(item.id, text, references, marks)
        }
      />
    </div>
  );
}

/** What a reference or storyboard card is called, never blank (T-662). */
function cardTitle({ item, boardTitle }: StoryboardFlowNodeData, untitled: string): string {
  const own = item.kind === "storyboard" ? boardTitle?.trim() || item.label : item.label;
  return own?.trim() || untitled;
}

/** The title line of a reference or storyboard card; the tooltip reads out a cut one (T-662). */
function StoryboardNodeTitle({ data }: { data: StoryboardFlowNodeData }) {
  const { t } = useI18n();
  const text = cardTitle(data, t("untitled"));
  return (
    <strong className="storyboard-node__title" title={text}>
      {text}
    </strong>
  );
}

const keepFocus = (event: MouseEvent) => event.preventDefault();

function StoryboardCanvasNode({ data, selected, height }: NodeProps<StoryboardFlowNode>) {
  const { t } = useI18n();
  const { item } = data;
  const className = [
    "storyboard-node",
    `storyboard-node--${item.kind}`,
    ...cardKindClassName(data.cardKind).split(" "),
    selected ? "is-selected" : "",
  ]
    .filter(Boolean)
    .join(" ");

  if (item.kind === "note") {
    return (
      <article className={className} data-storyboard-node-kind="note">
        <ResizeControls data={data} selected={selected} drawnHeight={height} />
        <StoryboardConnectionHandles />
        <header className="storyboard-node__header">
          <span className="storyboard-node__kind">
            <StickyNote aria-hidden="true" />
            {t("storyboardNoteKind")}
          </span>
        </header>
        <StoryboardNodeBody>
          <StoryboardNodeNoteEditor data={data} />
        </StoryboardNodeBody>
      </article>
    );
  }

  if (item.kind === "reference") {
    return (
      <article className={className} data-storyboard-node-kind="reference">
        <ResizeControls data={data} selected={selected} drawnHeight={height} />
        <StoryboardConnectionHandles />
        <header className="storyboard-node__header storyboard-node__header--titled">
          <StoryboardNodeTitle data={data} />
          <span className="storyboard-node__kind">
            <ExternalLink aria-hidden="true" />
            {t("storyboardReferenceKind")}
          </span>
        </header>
        <StoryboardNodeBody>
          <StoryboardNodeNoteEditor data={data} />
          <IconButton
            className="storyboard-node__open nodrag nopan"
            size="touch"
            label={t("storyboardOpenReference")}
            title={t("storyboardOpenReference")}
            // The note closes its title lines when it loses the focus, and the card shrinks:
            // a press must not move the button from under the pointer (T-373).
            onMouseDown={keepFocus}
            icon={<ExternalLink />}
            onClick={() => data.onOpenReference(item as StoryboardReferenceNode)}
          />
        </StoryboardNodeBody>
      </article>
    );
  }

  if (item.kind === "storyboard") {
    return (
      <article className={className} data-storyboard-node-kind="storyboard">
        <ResizeControls data={data} selected={selected} drawnHeight={height} />
        <StoryboardConnectionHandles />
        <header className="storyboard-node__header storyboard-node__header--titled">
          <StoryboardNodeTitle data={data} />
          <span className="storyboard-node__kind">
            <LayoutDashboard aria-hidden="true" />
            {t("storyboardBoardKind")}
          </span>
        </header>
        <StoryboardNodeBody>
          <StoryboardNodeNoteEditor data={data} />
          <IconButton
            className="storyboard-node__open nodrag nopan"
            size="touch"
            label={t("storyboardOpenBoard")}
            title={t("storyboardOpenBoard")}
            // The note closes its title lines when it loses the focus, and the card shrinks:
            // a press must not move the button from under the pointer (T-373).
            onMouseDown={keepFocus}
            icon={<LayoutDashboard />}
            onClick={() => data.onOpenBoard(item as StoryboardBoardNode)}
          />
        </StoryboardNodeBody>
      </article>
    );
  }

  return (
    <article className={className} data-storyboard-node-kind="group">
      <ResizeControls data={data} selected={selected} drawnHeight={height} />
      <StoryboardConnectionHandles />
      <header className="storyboard-node__header">
        <span className="storyboard-node__kind">
          <Frame aria-hidden="true" />
          {t("storyboardGroupKind")}
        </span>
      </header>
      <StoryboardNodeBody>
        <TextField
          fieldClassName="storyboard-group-title-field nodrag nopan"
          className="storyboard-group-title-control nodrag nopan"
          label={t("storyboardGroupTitle")}
          labelHidden
          value={item.label ?? ""}
          onChange={(event) => data.onPatch(item.id, { label: event.target.value })}
        />
        <StoryboardNodeNoteEditor data={data} />
      </StoryboardNodeBody>
    </article>
  );
}
