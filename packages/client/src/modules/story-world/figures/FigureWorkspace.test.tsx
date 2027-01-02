import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { type ButtonHTMLAttributes, type ReactNode, useContext, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog } from "../../../design";
import { I18nProvider } from "../../../i18n";
import type { Manuscript } from "../../manuscript";
import type { FigureState } from "../model";
import { StoryNodeZoomTier } from "../StoryNodeCard";
import { FigureWorkspace } from "./FigureWorkspace";

// The edges the board handed to React Flow last, to see whether a zoom step built them anew.
const renderedEdges: { current: unknown } = { current: null };

vi.mock("@xyflow/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@xyflow/react")>()),
  ReactFlowProvider: ({ children }: { children: ReactNode }) => children,
  ReactFlow: ({
    connectionLineType,
    defaultEdgeOptions,
    edges,
    nodes,
    nodesConnectable,
    children,
    onConnect,
    onEdgeClick,
    onMove,
    onNodeClick,
    onPaneClick,
  }: {
    connectionLineType?: string;
    defaultEdgeOptions?: { type?: string };
    edges: Array<{ id: string; data?: { kind?: string } }>;
    nodes: Array<{ id: string; data: { deceased: boolean } }>;
    nodesConnectable: boolean;
    children?: ReactNode;
    onConnect: (connection: {
      source: string;
      target: string;
      sourceHandle: string;
      targetHandle: string;
    }) => void;
    onEdgeClick?: (event: null, edge: { id: string; data?: { kind?: string } }) => void;
    onMove: (event: null, viewport: { x: number; y: number; zoom: number }) => void;
    onNodeClick: (event: null, node: { id: string }) => void;
    onPaneClick?: () => void;
  }) => {
    renderedEdges.current = edges;
    const zoomTier = useContext(StoryNodeZoomTier);
    return (
      <div
        data-testid="figure-flow"
        data-connection-line-type={connectionLineType}
        data-default-edge-type={defaultEdgeOptions?.type}
      >
        {nodes.map((node) => (
          <div key={node.id}>
            <output aria-label={`Kontext ${node.id}`}>
              {String(node.data.deceased)}:{zoomTier}
            </output>
            <button type="button" onClick={() => onNodeClick(null, node)}>
              Testauswahl {node.id}
            </button>
          </div>
        ))}
        {edges.map((edge) => (
          <button
            type="button"
            data-testid="rendered-relationship"
            data-edge-id={edge.id}
            key={edge.id}
            onClick={() => onEdgeClick?.(null, edge)}
          >
            Kante {edge.id}
          </button>
        ))}
        {children}
        <button
          type="button"
          disabled={!nodesConnectable}
          onClick={() =>
            onConnect({
              source: "a",
              target: "b",
              sourceHandle: "neutral-bottom",
              targetHandle: "neutral-top",
            })
          }
        >
          Testverbindung eins
        </button>
        <button
          type="button"
          disabled={!nodesConnectable}
          onClick={() =>
            onConnect({ source: "a", target: "c", sourceHandle: "out", targetHandle: "in" })
          }
        >
          Testverbindung zwei
        </button>
        <button
          type="button"
          disabled={!nodesConnectable}
          onClick={() =>
            onConnect({
              source: "b",
              target: "c",
              sourceHandle: "neutral-bottom",
              targetHandle: "neutral-top",
            })
          }
        >
          Testverbindung drei
        </button>
        <button type="button" onClick={() => onMove(null, { x: 0, y: 0, zoom: 0.2 })}>
          Testzoom
        </button>
        <button type="button" onClick={() => onMove(null, { x: 0, y: 0, zoom: 0.22 })}>
          Testzoom weiter
        </button>
        <button type="button" onClick={onPaneClick}>
          Leere Fläche
        </button>
      </div>
    );
  },
  Background: () => null,
  Controls: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ControlButton: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  Handle: () => null,
  MiniMap: () => <div data-testid="figure-minimap" />,
  Panel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ConnectionLineType: { SmoothStep: "smoothstep" },
  ConnectionMode: { Loose: "loose" },
  BackgroundVariant: { Lines: "lines" },
  Position: { Bottom: "bottom", Left: "left", Right: "right", Top: "top" },
  applyNodeChanges: (_changes: unknown, nodes: unknown) => nodes,
  useUpdateNodeInternals: () => vi.fn(),
  useStoreApi: () => ({
    getState: () => ({ transform: [0, 0, 1] }),
    subscribe: () => () => {},
  }),
}));

afterEach(cleanup);

const initialState: FigureState = {
  nodes: [
    { id: "a", x: 0, y: 0, name: "Ada", type: "person" },
    { id: "b", x: 300, y: 0, name: "Bela", type: "person" },
    { id: "c", x: 150, y: 240, name: "Cora", type: "person" },
  ],
  edges: [],
};

function FigureHarness() {
  const [state, setState] = useState(initialState);
  return (
    <I18nProvider>
      <output aria-label="Gespeicherte Beziehungen">{state.edges.length}</output>
      <FigureWorkspace state={state} onChange={setState} />
    </I18nProvider>
  );
}

function EdgeInspectorHarness({ initial, targetId }: { initial: FigureState; targetId?: string }) {
  const [state, setState] = useState(initial);
  return (
    <I18nProvider>
      <output aria-label="Beziehungszustand">{JSON.stringify(state.edges)}</output>
      <FigureWorkspace state={state} onChange={setState} targetId={targetId} />
    </I18nProvider>
  );
}

function EmptyFigureHarness() {
  const [state, setState] = useState<FigureState>({ nodes: [], edges: [] });
  return (
    <I18nProvider>
      <output aria-label="Gespeicherte Elemente">{state.nodes.length}</output>
      <FigureWorkspace state={state} onChange={setState} />
    </I18nProvider>
  );
}

function NewElementHarness() {
  const [state, setState] = useState<FigureState>({ nodes: [], edges: [] });
  return (
    <I18nProvider>
      <output aria-label="Rollen">{JSON.stringify(state.nodes.map((node) => node.label))}</output>
      <FigureWorkspace state={state} onChange={setState} />
    </I18nProvider>
  );
}

describe("FigureWorkspace relationships", () => {
  it("hands React Flow the same edges after a zoom step inside a tier", () => {
    render(
      <EdgeInspectorHarness
        initial={{
          ...initialState,
          edges: [{ id: "ab", from: "a", to: "b", label: "kennt" }],
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Testzoom" }));
    const before = renderedEdges.current;

    fireEvent.click(screen.getByRole("button", { name: "Testzoom weiter" }));

    expect(before).not.toBeNull();
    expect(renderedEdges.current).toBe(before);
  });

  it("offers a useful first action instead of an empty grid", () => {
    render(<EmptyFigureHarness />);

    expect(screen.getByLabelText("Element erstellen")).toHaveTextContent(
      "Noch keine Figuren oder Tiere.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Neue Figur" }));

    expect(screen.getByLabelText("Gespeicherte Elemente")).toHaveTextContent("1");
    expect(screen.queryByLabelText("Element erstellen")).not.toBeInTheDocument();
  });

  it("gives a new element no role of its own, only its kind", () => {
    render(<NewElementHarness />);

    fireEvent.click(screen.getByRole("button", { name: "Neue Figur" }));

    // The field caption used to be written into the world as the element's
    // role, which made a fresh animal read as "Art / Rolle" on its own card.
    expect(screen.getByLabelText("Rollen")).toHaveTextContent('[""]');
    expect(screen.getByLabelText("Rollen")).not.toHaveTextContent("Rolle");
  });

  it("docks the timeline above the canvas and toggles it from the toolbar", () => {
    const state: FigureState = {
      nodes: [],
      edges: [],
      timeline: [{ id: "arrival", title: "Ankunft" }],
    };
    const { container } = render(
      <I18nProvider>
        <FigureWorkspace state={state} onChange={vi.fn()} />
      </I18nProvider>,
    );

    const stage = container.querySelector(".figure-stage");
    expect(stage?.firstElementChild).toHaveClass("timeline-strip");
    expect(stage?.lastElementChild).toHaveClass("flow-area");
    const toggle = screen.getByRole("button", { name: "Zeit" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    // Pressed alone, like "Verbinden": aria-controls would point nowhere once it is hidden.
    expect(toggle).not.toHaveAttribute("aria-controls");

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(container.querySelector(".timeline-strip")).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /Zeit (ein|aus)blenden/ })).toBeNull();
  });

  it("shows the minimap by default and keeps its toggle in the graph controls", () => {
    const { container } = render(<FigureHarness />);

    const flowArea = container.querySelector(".flow-area");
    expect(flowArea).toHaveClass("has-minimap");
    expect(screen.getByTestId("figure-minimap")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Übersichtskarte ausblenden" }));

    expect(flowArea).not.toHaveClass("has-minimap");
    expect(screen.queryByTestId("figure-minimap")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Übersichtskarte einblenden" })).toBeVisible();
  });

  it("keeps connection mode and edge visibility available beyond two relationships", () => {
    render(<FigureHarness />);

    expect(screen.getByTestId("figure-flow")).toHaveAttribute(
      "data-connection-line-type",
      "smoothstep",
    );
    expect(screen.getByTestId("figure-flow")).toHaveAttribute(
      "data-default-edge-type",
      "smoothstep",
    );
    const connectMode = screen.getByRole("button", { name: "Verbinden" });
    expect(screen.getByRole("button", { name: "Testverbindung eins" })).toBeEnabled();
    fireEvent.click(connectMode);
    fireEvent.click(screen.getByRole("button", { name: "Testverbindung eins" }));
    fireEvent.click(screen.getByRole("button", { name: "Testverbindung zwei" }));

    expect(connectMode).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Testverbindung drei" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Testverbindung drei" }));

    expect(screen.getByLabelText("Gespeicherte Beziehungen")).toHaveTextContent("3");
    expect(screen.getAllByTestId("rendered-relationship")).toHaveLength(3);

    fireEvent.click(screen.getByRole("button", { name: "Beziehungen" }));
    expect(screen.queryAllByTestId("rendered-relationship")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Beziehungen" }));
    expect(screen.getAllByTestId("rendered-relationship")).toHaveLength(3);
  });

  it("keeps connection mode on Escape while a modal dialog is open (T-462)", () => {
    const onClose = vi.fn();
    const dialog = (
      <Dialog title="Darüber" closeLabel="Schließen" onClose={onClose}>
        Inhalt
      </Dialog>
    );
    const { rerender } = render(
      <>
        <FigureHarness />
        {dialog}
      </>,
    );
    const connectMode = screen.getByRole("button", { name: "Verbinden" });
    fireEvent.click(connectMode);
    expect(connectMode).toHaveAttribute("aria-pressed", "true");

    // Escape in the dialog closes the dialog; with focus on the page it ends nothing behind it.
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
    expect(connectMode).toHaveAttribute("aria-pressed", "true");

    rerender(<FigureHarness />);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Verbinden" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("opens the existing relationship inspector instead of creating a duplicate edge", () => {
    render(<FigureHarness />);

    fireEvent.click(screen.getByRole("button", { name: "Testverbindung eins" }));
    fireEvent.click(screen.getByRole("button", { name: "Testverbindung eins" }));

    expect(screen.getByLabelText("Gespeicherte Beziehungen")).toHaveTextContent("1");
    expect(screen.getByRole("complementary", { name: "Figuren-Inspector" })).toHaveTextContent(
      "Ada ↔ Bela",
    );
    expect(
      screen.getByText("Diese Beziehung existiert bereits und wurde im Inspector geöffnet."),
    ).toBeVisible();
  });

  it("fills the figure's panel with the relationship and keeps the figure's tabs behind it", () => {
    render(
      <EdgeInspectorHarness
        initial={{
          ...initialState,
          edges: [{ id: "bond", from: "a", to: "b", label: "Freunde", style: "gold" }],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Testauswahl a" }));
    fireEvent.click(screen.getByRole("button", { name: "Kante bond" }));

    expect(screen.getByRole("heading", { name: "Ada ↔ Bela" })).toBeVisible();
    expect(screen.getByRole("region", { name: "Beziehung" })).toBeVisible();
    expect(document.querySelector(".flow-area")).not.toHaveClass("has-edge-inspector");
    expect(screen.getByRole("textbox", { name: "Name", hidden: true })).toHaveValue("Ada");
    fireEvent.change(screen.getByRole("textbox", { name: "Beziehung benennen" }), {
      target: { value: "Verbündete" },
    });
    const color = screen.getByRole("combobox", { name: "Kantenfarbe" });
    expect(color).toHaveTextContent("Gold");
    fireEvent.click(color);
    fireEvent.click(screen.getByRole("option", { name: "Blau" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Linienart" }));
    fireEvent.click(screen.getByRole("option", { name: "Gepunktet" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Verwandtschaft" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Gerichtet" }));
    fireEvent.click(screen.getByRole("button", { name: "Richtung umkehren" }));

    expect(
      JSON.parse(screen.getByLabelText("Beziehungszustand").textContent ?? "[]"),
    ).toContainEqual(
      expect.objectContaining({
        from: "b",
        to: "a",
        label: "Verbündete",
        directed: true,
        color: "blue",
        lineStyle: "dotted",
        relationshipKind: "kinship",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Leere Fläche" }));
    expect(screen.queryByRole("region", { name: "Beziehung" })).not.toBeInTheDocument();
  });

  describe("a relationship opened from the figure's list (T-261)", () => {
    const open = () => {
      render(
        <EdgeInspectorHarness
          initial={{
            ...initialState,
            edges: [{ id: "bond", from: "a", to: "b", label: "Freunde" }],
          }}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Testauswahl a" }));
      fireEvent.click(screen.getByRole("tab", { name: "Beziehungen" }));
      const entry = screen.getByRole("button", { name: "Ada ↔ Bela, Beziehung im Board öffnen" });
      entry.focus();
      fireEvent.click(entry);
      return entry;
    };
    const boardPanel = () => document.querySelector<HTMLElement>(".graph-edge-inspector--embedded");

    it("gives its panel the focus and hands it back to the entry on Escape, every time", () => {
      const entry = open();
      for (const opening of ["first", "second"]) {
        expect(boardPanel(), opening).toHaveFocus();
        expect(screen.getByRole("heading", { name: "Ada ↔ Bela" }), opening).toBeVisible();
        const name = within(boardPanel() as HTMLElement).getByRole("textbox");
        name.focus();
        fireEvent.keyDown(name, { key: "Escape" });
        expect(boardPanel(), opening).toBeNull();
        expect(entry, opening).toHaveFocus();
        fireEvent.click(entry);
      }
    });

    it("keeps the figure's tabs behind the relationship and brings them back on Escape", () => {
      const entry = open();
      const figureTabs = document.querySelector(".figure-inspector-content");
      expect(figureTabs).toHaveAttribute("hidden");
      fireEvent.keyDown(entry, { key: "Escape" });
      expect(figureTabs).not.toHaveAttribute("hidden");
      expect(screen.getByRole("tab", { name: "Beziehungen", selected: true })).toBeInTheDocument();
    });

    it("leaves the focus where it was put meanwhile", () => {
      open();
      const elsewhere = screen.getByRole("button", { name: "Testauswahl a" });
      const name = within(boardPanel() as HTMLElement).getByRole("textbox");
      elsewhere.focus();
      fireEvent.keyDown(name, { key: "Escape" });
      expect(boardPanel()).toBeNull();
      expect(elsewhere).toHaveFocus();
    });

    it("shows the relationships again when they were hidden", () => {
      const entry = open();
      fireEvent.keyDown(entry, { key: "Escape" });
      fireEvent.click(screen.getByRole("button", { name: "Beziehungen" }));
      expect(screen.queryByRole("button", { name: "Kante bond" })).not.toBeInTheDocument();
      fireEvent.click(entry);
      expect(screen.getByRole("button", { name: "Kante bond" })).toBeInTheDocument();
      expect(boardPanel()).toHaveFocus();
    });
  });

  it("lets an Escape in the name field take the name back and keep the panel open (D-881)", () => {
    render(<EdgeInspectorHarness initial={initialState} />);
    fireEvent.click(screen.getByRole("button", { name: "Testauswahl a" }));
    const panel = screen.getByRole("complementary", { name: "Figuren-Inspector" });
    const name = within(panel).getByRole("textbox", { name: "Name" });
    name.focus();
    fireEvent.change(name, { target: { value: "Ada Verschrieben" } });
    fireEvent.keyDown(name, { key: "Escape" });
    expect(name).toHaveValue("Ada");
    expect(panel).toHaveFocus();
    expect(screen.getByRole("complementary", { name: "Figuren-Inspector" })).toBeInTheDocument();
  });

  it("lets an Escape in the alias field undo the draft first and close the panel with the next one", () => {
    render(<EdgeInspectorHarness initial={initialState} />);
    fireEvent.click(screen.getByRole("button", { name: "Testauswahl a" }));
    const panel = screen.getByRole("complementary", { name: "Figuren-Inspector" });
    fireEvent.click(within(panel).getByRole("button", { name: "Alias hinzufügen" }));
    const field = within(panel).getByPlaceholderText("Weiterer Name");
    field.focus();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(panel).toHaveFocus();
    expect(screen.getByRole("complementary", { name: "Figuren-Inspector" })).toBeInTheDocument();
    fireEvent.keyDown(panel, { key: "Escape" });
    expect(screen.queryByRole("complementary", { name: "Figuren-Inspector" })).toBeNull();
  });

  it("distinguishes an explicit automatic color from the legacy gold line style", () => {
    render(
      <EdgeInspectorHarness
        initial={{
          ...initialState,
          edges: [
            {
              id: "legacy-gold-auto",
              from: "a",
              to: "b",
              style: "gold",
              color: "auto",
            },
          ],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Kante legacy-gold-auto" }));
    expect(screen.getByRole("combobox", { name: "Kantenfarbe" })).toHaveTextContent(
      "Automatisch (nach Richtung)",
    );
  });

  it("edits the selected temporal version and blocks resolved duplicate directions", () => {
    const timeline = [
      { id: "before", title: "Vorher" },
      { id: "betrayal", title: "Verrat" },
    ];
    render(
      <EdgeInspectorHarness
        targetId="betrayal"
        initial={{
          ...initialState,
          timeline,
          edges: [
            {
              id: "bond",
              from: "a",
              to: "b",
              label: "Freunde",
              versions: [{ momentId: "betrayal", label: "Feinde", active: true }],
            },
            {
              id: "directed-duplicate",
              from: "a",
              to: "b",
              directed: true,
              active: true,
            },
          ],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Kante bond" }));
    const label = screen.getByRole("textbox", { name: "Beziehung benennen" });
    expect(label).toHaveValue("Feinde");
    fireEvent.change(label, { target: { value: "Erzfeinde" } });
    fireEvent.click(screen.getByRole("combobox", { name: "Kantenfarbe" }));
    fireEvent.click(screen.getByRole("option", { name: "Moos" }));

    expect(screen.getByRole("checkbox", { name: "Gerichtet" })).toBeDisabled();
    expect(
      screen.getByText("Diese Beziehung existiert an diesem Zeitpunkt bereits."),
    ).toBeVisible();
    const saved = JSON.parse(screen.getByLabelText("Beziehungszustand").textContent ?? "[]");
    expect(saved[0]).toMatchObject({ label: "Freunde" });
    expect(saved[0].color).toBeUndefined();
    expect(saved[0].versions).toContainEqual(
      expect.objectContaining({ momentId: "betrayal", label: "Erzfeinde", color: "moss" }),
    );
  });

  it("preserves timeline context when the zoom tier changes", () => {
    const state: FigureState = {
      nodes: [{ id: "a", x: 0, y: 0, name: "Ada", type: "person", diedMomentId: "t1" }],
      edges: [],
      timeline: [{ id: "t1", title: "Später" }],
    };
    render(
      <I18nProvider>
        <FigureWorkspace state={state} onChange={vi.fn()} targetId="t1" />
      </I18nProvider>,
    );

    expect(screen.getByLabelText("Kontext a")).toHaveTextContent("true:detail");
    fireEvent.click(screen.getByRole("button", { name: "Testzoom" }));
    expect(screen.getByLabelText("Kontext a")).toHaveTextContent("true:overview");
  });

  it("reselects a repeated navigation target after an internal selection", () => {
    const view = render(
      <I18nProvider>
        <FigureWorkspace state={initialState} onChange={vi.fn()} targetId="a" targetRequestId={1} />
      </I18nProvider>,
    );

    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Ada");
    fireEvent.click(screen.getByRole("button", { name: "Testauswahl b" }));
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Bela");

    view.rerender(
      <I18nProvider>
        <FigureWorkspace state={initialState} onChange={vi.fn()} targetId="a" targetRequestId={2} />
      </I18nProvider>,
    );
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Ada");
  });

  it("stops the time-travel playback on the last moment", () => {
    vi.useFakeTimers();
    try {
      render(
        <I18nProvider>
          <FigureWorkspace
            state={{
              ...initialState,
              timeline: [
                { id: "first", title: "Anfang" },
                { id: "last", title: "Ende" },
              ],
            }}
            onChange={vi.fn()}
          />
        </I18nProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Zeitreise abspielen" }));
      expect(screen.getByRole("button", { name: "Zeitreise pausieren" })).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(1500);
      });

      expect(screen.getByRole("button", { name: /Ende/ })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("button", { name: "Zeitreise abspielen" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("builds a second relationship edit on the first when both land before the next commit", () => {
    render(
      <EdgeInspectorHarness
        initial={{
          ...initialState,
          edges: [{ id: "bond", from: "a", to: "b", label: "Freunde", directed: true }],
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Kante bond" }));
    const reverse = screen.getByRole("button", { name: /Richtung umkehren/ });
    const directed = screen.getByRole("checkbox", { name: "Gerichtet" });

    // Plain DOM clicks: both land in one batch, with no commit in between.
    act(() => {
      reverse.click();
      directed.click();
    });

    const saved = JSON.parse(screen.getByLabelText("Beziehungszustand").textContent ?? "[]");
    expect(saved[0]).toMatchObject({ from: "b", to: "a", directed: false });
  });
});

function ProfileHarness() {
  const [state, setState] = useState(initialState);
  return (
    <I18nProvider>
      <output aria-label="Figurenstand">{JSON.stringify(state.nodes[0])}</output>
      <FigureWorkspace state={state} onChange={setState} />
    </I18nProvider>
  );
}

describe("figure patches against the latest state (T-180)", () => {
  it("keeps a renamed figure and its note when both land in one batch", () => {
    const { container } = render(<ProfileHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Testauswahl a" }));
    const name = screen.getByDisplayValue("Ada");
    fireEvent.change(name, { target: { value: "Adele" } });
    const root = container.querySelector<HTMLElement>('[data-note-owner="entity:a"] .cm-editor');
    if (!root) throw new Error("figure note editor missing");
    const note = EditorView.findFromDOM(root);
    if (!note) throw new Error("figure note view missing");
    act(() => {
      fireEvent.blur(name);
      note.dispatch({ changes: { from: 0, insert: "Hafen" }, userEvent: "input" });
    });
    const stored = JSON.parse(screen.getByLabelText("Figurenstand").textContent || "{}");
    expect(stored).toMatchObject({
      name: "Adele",
      profile: expect.objectContaining({ notes: "Hafen" }),
    });
  });
});

describe("deleting a moment on the figure board (T-259)", () => {
  const manuscript: Manuscript = {
    chapters: [
      { id: "harbor", title: "Hafen", body: "", note: "", storyTime: { startMomentId: "used" } },
    ],
  };
  const renderBoard = (onChange: (value: FigureState) => void) =>
    render(
      <I18nProvider>
        <FigureWorkspace
          state={{
            ...initialState,
            timeline: [
              { id: "used", title: "Ankunft" },
              { id: "free", title: "Abreise" },
            ],
          }}
          manuscript={manuscript}
          onChange={onChange}
        />
      </I18nProvider>,
    );

  it("blocks a moment that a chapter uses and names the chapter", () => {
    const onChange = vi.fn();
    renderBoard(onChange);
    fireEvent.click(screen.getByRole("button", { name: /Ankunft/ }));

    const remove = screen.getByRole("button", { name: "Zeitpunkt löschen" });
    expect(remove).toBeDisabled();
    expect(screen.getByText(/von Kapitel „Hafen“ verwendet/)).toBeInTheDocument();
    fireEvent.click(remove);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("still deletes a moment that no chapter uses", () => {
    const onChange = vi.fn();
    renderBoard(onChange);
    fireEvent.click(screen.getByRole("button", { name: /Abreise/ }));

    fireEvent.click(screen.getByRole("button", { name: "Zeitpunkt löschen" }));
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Zeitpunkt löschen" }),
    );
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].timeline.map((moment: { id: string }) => moment.id)).toEqual([
      "used",
    ]);
  });
});
