import { act, fireEvent, render } from "@testing-library/react";
import { ReactFlowProvider, useStoreApi } from "@xyflow/react";
import { Profiler, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n";
import type { FigureState } from "../model";
import { FigureCanvas } from "./FigureCanvas";
import { NO_HIDDEN_KINDS } from "./figureTypeFilter";
import { type FigureCanvasController, useFigureCanvas } from "./useFigureCanvas";
import { WorldOverviewPanel } from "./WorldOverviewPanel";

/*
 * What one zoom step costs on the real React Flow, counted and not timed (T-393): how often the
 * board commits, how often it draws an edge, and whether the edges stay in the page. jsdom has
 * no layout, so the sizes the cards take in the browser are given here, from the same tier class
 * and the same CSS variables.
 */
const drawn = vi.hoisted(() => ({ edges: [] as string[] }));

vi.mock("@xyflow/react", async (importOriginal) => {
  const original = await importOriginal<typeof import("@xyflow/react")>();
  return {
    ...original,
    // Every render of a relationship edge renders its line once.
    BaseEdge: (props: Parameters<typeof original.BaseEdge>[0]) => {
      drawn.edges.push(String(props.id));
      return <path data-testid="line" d={props.path} />;
    },
  };
});

function cardSize(node: Element) {
  const card = node.querySelector(".story-node");
  if (card?.classList.contains("zoom-overview")) return { width: 32, height: 32 };
  if (!card?.classList.contains("zoom-compact")) return { width: 200, height: 96 };
  const surface = node.closest<HTMLElement>(".flow-area");
  const variable = (name: string) => Number.parseFloat(surface?.style.getPropertyValue(name) ?? "");
  return { width: variable("--node-compact-width"), height: variable("--node-compact-height") };
}

function sizeOf(element: Element) {
  if (element.classList.contains("react-flow__node")) return cardSize(element);
  if (element.classList.contains("react-flow__handle")) return { width: 10, height: 10 };
  return { width: 1200, height: 800 };
}

/** Observers that report when the test says so, and only targets whose size is a new one. */
class LayoutObserver {
  static all = new Set<LayoutObserver>();
  private sizes = new Map<Element, string>();
  constructor(private readonly callback: ResizeObserverCallback) {
    LayoutObserver.all.add(this);
  }
  observe(target: Element) {
    this.sizes.set(target, "");
  }
  unobserve(target: Element) {
    this.sizes.delete(target);
  }
  disconnect() {
    this.sizes.clear();
    LayoutObserver.all.delete(this);
  }
  report(): boolean {
    const entries: ResizeObserverEntry[] = [];
    for (const [target, last] of this.sizes) {
      const { width, height } = sizeOf(target);
      if (last === `${width}x${height}`) continue;
      this.sizes.set(target, `${width}x${height}`);
      entries.push({ target, contentRect: { width, height } } as unknown as ResizeObserverEntry);
    }
    if (entries.length) this.callback(entries, this as unknown as ResizeObserver);
    return entries.length > 0;
  }
}

/** The browser's layout after a change: every observer reports, until no size changes any more. */
function layOut() {
  for (let round = 0; round < 5; round += 1) {
    let changed = false;
    act(() => {
      for (const observer of LayoutObserver.all) changed = observer.report() || changed;
    });
    if (!changed) return;
  }
  throw new Error("the sizes of the board do not settle");
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", LayoutObserver);
  vi.stubGlobal(
    "DOMMatrixReadOnly",
    class {
      m22 = 1;
    },
  );
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return sizeOf(this).width;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return sizeOf(this).height;
  });
  // A handle sits on the side of its card that its class names.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const { width, height } = sizeOf(this);
    const node = this.classList.contains("react-flow__handle") && this.closest(".react-flow__node");
    const card = node ? cardSize(node) : { width: 0, height: 0 };
    const at = (side: string) => this.classList.contains(`react-flow__handle-${side}`);
    const left = at("right") ? card.width : at("left") ? 0 : card.width / 2;
    const top = at("bottom") ? card.height : at("top") ? 0 : card.height / 2;
    const [right, bottom] = [left + width, top + height];
    return { x: left, y: top, left, top, right, bottom, width, height, toJSON: () => ({}) };
  });
});

afterEach(() => {
  LayoutObserver.all.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const CARDS = 12;
const world: FigureState = {
  nodes: Array.from({ length: CARDS }, (_, index) => ({
    id: `n${index}`,
    x: (index % 4) * 480,
    y: Math.floor(index / 4) * 360,
    name: `Figur ${index}`,
    type: "person" as const,
  })),
  // Two relationships per card; every third has no label and is drawn from React Flow's own ends.
  edges: Array.from({ length: CARDS * 2 }, (_, index) => ({
    id: `e${index}`,
    from: `n${index % CARDS}`,
    to: `n${(index + (index < CARDS ? 1 : 5)) % CARDS}`,
    label: index % 3 === 0 ? "" : "kennt",
  })),
};

const noop = () => {};
// One list for all renders, as FigureWorkspace gives it: with a new one each time the board would
// merge the timeline into its cards again after every render, without end.
const NONE: never[] = [];

function openBoard() {
  const board = {
    commits: 0,
    controller: null as unknown as FigureCanvasController,
    figure: null as string | null,
    chooseFigure: noop as (id: string | null) => void,
    chooseEdge: noop as (id: string | null) => void,
    store: null as unknown as ReturnType<typeof useStoreApi>,
  };
  function Board() {
    const [figure, setFigure] = useState<string | null>(null);
    const [edge, setEdge] = useState<string | null>(null);
    const store = useStoreApi();
    Object.assign(board, { figure, chooseFigure: setFigure, chooseEdge: setEdge, store });
    const controller = useFigureCanvas({
      state: world,
      onChange: noop,
      selected: world.nodes.find((node) => node.id === figure) ?? null,
      timeline: NONE,
      presence: NONE,
      activeMomentId: null,
      journeyOverlayOpen: false,
      relationshipsVisible: true,
      hiddenKinds: NO_HIDDEN_KINDS,
      selectedEdgeId: edge,
      onSelectNode: setFigure,
      onDeselectNode: () => setFigure(null),
      onSelectEdge: noop,
      onStopConnecting: noop,
      onEnsureRelationshipsVisible: noop,
      onConnectionError: noop,
    });
    board.controller = controller;
    return (
      <FigureCanvas
        controller={controller}
        connecting={false}
        playing={false}
        onCancelConnecting={noop}
        onSelectEdge={setEdge}
        onOpenNodeMenu={noop}
        onClearSelection={noop}
      />
    );
  }
  const { container } = render(
    <I18nProvider>
      <ReactFlowProvider>
        <Profiler
          id="board"
          onRender={() => {
            board.commits += 1;
          }}
        >
          <Board />
        </Profiler>
      </ReactFlowProvider>
    </I18nProvider>,
  );
  layOut();
  const edges = () => [...container.querySelectorAll(".react-flow__edge")];
  /** Zooms, lets the browser lay out, and returns what that took. */
  const zoomTo = (zoom: number) => {
    const before = edges();
    board.commits = 0;
    drawn.edges.length = 0;
    act(() => board.controller.onMove({ x: 0, y: 0, zoom }));
    layOut();
    const perEdge = world.edges.map((edge) => drawn.edges.filter((id) => id === edge.id).length);
    return {
      commits: board.commits,
      mostDrawsOfAnEdge: Math.max(...perEdge),
      edgesTakenDown: before.filter((edge) => !edge.isConnected).length,
    };
  };
  /** The edges drawn again by `change`. */
  const drawnBy = (change: () => void) => {
    drawn.edges.length = 0;
    act(change);
    layOut();
    return [...new Set(drawn.edges)];
  };
  const card = (id: string) => {
    const node = container.querySelector(`.react-flow__node[data-id="${id}"]`);
    if (!node) throw new Error(`${id} is not on the board`);
    return node;
  };
  const ringed = () =>
    [...container.querySelectorAll<HTMLElement>(".react-flow__node.selected")].map(
      (node) => node.dataset.id,
    );
  return { board, card, container, drawnBy, edges, ringed, zoomTo };
}

const cardsOf = (container: HTMLElement, tier: string) =>
  container.querySelectorAll(`.react-flow__node .story-node.zoom-${tier}`).length;

describe("what a zoom step renders on the figure board", () => {
  it("draws every edge once at most when the zoom tier changes, and takes none down", () => {
    const { container, edges, zoomTo } = openBoard();
    expect(edges()).toHaveLength(world.edges.length);
    zoomTo(1);
    expect(cardsOf(container, "detail")).toBe(CARDS);

    // The tier on the cards, their new sizes, the labels placed around them: a commit each.
    for (const [zoom, tier] of [
      [0.6, "compact"],
      [0.2, "overview"],
      [0.4, "compact"],
      [1, "detail"],
    ] as const) {
      const cost = zoomTo(zoom);
      expect(cardsOf(container, tier), `cards at ${zoom}`).toBe(CARDS);
      expect(cost, `to ${zoom}`).toEqual({
        commits: expect.any(Number),
        mostDrawsOfAnEdge: 1,
        edgesTakenDown: 0,
      });
      expect(cost.commits, `commits to ${zoom}`).toBeLessThanOrEqual(3);
    }
  });

  it("draws every edge once when the compact cards grow with a zoom step", () => {
    const { zoomTo } = openBoard();
    zoomTo(0.45);

    const cost = zoomTo(0.4);

    expect(cost).toEqual({
      commits: expect.any(Number),
      mostDrawsOfAnEdge: 1,
      edgesTakenDown: 0,
    });
    expect(cost.commits).toBeLessThanOrEqual(2);
  });

  it("draws no edge for a step that leaves the compact cards their size", () => {
    const { zoomTo } = openBoard();
    zoomTo(0.6);

    expect(zoomTo(0.55)).toMatchObject({ mostDrawsOfAnEdge: 0, edgesTakenDown: 0 });
  });

  it("does not render the list of the world again beside a board that renders", () => {
    let reads = 0;
    const counted = {
      nodes: world.nodes,
      get edges() {
        reads += 1;
        return world.edges;
      },
    };
    const list = () => (
      <I18nProvider>
        <WorldOverviewPanel state={counted} selectedId={null} onSelect={noop} onReveal={noop} />
      </I18nProvider>
    );
    const { rerender } = render(list());
    expect(reads).toBeGreaterThan(0);
    reads = 0;

    rerender(list());

    expect(reads).toBe(0);
  });
});

describe("what a choice on the figure board renders (F-393s6-1)", () => {
  it("draws no edge for a figure, and for a relationship only the one", () => {
    const { board, drawnBy, ringed } = openBoard();
    // The labels are placed again for a new list of edges only.
    const { edges } = board.controller;

    expect(drawnBy(() => board.chooseFigure("n1"))).toEqual([]);
    expect(ringed()).toEqual(["n1"]);
    expect(board.controller.edges).toBe(edges);
    expect(drawnBy(() => board.chooseFigure(null))).toEqual([]);

    expect(drawnBy(() => board.chooseEdge("e1"))).toEqual(["e1"]);
    expect(drawnBy(() => board.chooseEdge("e2")).sort()).toEqual(["e1", "e2"]);
    expect(board.controller.edges).toBe(edges);
    expect(drawnBy(() => board.chooseEdge(null))).toEqual(["e2"]);
  });
});

describe("the keys on a card, on the real React Flow (F-393s5-2)", () => {
  function press(board: ReturnType<typeof openBoard>, id: string, key: string) {
    fireEvent.keyDown(board.card(id), { key });
    return { ring: board.ringed(), inspector: board.board.figure };
  }

  it("choose a figure with Enter and Space, for the ring and the inspector", () => {
    const opened = openBoard();
    expect(press(opened, "n0", "Enter")).toEqual({ ring: ["n0"], inspector: "n0" });
    expect(press(opened, "n1", " ")).toEqual({ ring: ["n1"], inspector: "n1" });
  });

  it("let go of the figure with Escape, and of none on a card that was not chosen", () => {
    const opened = openBoard();
    press(opened, "n0", "Enter");
    expect(press(opened, "n1", "Escape")).toEqual({ ring: ["n0"], inspector: "n0" });
    expect(press(opened, "n0", "Escape")).toEqual({ ring: [], inspector: null });
  });

  it("go on to a figure still chosen when Escape takes one out of several", () => {
    const opened = openBoard();
    press(opened, "n0", "Enter");
    act(() =>
      opened.board.controller.onNodesChange([{ id: "n1", type: "select", selected: true }]),
    );
    expect(opened.ringed()).toEqual(["n0", "n1"]);
    expect(press(opened, "n0", "Escape")).toEqual({ ring: ["n1"], inspector: "n1" });
  });
});

describe("ring and inspector on the other ways to choose (F-393s8-1, F-393s8-2)", () => {
  const line = (opened: ReturnType<typeof openBoard>, id: string) => {
    const edge = opened.container.querySelector(`.react-flow__edge[data-id="${id}"]`);
    if (!edge) throw new Error(`${id} is not on the board`);
    return edge;
  };
  const both = (opened: ReturnType<typeof openBoard>) => ({
    ring: opened.ringed(),
    inspector: opened.board.figure,
  });
  const choose = (opened: ReturnType<typeof openBoard>, id: string) => {
    fireEvent.keyDown(opened.card(id), { key: "Enter" });
    // React Flow counts the keys held: without the release, a later Shift would be two.
    fireEvent.keyUp(opened.card(id), { key: "Enter" });
  };

  it("keeps the ring when a relationship is chosen by its line", () => {
    const opened = openBoard();
    choose(opened, "n0");
    fireEvent.click(line(opened, "e1"));
    expect(line(opened, "e1").classList).toContain("selected");
    expect(both(opened)).toEqual({ ring: ["n0"], inspector: "n0" });
  });

  it("has no line that takes the focus, and Enter on one changes nothing", () => {
    const opened = openBoard();
    choose(opened, "n0");
    fireEvent.keyDown(line(opened, "e1"), { key: "Enter" });
    expect(line(opened, "e1").getAttribute("tabindex")).toBeNull();
    expect(both(opened)).toEqual({ ring: ["n0"], inspector: "n0" });
  });

  it("puts the inspector on a figure of a rectangle drawn with Shift", () => {
    HTMLElement.prototype.setPointerCapture ??= () => {};
    HTMLElement.prototype.releasePointerCapture ??= () => {};
    const opened = openBoard();
    choose(opened, "n0");
    const pane = opened.container.querySelector(".react-flow__pane");
    if (!pane) throw new Error("the board has no pane");
    // jsdom has no PointerEvent: a mouse event under its name carries place and button.
    const pointer = (type: string, x: number, y: number) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
      Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 1 } });
      fireEvent(pane, event);
    };
    fireEvent.keyDown(document.body, { key: "Shift", code: "ShiftLeft" });
    // From between the first two cards to past the fourth: the first row without its first card.
    const [x, y, zoom] = opened.board.store.getState().transform;
    const screen = (worldX: number, worldY: number) =>
      [worldX * zoom + x, worldY * zoom + y] as const;
    pointer("pointerdown", ...screen(440, -40));
    pointer("pointermove", ...screen(1700, 200));
    pointer("pointerup", ...screen(1700, 200));
    fireEvent.keyUp(document.body, { key: "Shift", code: "ShiftLeft" });
    const { ring, inspector } = both(opened);
    expect(ring).not.toContain("n0");
    expect(ring).toContain(inspector);
  });

  it("chooses a card by Enter and Space with the lock closed, as a click does", () => {
    const opened = openBoard();
    act(() => opened.board.store.setState({ elementsSelectable: false }));
    fireEvent.keyDown(opened.card("n1"), { key: "Enter" });
    expect(both(opened)).toEqual({ ring: ["n1"], inspector: "n1" });
    fireEvent.keyDown(opened.card("n2"), { key: " " });
    expect(both(opened)).toEqual({ ring: ["n2"], inspector: "n2" });
    // A click with Command or Ctrl chooses there too: nothing is selected to take out.
    act(() => opened.board.store.setState({ multiSelectionActive: true }));
    fireEvent.keyDown(opened.card("n3"), { key: "Enter" });
    expect(both(opened)).toEqual({ ring: ["n3"], inspector: "n3" });
  });
});
