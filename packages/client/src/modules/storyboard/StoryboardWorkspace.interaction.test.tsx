import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ButtonHTMLAttributes, ComponentType, ReactNode } from "react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { WorldReferenceTarget } from "../../shared";
import type { WorldReferenceCandidate } from "../world-references";
import { createDefaultStoryboardState, type StoryboardState } from "./model";
import { StoryboardWorkspace } from "./StoryboardWorkspace";

// One object, as React Flow hands out: the fit's options are kept as long as it is.
const fitStore = vi.hoisted(() => ({ getState: () => ({}) }));

vi.mock("@xyflow/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@xyflow/react")>()),
  applyNodeChanges: (_changes: unknown, nodes: unknown) => nodes,
  // Read by the options of a fit, which the mocked canvas never performs.
  useStoreApi: () => fitStore,
  Background: () => null,
  BackgroundVariant: { Lines: "lines" },
  ConnectionLineType: { SmoothStep: "smoothstep" },
  ConnectionMode: { Loose: "loose" },
  Controls: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ControlButton: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  Handle: () => null,
  MiniMap: () => <div data-testid="storyboard-minimap" />,
  NodeResizer: () => null,
  Panel: ({ children }: { children: ReactNode }) => children,
  Position: { Bottom: "bottom", Left: "left", Right: "right", Top: "top" },
  ReactFlow: ({
    children,
    connectionLineType,
    defaultEdgeOptions,
    edges,
    elevateNodesOnSelect,
    nodes,
    nodeTypes,
    onInit,
    onConnect,
    onEdgeClick,
    onNodeClick,
    onNodeDoubleClick,
    onNodeDrag,
    onNodeDragStop,
    nodeClickDistance,
    nodeDragThreshold,
    nodesDraggable,
    nodesConnectable,
    elementsSelectable,
    zoomOnScroll,
    zoomOnPinch,
    zoomOnDoubleClick,
    panOnDrag,
    panOnScroll,
  }: {
    nodesDraggable?: boolean;
    nodesConnectable?: boolean;
    elementsSelectable?: boolean;
    zoomOnScroll?: boolean;
    zoomOnPinch?: boolean;
    zoomOnDoubleClick?: boolean;
    panOnDrag?: boolean;
    panOnScroll?: boolean;
    children?: ReactNode;
    connectionLineType?: string;
    defaultEdgeOptions?: { type?: string };
    edges: Array<{
      id: string;
      source: string;
      target: string;
      label?: unknown;
      markerEnd?: unknown;
    }>;
    elevateNodesOnSelect?: boolean;
    nodes: Array<{
      id: string;
      type?: string;
      data: Record<string, unknown>;
      position: { x: number; y: number };
      selected?: boolean;
    }>;
    nodeTypes?: Record<string, ComponentType<Record<string, unknown>>>;
    onInit?: (instance: {
      fitView: () => Promise<void>;
      getNode: () => undefined;
      setCenter: () => Promise<void>;
      setViewport: () => Promise<void>;
      screenToFlowPosition: (position: { x: number; y: number }) => { x: number; y: number };
    }) => void;
    onConnect?: (connection: {
      source: string;
      target: string;
      sourceHandle: string;
      targetHandle: string;
    }) => void;
    onEdgeClick?: (event: unknown, edge: (typeof edges)[number]) => void;
    onNodeClick?: (event: unknown, node: (typeof nodes)[number]) => void;
    onNodeDoubleClick?: (event: unknown, node: (typeof nodes)[number]) => void;
    onNodeDrag?: (event: unknown, node: (typeof nodes)[number]) => void;
    onNodeDragStop?: (event: unknown, node: (typeof nodes)[number]) => void;
    nodeClickDistance?: number;
    nodeDragThreshold?: number;
  }) => {
    onInit?.({
      fitView: vi.fn(async () => undefined),
      getNode: () => undefined,
      setCenter: vi.fn(async () => undefined),
      setViewport: vi.fn(async () => undefined),
      screenToFlowPosition: () => ({ x: 320, y: 180 }),
    });
    const group = nodes.find(
      (node) => (node.data.item as { kind?: unknown } | undefined)?.kind === "group",
    );
    return (
      <div
        data-testid="storyboard-flow"
        data-connection-line-type={connectionLineType}
        data-default-edge-type={defaultEdgeOptions?.type}
        data-elevate-nodes-on-select={String(elevateNodesOnSelect)}
        data-node-click-distance={nodeClickDistance}
        data-node-drag-threshold={nodeDragThreshold}
        data-nodes-draggable={String(nodesDraggable)}
        data-nodes-connectable={String(nodesConnectable)}
        data-elements-selectable={String(elementsSelectable)}
        data-navigation={JSON.stringify([
          zoomOnScroll,
          zoomOnPinch,
          zoomOnDoubleClick,
          panOnDrag,
          panOnScroll,
        ])}
      >
        <output aria-label="Flow-Positionen">
          {JSON.stringify(
            nodes.map((node) => ({ id: node.id, x: node.position.x, y: node.position.y })),
          )}
        </output>
        <output aria-label="Flow-Auswahl">
          {JSON.stringify(nodes.filter((node) => node.selected).map((node) => node.id))}
        </output>
        <output aria-label="Flow-Kanten">{JSON.stringify(edges)}</output>
        {nodes.map((node) => {
          const Node = nodeTypes?.[node.type ?? ""];
          return (
            <div key={node.id}>
              {Node ? (
                <Node id={node.id} data={node.data} selected={node.selected ?? false} />
              ) : null}
              <button type="button" onClick={() => onNodeClick?.(null, node)}>
                Test-{node.id}-auswählen
              </button>
            </div>
          );
        })}
        {nodes[0] && (
          <button type="button" onClick={() => onNodeDoubleClick?.(null, nodes[0])}>
            Test-Doppelklick
          </button>
        )}
        {nodes.length >= 2 && (
          <button
            type="button"
            onClick={() =>
              onConnect?.({
                source: nodes[0].id,
                target: nodes[1].id,
                sourceHandle: "neutral-bottom",
                targetHandle: "neutral-top",
              })
            }
          >
            Test-Verbindung erstellen
          </button>
        )}
        {edges[0] && (
          <button type="button" onClick={() => onEdgeClick?.(null, edges[0])}>
            Test-Verbindung auswählen
          </button>
        )}
        {group && (
          <>
            <button
              type="button"
              onClick={() => {
                const moved = {
                  ...group,
                  position: { x: group.position.x + 80, y: group.position.y - 40 },
                };
                onNodeDrag?.(null, moved);
              }}
            >
              Test-Gruppenvorschau
            </button>
            <button
              type="button"
              onClick={() => {
                const moved = {
                  ...group,
                  position: { x: group.position.x + 80, y: group.position.y - 40 },
                };
                onNodeDrag?.(null, moved);
                onNodeDragStop?.(null, moved);
              }}
            >
              Test-Gruppe verschieben
            </button>
          </>
        )}
        {children}
      </div>
    );
  },
  ReactFlowProvider: ({ children }: { children: ReactNode }) => children,
}));

afterEach(cleanup);

/** Opens the storyboard toolbar's overflow menu and returns the named entry. */
function moreAction(name: string) {
  if (!screen.queryByRole("menu")) {
    fireEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
  }
  return screen.getByRole("menuitem", { name });
}

const ada: WorldReferenceCandidate = {
  id: "entity:ada",
  target: { kind: "entity", id: "ada" },
  label: "Ada",
  detail: "Figur",
  keywords: [],
  workspace: "figures",
  cardKind: "person",
};

function dragTransfer() {
  const values = new Map<string, string>();
  const types: string[] = [];
  return {
    dropEffect: "none",
    effectAllowed: "uninitialized",
    types,
    setData(type: string, value: string) {
      values.set(type, value);
      if (!types.includes(type)) types.push(type);
    },
    getData(type: string) {
      return values.get(type) ?? "";
    },
  } as unknown as DataTransfer;
}

function connectedStoryboardState(): StoryboardState {
  return {
    ...createDefaultStoryboardState(),
    nodes: [
      {
        id: "note",
        boardId: "main-storyboard",
        kind: "note",
        x: 40,
        y: 80,
        text: "Bleibt editierbar",
      },
      {
        id: "reference-ada",
        boardId: "main-storyboard",
        kind: "reference",
        target: { kind: "entity", id: "ada" },
        x: 420,
        y: 240,
        label: "Ada",
      },
    ],
    edges: [
      {
        id: "note-to-ada",
        boardId: "main-storyboard",
        sourceNodeId: "note",
        targetNodeId: "reference-ada",
      },
    ],
  };
}

function Harness({
  initialState = createDefaultStoryboardState(),
  candidates = [],
  onChange = vi.fn(),
  onOpenReference = vi.fn(),
  targetId,
  targetRequestId,
}: {
  initialState?: StoryboardState;
  candidates?: readonly WorldReferenceCandidate[];
  onChange?: (value: StoryboardState, options?: { separateHistoryStep?: boolean }) => void;
  onOpenReference?: (target: WorldReferenceTarget) => void;
  targetId?: string;
  targetRequestId?: number;
}) {
  const [state, setState] = useState(initialState);
  return (
    <I18nProvider>
      <output aria-label="Storyboard-Zustand">{JSON.stringify(state)}</output>
      <StoryboardWorkspace
        state={state}
        candidates={candidates}
        onOpenReference={onOpenReference}
        targetId={targetId}
        targetRequestId={targetRequestId}
        onChange={(next, options) => {
          setState(next);
          if (options) onChange(next, options);
          else onChange(next);
        }}
      />
    </I18nProvider>
  );
}

describe("StoryboardWorkspace interactions", () => {
  it("uses the shared viewport dock to show and hide its minimap", () => {
    const { container } = render(<Harness />);

    const canvas = container.querySelector(".storyboard-flow");
    expect(canvas).toHaveClass("has-minimap");
    expect(screen.getByTestId("storyboard-minimap")).toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: "Übersichtskarte ausblenden" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(toggle);

    expect(canvas).not.toHaveClass("has-minimap");
    expect(screen.queryByTestId("storyboard-minimap")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Übersichtskarte einblenden" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("offers the arrangement lock, which stops dragging, connecting and selecting but not zoom or pan", () => {
    render(<Harness />);

    const flow = screen.getByTestId("storyboard-flow");
    const navigation = flow.getAttribute("data-navigation");
    expect(flow).toHaveAttribute("data-nodes-draggable", "true");
    expect(flow).toHaveAttribute("data-nodes-connectable", "true");
    expect(flow).toHaveAttribute("data-elements-selectable", "true");

    fireEvent.click(screen.getByRole("button", { name: "Anordnen sperren" }));
    expect(flow).toHaveAttribute("data-nodes-draggable", "false");
    expect(flow).toHaveAttribute("data-nodes-connectable", "false");
    expect(flow).toHaveAttribute("data-elements-selectable", "false");
    expect(flow).toHaveAttribute("data-navigation", navigation);

    fireEvent.click(screen.getByRole("button", { name: "Anordnen freigeben" }));
    expect(flow).toHaveAttribute("data-nodes-draggable", "true");
  });

  it("deletes a selected card and its connections as one toolbar history step", () => {
    const onChange = vi.fn();
    render(
      <Harness initialState={connectedStoryboardState()} candidates={[ada]} onChange={onChange} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Test-reference-ada-auswählen" }));
    fireEvent.click(moreAction("Element löschen"));

    const latest = onChange.mock.calls.at(-1)?.[0] as StoryboardState;
    expect(latest.nodes.map(({ id }) => id)).toEqual(["note"]);
    expect(latest.edges).toEqual([]);
    expect(onChange).toHaveBeenLastCalledWith(latest, { separateHistoryStep: true });
    expect(screen.getByLabelText("Flow-Auswahl")).toHaveTextContent("[]");
  });

  it.each(["Delete", "Backspace"])(
    "deletes a selected card with %s and prevents browser navigation",
    (key) => {
      const onChange = vi.fn();
      render(
        <Harness
          initialState={connectedStoryboardState()}
          candidates={[ada]}
          onChange={onChange}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Test-reference-ada-auswählen" }));
      const browserMayHandleKey = fireEvent.keyDown(document.body, { key });

      expect(browserMayHandleKey).toBe(false);
      const latest = onChange.mock.calls.at(-1)?.[0] as StoryboardState;
      expect(latest.nodes.map(({ id }) => id)).toEqual(["note"]);
      expect(latest.edges).toEqual([]);
      expect(onChange).toHaveBeenLastCalledWith(latest, { separateHistoryStep: true });
    },
  );

  it("deletes a selected edge with the keyboard without deleting its cards", () => {
    const onChange = vi.fn();
    render(
      <Harness initialState={connectedStoryboardState()} candidates={[ada]} onChange={onChange} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Test-Verbindung auswählen" }));
    fireEvent.keyDown(document.body, { key: "Delete" });

    const latest = onChange.mock.calls.at(-1)?.[0] as StoryboardState;
    expect(latest.nodes).toHaveLength(2);
    expect(latest.edges).toEqual([]);
    expect(onChange).toHaveBeenLastCalledWith(latest, { separateHistoryStep: true });
  });

  it("keeps the selected card while Backspace edits its contenteditable note field", () => {
    const onChange = vi.fn();
    render(
      <Harness initialState={connectedStoryboardState()} candidates={[ada]} onChange={onChange} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Test-note-auswählen" }));
    const editor = screen.getByRole("textbox", { name: "Storyboard-Notiz" });
    const browserMayHandleKey = fireEvent.keyDown(editor, { key: "Backspace" });

    expect(browserMayHandleKey).toBe(true);
    expect(screen.getByLabelText("Storyboard-Zustand")).toHaveTextContent('"id":"note"');
    expect(screen.getByLabelText("Flow-Auswahl")).toHaveTextContent('["note"]');
    expect(onChange).not.toHaveBeenCalled();
  });

  it("does not delete the selected card while a modal action has focus", () => {
    const onChange = vi.fn();
    render(
      <Harness initialState={connectedStoryboardState()} candidates={[ada]} onChange={onChange} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Test-note-auswählen" }));
    const dialog = document.createElement("div");
    const action = document.createElement("button");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.append(action);
    document.body.append(dialog);
    action.focus();

    fireEvent.keyDown(action, { key: "Delete" });

    expect(screen.getByLabelText("Storyboard-Zustand")).toHaveTextContent('"id":"note"');
    expect(screen.getByLabelText("Flow-Auswahl")).toHaveTextContent('["note"]');
    expect(onChange).not.toHaveBeenCalled();
    dialog.remove();
  });

  it.each(["Delete", "Backspace"])(
    "keeps the selected card and line on %s while a modal dialog is open and focus is on the page (T-462)",
    (key) => {
      const onChange = vi.fn();
      render(
        <Harness
          initialState={connectedStoryboardState()}
          candidates={[ada]}
          onChange={onChange}
        />,
      );
      const dialog = document.createElement("div");
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      document.body.append(dialog);

      for (const select of ["Test-reference-ada-auswählen", "Test-Verbindung auswählen"]) {
        fireEvent.click(screen.getByRole("button", { name: select }));
        // A button in the dialog was disabled and focus fell back to the page.
        fireEvent.keyDown(document.body, { key });
      }
      expect(onChange).not.toHaveBeenCalled();

      dialog.remove();
      fireEvent.keyDown(document.body, { key });
      expect(onChange).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["a world with boards", createDefaultStoryboardState()],
    ["a world whose first board is only filled in", { boards: [], nodes: [], edges: [] }],
  ])(
    "changes nothing when the board's name is left as it was, in %s (T-447)",
    (_, initialState) => {
      const onChange = vi.fn();
      render(<Harness initialState={initialState} onChange={onChange} />);
      fireEvent.click(moreAction("Storyboard umbenennen"));
      fireEvent.blur(screen.getByRole("textbox", { name: "Storyboard-Name" }));
      expect(screen.queryByRole("textbox", { name: "Storyboard-Name" })).not.toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalled();
    },
  );

  it("adds, selects and renames another board, then places a group on it", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);

    fireEvent.click(moreAction("Storyboard hinzufügen"));
    expect(screen.getByRole("combobox", { name: "Storyboard auswählen" })).toHaveTextContent(
      "Neues Storyboard 2",
    );

    fireEvent.click(moreAction("Storyboard umbenennen"));
    const boardName = screen.getByRole("textbox", { name: "Storyboard-Name" });
    fireEvent.change(boardName, { target: { value: "Zweiter Akt" } });
    fireEvent.blur(boardName);
    expect(screen.getByRole("combobox", { name: "Storyboard auswählen" })).toHaveTextContent(
      "Zweiter Akt",
    );

    fireEvent.click(moreAction("Gruppe hinzufügen"));
    const latest = onChange.mock.calls.at(-1)?.[0] as StoryboardState;
    expect(latest.boards).toHaveLength(2);
    expect(latest.nodes).toEqual([
      expect.objectContaining({ boardId: latest.boards[1].id, kind: "group" }),
    ]);
  });

  it("opens the owning board and selects a card targeted by a backlink", () => {
    const initialState: StoryboardState = {
      boards: [
        { id: "main-storyboard", title: "Hauptboard" },
        { id: "second-board", title: "Zweiter Akt" },
      ],
      nodes: [
        {
          id: "reference-ada",
          boardId: "second-board",
          kind: "reference",
          target: { kind: "entity", id: "ada" },
          x: 420,
          y: 240,
        },
      ],
      edges: [],
    };

    render(
      <Harness
        initialState={initialState}
        candidates={[ada]}
        targetId="reference-ada"
        targetRequestId={1}
      />,
    );

    expect(screen.getByRole("combobox", { name: "Storyboard auswählen" })).toHaveTextContent(
      "Zweiter Akt",
    );
    expect(screen.getByLabelText("Flow-Auswahl")).toHaveTextContent('["reference-ada"]');
  });

  it("begins with the library closed where it would hide the board, and open elsewhere or on an empty board (T-449, D-385)", () => {
    const asked: string[] = [];
    const matchMedia = (matches: boolean) =>
      vi.fn((query: string) => {
        asked.push(query);
        // Only the library's own query answers `matches`; the compact layout's stays false.
        return {
          matches: matches && query.includes("max-height: 980px"),
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        } as unknown as MediaQueryList;
      });
    try {
      for (const [matches, withCards, open] of [
        [true, true, false],
        [true, false, true], // an empty storyboard keeps it open
        [false, true, true],
        [false, false, true],
      ] as const) {
        vi.stubGlobal("matchMedia", matchMedia(matches));
        const view = render(
          <Harness
            initialState={withCards ? connectedStoryboardState() : createDefaultStoryboardState()}
            candidates={[ada]}
            onChange={vi.fn()}
          />,
        );
        expect(
          !!screen.queryByRole("complementary", { name: "Elementbibliothek" }),
          `matches ${matches}, cards ${withCards}`,
        ).toBe(open);
        view.unmount();
      }
    } finally {
      vi.unstubAllGlobals();
    }
    // Up to 820px wide the library is a sheet, and below 981px of height it hides part of the
    // dock's tower (dev/D-T-449-1.md).
    expect(asked).toContain("(max-width: 820px) and (max-height: 980px)");
  });

  describe("the library is judged again for the board that is shown (T-466, F-449-2)", () => {
    /** The window where the library would cover the board (390x844): its own query matches. */
    function coveringWindow() {
      vi.stubGlobal(
        "matchMedia",
        vi.fn(
          (query: string) =>
            ({
              matches: query.includes("max-height: 980px"),
              media: query,
              addEventListener: vi.fn(),
              removeEventListener: vi.fn(),
            }) as unknown as MediaQueryList,
        ),
      );
    }
    const note = (id: string, boardId: string) =>
      ({ id, boardId, kind: "note", x: 40, y: 80, text: id }) as StoryboardState["nodes"][number];
    const boards = [
      { id: "main-storyboard", title: "Hauptboard" },
      { id: "second-board", title: "Zweiter Akt" },
    ];
    const library = () => screen.queryByRole("complementary", { name: "Elementbibliothek" });
    const showBoard = (title: string) => {
      fireEvent.click(screen.getByRole("combobox", { name: "Storyboard auswählen" }));
      fireEvent.click(screen.getByRole("option", { name: title }));
    };
    afterEach(() => vi.unstubAllGlobals());

    it("opens it on an empty board and closes it again on a board with cards", () => {
      coveringWindow();
      render(
        <Harness
          initialState={{ boards, nodes: [note("a", "main-storyboard")], edges: [] }}
          candidates={[ada]}
        />,
      );
      expect(library(), "a board with cards: closed").toBeNull();
      showBoard("Zweiter Akt");
      expect(library(), "an empty board: open").not.toBeNull();
      showBoard("Hauptboard");
      expect(library(), "back on the board with cards: closed").toBeNull();
    });

    it("does not open again on a change of board what placing a card closed where it hides nothing (T-470, F-466-1)", () => {
      // 768x1024: narrow enough that placing a card closes the sheet, high enough that it does
      // not cover the board, so the window's own rule does not close it at the start.
      vi.stubGlobal(
        "matchMedia",
        vi.fn(
          (query: string) =>
            ({
              matches: false,
              media: query,
              addEventListener: vi.fn(),
              removeEventListener: vi.fn(),
            }) as unknown as MediaQueryList,
        ),
      );
      const innerWidth = vi.spyOn(window, "innerWidth", "get").mockReturnValue(768);
      try {
        render(
          <Harness
            initialState={{
              boards,
              nodes: [note("a", "main-storyboard"), note("b", "second-board")],
              edges: [],
            }}
            candidates={[ada]}
          />,
        );
        expect(library(), "it begins open where it hides nothing").not.toBeNull();
        fireEvent.click(
          screen.getByRole("button", { name: "Leere Notiz auf dem Storyboard platzieren" }),
        );
        expect(library(), "placing a card closes it").toBeNull();
        showBoard("Zweiter Akt");
        expect(library(), "a change to a board with cards does not open it again").toBeNull();
      } finally {
        innerWidth.mockRestore();
      }
    });

    it("keeps her own choice over a change of board", () => {
      coveringWindow();
      render(
        <Harness
          initialState={{
            boards,
            nodes: [note("a", "main-storyboard"), note("b", "second-board")],
            edges: [],
          }}
          candidates={[ada]}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Elementbibliothek ein-/ausblenden" }));
      expect(library()).not.toBeNull();
      showBoard("Zweiter Akt");
      expect(library(), "she opened it: it stays").not.toBeNull();
    });

    it("closes it when the target is a card on another board and the first board is empty", () => {
      coveringWindow();
      render(
        <Harness
          initialState={{ boards, nodes: [note("target", "second-board")], edges: [] }}
          candidates={[ada]}
          targetId="target"
          targetRequestId={1}
        />,
      );
      expect(screen.getByRole("combobox", { name: "Storyboard auswählen" })).toHaveTextContent(
        "Zweiter Akt",
      );
      expect(library()).toBeNull();
    });

    it("opens it when the target is an empty board and the first board has cards", () => {
      coveringWindow();
      render(
        <Harness
          initialState={{ boards, nodes: [note("a", "main-storyboard")], edges: [] }}
          candidates={[ada]}
          targetId="second-board"
          targetRequestId={1}
        />,
      );
      expect(screen.getByRole("combobox", { name: "Storyboard auswählen" })).toHaveTextContent(
        "Zweiter Akt",
      );
      expect(library()).not.toBeNull();
    });
  });

  it("places a world reference from search and opens its original on double click", () => {
    const onOpenReference = vi.fn();
    const onChange = vi.fn();
    const innerWidth = vi.spyOn(window, "innerWidth", "get").mockReturnValue(390);
    try {
      render(<Harness candidates={[ada]} onChange={onChange} onOpenReference={onOpenReference} />);

      fireEvent.click(screen.getByRole("button", { name: "Ada auf dem Storyboard platzieren" }));
      expect(document.querySelector('[data-storyboard-node-kind="reference"]')).toHaveTextContent(
        "Ada",
      );
      expect(onChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          nodes: [expect.objectContaining({ kind: "reference", x: 200, y: 75 })],
        }),
        { separateHistoryStep: true },
      );
      expect(screen.queryByRole("complementary", { name: "Elementbibliothek" })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Test-Doppelklick" }));
      expect(onOpenReference).toHaveBeenCalledWith({ kind: "entity", id: "ada" });
    } finally {
      innerWidth.mockRestore();
    }
  });

  it("drops a world reference through the empty-state overlay onto the full canvas", () => {
    const onChange = vi.fn();
    const dataTransfer = dragTransfer();
    render(<Harness candidates={[ada]} onChange={onChange} />);

    fireEvent.dragStart(screen.getByRole("button", { name: "Ada auf dem Storyboard platzieren" }), {
      dataTransfer,
    });
    const emptyState = screen.getByLabelText("Platz für deine Ideen");
    fireEvent.dragOver(emptyState, { dataTransfer, clientX: 960, clientY: 640 });
    expect(dataTransfer.dropEffect).toBe("copy");
    fireEvent.drop(emptyState, { dataTransfer, clientX: 960, clientY: 640 });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        nodes: [
          expect.objectContaining({
            boardId: "main-storyboard",
            kind: "reference",
            target: { kind: "entity", id: "ada" },
            x: 320,
            y: 180,
          }),
        ],
      }),
      { separateHistoryStep: true },
    );
  });

  it("drops a new blank Note from the element library at the canvas position", () => {
    const onChange = vi.fn();
    const dataTransfer = dragTransfer();
    render(<Harness onChange={onChange} />);

    fireEvent.dragStart(
      screen.getByRole("button", { name: "Leere Notiz auf dem Storyboard platzieren" }),
      { dataTransfer },
    );
    const emptyState = screen.getByLabelText("Platz für deine Ideen");
    fireEvent.dragOver(emptyState, { dataTransfer, clientX: 960, clientY: 640 });
    expect(dataTransfer.dropEffect).toBe("copy");
    fireEvent.drop(emptyState, { dataTransfer, clientX: 960, clientY: 640 });

    expect(onChange).toHaveBeenCalledTimes(1);
    const latest = onChange.mock.calls[0]?.[0] as StoryboardState;
    expect(latest.nodes).toEqual([
      expect.objectContaining({
        boardId: "main-storyboard",
        kind: "note",
        text: "",
        x: 320,
        y: 180,
        zIndex: 0,
      }),
    ]);
    expect(onChange).toHaveBeenLastCalledWith(latest, { separateHistoryStep: true });
    expect(screen.getByLabelText("Flow-Auswahl")).toHaveTextContent(latest.nodes[0].id);
  });

  it("places a compact clicked blank Note at the visible canvas center and closes the library", () => {
    const onChange = vi.fn();
    const innerWidth = vi.spyOn(window, "innerWidth", "get").mockReturnValue(390);
    try {
      render(<Harness onChange={onChange} />);

      fireEvent.click(
        screen.getByRole("button", { name: "Leere Notiz auf dem Storyboard platzieren" }),
      );

      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          nodes: [
            expect.objectContaining({
              boardId: "main-storyboard",
              kind: "note",
              x: 180,
              y: 75,
            }),
          ],
        }),
        { separateHistoryStep: true },
      );
      expect(screen.queryByRole("complementary", { name: "Elementbibliothek" })).toBeNull();
    } finally {
      innerWidth.mockRestore();
    }
  });

  it("connects cards, edits the selected edge, directs it, and reverses its endpoints", () => {
    const initialState: StoryboardState = {
      ...createDefaultStoryboardState(),
      nodes: [
        {
          id: "start",
          boardId: "main-storyboard",
          kind: "note",
          x: 40,
          y: 80,
          text: "Anfang",
        },
        {
          id: "end",
          boardId: "main-storyboard",
          kind: "note",
          x: 420,
          y: 240,
          text: "Ende",
        },
      ],
    };
    const onChange = vi.fn();
    render(<Harness initialState={initialState} onChange={onChange} />);

    expect(screen.getByTestId("storyboard-flow")).toHaveAttribute(
      "data-connection-line-type",
      "smoothstep",
    );
    expect(screen.getByTestId("storyboard-flow")).toHaveAttribute(
      "data-default-edge-type",
      "smoothstep",
    );
    expect(screen.getByTestId("storyboard-flow")).toHaveAttribute("data-node-click-distance", "6");
    expect(screen.getByTestId("storyboard-flow")).toHaveAttribute("data-node-drag-threshold", "6");

    fireEvent.click(screen.getByRole("button", { name: "Test-Verbindung erstellen" }));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        edges: [
          expect.objectContaining({
            sourceNodeId: "start",
            targetNodeId: "end",
            directed: false,
          }),
        ],
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Test-Verbindung auswählen" }));
    const inspector = screen.getByRole("region", { name: "Verbindung" });
    fireEvent.change(screen.getByRole("textbox", { name: "Beschriftung" }), {
      target: { value: "führt zu" },
    });
    fireEvent.click(screen.getByRole("combobox", { name: "Kantenfarbe" }));
    fireEvent.click(screen.getByRole("option", { name: "Rosa" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Linienart" }));
    fireEvent.click(screen.getByRole("option", { name: "Gepunktet" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Gerichtet" }));
    fireEvent.click(screen.getByRole("button", { name: "Richtung umkehren" }));

    expect(inspector).toHaveTextContent("Notiz → Notiz");
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        edges: [
          expect.objectContaining({
            sourceNodeId: "end",
            targetNodeId: "start",
            label: "führt zu",
            directed: true,
            color: "rose",
            lineStyle: "dotted",
          }),
        ],
      }),
    );
    expect(screen.getByLabelText("Flow-Kanten")).toHaveTextContent('"label":"führt zu"');
    expect(screen.getByLabelText("Flow-Kanten")).toHaveTextContent(
      '"markerEnd":{"type":"arrowclosed","color":"var(--graph-edge-color-rose)"}',
    );
  });

  it("persists a group drag together with fully enclosed nodes only", () => {
    const initialState: StoryboardState = {
      ...createDefaultStoryboardState(),
      nodes: [
        {
          id: "group",
          boardId: "main-storyboard",
          kind: "group",
          x: 100,
          y: 100,
          width: 500,
          height: 360,
          label: "Erster Akt",
        },
        {
          id: "inside",
          boardId: "main-storyboard",
          kind: "note",
          x: 140,
          y: 150,
          width: 120,
          height: 100,
          text: "Mitglied",
        },
        {
          id: "partly-outside",
          boardId: "main-storyboard",
          kind: "note",
          x: 550,
          y: 150,
          width: 100,
          height: 100,
          text: "Kein Mitglied",
        },
        {
          id: "nested-group",
          boardId: "main-storyboard",
          kind: "group",
          x: 180,
          y: 180,
          width: 180,
          height: 120,
          label: "Unabhängige Gruppe",
        },
        {
          id: "nested-child",
          boardId: "main-storyboard",
          kind: "note",
          x: 200,
          y: 200,
          width: 80,
          height: 60,
          text: "In der Untergruppe",
        },
      ],
    };
    const onChange = vi.fn();
    render(<Harness initialState={initialState} onChange={onChange} />);

    fireEvent.click(screen.getByRole("button", { name: "Test-Gruppe verschieben" }));

    const latest = onChange.mock.calls.at(-1)?.[0] as StoryboardState;
    const position = (id: string) => {
      const node = latest.nodes.find((candidate) => candidate.id === id);
      return node ? { x: node.x, y: node.y } : undefined;
    };
    expect(position("group")).toEqual({ x: 180, y: 60 });
    expect(position("inside")).toEqual({ x: 220, y: 110 });
    expect(position("partly-outside")).toEqual({ x: 550, y: 150 });
    expect(position("nested-group")).toEqual({ x: 260, y: 140 });
    expect(position("nested-child")).toEqual({ x: 280, y: 160 });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("moves the selected card one layer forward and backward", () => {
    const initialState: StoryboardState = {
      ...createDefaultStoryboardState(),
      nodes: [
        {
          id: "back",
          boardId: "main-storyboard",
          kind: "note",
          x: 40,
          y: 80,
          zIndex: 1,
          text: "Hinten",
        },
        {
          id: "middle",
          boardId: "main-storyboard",
          kind: "note",
          x: 80,
          y: 100,
          zIndex: 2,
          text: "Mitte",
        },
        {
          id: "front",
          boardId: "main-storyboard",
          kind: "reference",
          target: { kind: "entity", id: "ada" },
          x: 120,
          y: 120,
          zIndex: 3,
        },
      ],
    };
    const onChange = vi.fn();
    render(<Harness initialState={initialState} candidates={[ada]} onChange={onChange} />);

    fireEvent.click(screen.getByRole("button", { name: "Test-middle-auswählen" }));
    const moveForward = moreAction("Element nach vorne");
    const moveBackward = screen.getByRole("menuitem", { name: "Element nach hinten" });
    expect(moveForward).toBeEnabled();
    expect(moveBackward).toBeEnabled();
    expect(screen.getByTestId("storyboard-flow")).toHaveAttribute(
      "data-elevate-nodes-on-select",
      "false",
    );

    fireEvent.click(moveForward);
    let latest = onChange.mock.calls.at(-1)?.[0] as StoryboardState;
    expect(latest.nodes.find(({ id }) => id === "middle")?.zIndex).toBe(2);
    expect(latest.nodes.find(({ id }) => id === "front")?.zIndex).toBe(1);
    expect(onChange).toHaveBeenLastCalledWith(latest, { separateHistoryStep: true });
    expect(moreAction("Element nach vorne")).toBeDisabled();

    fireEvent.click(screen.getByRole("menuitem", { name: "Element nach hinten" }));
    latest = onChange.mock.calls.at(-1)?.[0] as StoryboardState;
    expect(latest.nodes.find(({ id }) => id === "middle")?.zIndex).toBe(1);
    expect(latest.nodes.find(({ id }) => id === "front")?.zIndex).toBe(2);
  });

  it("keeps newly created cards in front while new group frames stay behind them", () => {
    const initialState: StoryboardState = {
      ...createDefaultStoryboardState(),
      nodes: [
        {
          id: "existing-back",
          boardId: "main-storyboard",
          kind: "note",
          x: 40,
          y: 80,
          zIndex: 20,
          text: "Hinten",
        },
        {
          id: "existing-front",
          boardId: "main-storyboard",
          kind: "note",
          x: 80,
          y: 100,
          zIndex: 40,
          text: "Vorne",
        },
      ],
    };
    const onChange = vi.fn();
    render(<Harness initialState={initialState} candidates={[ada]} onChange={onChange} />);

    fireEvent.click(screen.getByRole("button", { name: /^Notiz hinzufügen$/ }));
    let latest = onChange.mock.calls.at(-1)?.[0] as StoryboardState;
    const createdNote = latest.nodes.find(
      ({ id }) => id !== "existing-back" && id !== "existing-front",
    );
    expect(createdNote).toMatchObject({ kind: "note", zIndex: 2 });

    fireEvent.click(screen.getByRole("button", { name: "Ada auf dem Storyboard platzieren" }));
    latest = onChange.mock.calls.at(-1)?.[0] as StoryboardState;
    const createdReference = latest.nodes.find(
      (node) => node.kind === "reference" && node.target.id === "ada",
    );
    expect(createdReference).toMatchObject({ zIndex: 3 });

    fireEvent.click(moreAction("Gruppe hinzufügen"));
    latest = onChange.mock.calls.at(-1)?.[0] as StoryboardState;
    const createdGroup = latest.nodes.find(({ kind }) => kind === "group");
    expect(createdGroup).toMatchObject({ zIndex: 0 });
    const cardZIndices = latest.nodes
      .filter(({ kind }) => kind !== "group")
      .map(({ zIndex }) => zIndex ?? -1);
    expect(Math.min(...cardZIndices)).toBeGreaterThan(createdGroup?.zIndex ?? -1);
  });

  it("previews every grouped position without persisting or accumulating drift", () => {
    const initialState: StoryboardState = {
      ...createDefaultStoryboardState(),
      nodes: [
        {
          id: "group",
          boardId: "main-storyboard",
          kind: "group",
          x: 100,
          y: 100,
          width: 400,
          height: 300,
          label: "Akt",
        },
        {
          id: "inside",
          boardId: "main-storyboard",
          kind: "note",
          x: 140,
          y: 160,
          width: 100,
          height: 80,
          text: "Mitglied",
        },
      ],
    };
    const onChange = vi.fn();
    render(<Harness initialState={initialState} onChange={onChange} />);

    fireEvent.click(screen.getByRole("button", { name: "Test-Gruppenvorschau" }));
    expect(screen.getByLabelText("Flow-Positionen")).toHaveTextContent(
      JSON.stringify([
        { id: "group", x: 180, y: 60 },
        { id: "inside", x: 220, y: 120 },
      ]),
    );
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Test-Gruppenvorschau" }));
    expect(screen.getByLabelText("Flow-Positionen")).toHaveTextContent(
      JSON.stringify([
        { id: "group", x: 260, y: 20 },
        { id: "inside", x: 300, y: 80 },
      ]),
    );
    expect(onChange).not.toHaveBeenCalled();
  });

  it("builds a second change on the first when both land before the next commit", () => {
    render(<Harness />);
    const addNote = within(screen.getByRole("toolbar", { name: "Storyboard-Werkzeuge" })).getByRole(
      "button",
      { name: "Notiz hinzufügen" },
    );
    act(() => {
      addNote.click();
      addNote.click();
    });
    const saved = JSON.parse(
      screen.getByLabelText("Storyboard-Zustand").textContent ?? "{}",
    ) as StoryboardState;
    expect(saved.nodes.filter((node) => node.kind === "note")).toHaveLength(2);
  });

  it("falls back to the first board when the active board disappears", () => {
    function Replaceable() {
      const [state, setState] = useState(createDefaultStoryboardState());
      return (
        <I18nProvider>
          <button type="button" onClick={() => setState(createDefaultStoryboardState())}>
            Test-Zustand-ersetzen
          </button>
          <StoryboardWorkspace
            state={state}
            candidates={[]}
            onOpenReference={vi.fn()}
            onChange={setState}
          />
        </I18nProvider>
      );
    }
    render(<Replaceable />);
    const boardSelect = () => screen.getByRole("combobox", { name: "Storyboard auswählen" });
    const firstTitle = boardSelect().textContent;

    fireEvent.click(moreAction("Storyboard hinzufügen"));
    expect(boardSelect()).toHaveTextContent("Neues Storyboard 2");

    fireEvent.click(screen.getByRole("button", { name: "Test-Zustand-ersetzen" }));
    expect(boardSelect().textContent).toBe(firstTitle);
  });
});
